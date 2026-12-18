const { RtcTokenBuilder, RtcRole } = require('agora-token');
const prisma = require('../config/db');
const AppError = require('../utils/AppError');

const AGORA_TOKEN_EXPIRY_SECONDS = 3600;

/**
 * Generates a deterministic, positive 32-bit unsigned integer UID for Agora
 * so the Doctor and Patient in a session always receive distinct non-zero UIDs.
 */
const buildAgoraUid = (userId, normalizedRole) => {
  const hexPrefix = (userId || '').replace(/-/g, '').slice(0, 7);
  const base = parseInt(hexPrefix, 16) || 1;
  return base * 2 + (normalizedRole === 'DOCTOR' ? 1 : 2);
};

const bookAppointment = async (userId, data) => {
  // Find Patient ID
  const patient = await prisma.patient.findUnique({
    where: { user_id: userId },
  });

  if (!patient) {
    throw new AppError('Patient profile not found', 404);
  }

  const appointmentDate = new Date(data.date);
  // Calculate end time (assuming 1 hour session for simplicity)
  const appointmentEndDate = new Date(appointmentDate.getTime() + 60 * 60 * 1000);

  // Critical Section: Prevent Double Booking using Serializable Transaction
  const appointment = await prisma.$transaction(
    async (tx) => {
      // 0. Prevent duplicate active booking by the same patient with the same doctor
      const existingActiveWithDoctor = await tx.appointment.findFirst({
        where: {
          patient_id: patient.id,
          doctor_id: data.doctor_id,
          status: {
            in: ['PENDING', 'CONFIRMED'],
          },
        },
      });

      if (existingActiveWithDoctor) {
        throw new AppError(
          'You already have an active appointment with this doctor. Please complete or cancel it before booking another session.',
          409
        );
      }

      // 1. Check for overlapping appointments for the doctor
      const overlapping = await tx.appointment.findFirst({
        where: {
          doctor_id: data.doctor_id,
          status: {
            in: ['PENDING', 'CONFIRMED'],
          },
          date: {
            gte: new Date(appointmentDate.getTime() - 60 * 60 * 1000 + 1), // 1 hour buffer before
            lt: appointmentEndDate, // buffer after
          },
        },
      });

      if (overlapping) {
        throw new AppError('The doctor is already booked for this time slot.', 409);
      }

      // 2. Check doctor's working hours for the selected day
      const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
      const dayOfWeek = dayNames[appointmentDate.getDay()];
      const workingHours = await tx.workingHours.findFirst({
        where: {
          doctor_id: data.doctor_id,
          day_of_week: dayOfWeek,
        },
      });

      if (!workingHours) {
        throw new AppError('The doctor does not work on this day.', 400);
      }

      // Compare times (ignoring dates for working hours config)
      const apptTime = appointmentDate.getHours() * 60 + appointmentDate.getMinutes();
      const parseTime = (timeStr) => {
        const match = timeStr.match(/(\d+):(\d+)\s*(AM|PM)?/i);
        if (!match) return 0;
        let hours = parseInt(match[1]);
        const minutes = parseInt(match[2]);
        const modifier = match[3];
        if (modifier) {
           if (modifier.toUpperCase() === 'PM' && hours < 12) hours += 12;
           if (modifier.toUpperCase() === 'AM' && hours === 12) hours = 0;
        }
        return hours * 60 + minutes;
      };

      const whStartTime = parseTime(workingHours.start_time);
      const whEndTime = parseTime(workingHours.end_time);

      if (apptTime < whStartTime || apptTime >= whEndTime) {
        throw new AppError('The selected time is outside the doctor\'s working hours.', 400);
      }

      // 3. Create the appointment
      const newAppt = await tx.appointment.create({
        data: {
          patient_id: patient.id,
          doctor_id: data.doctor_id,
          date: appointmentDate,
          start_time: data.start_time,
          end_time: data.end_time,
          status: 'PENDING',
          appointment_type: data.appointment_type || 'ONLINE',
        },
      });
      
      const doctorUser = await tx.doctor.findUnique({ where: { id: data.doctor_id }, select: { user_id: true } });
      if (doctorUser) {
        await tx.notification.create({
          data: {
            user_id: doctorUser.user_id,
            content: `You have a new appointment booking for ${appointmentDate.toLocaleDateString()}`
          }
        });
      }

      return newAppt;
    },
    {
      isolationLevel: 'Serializable', // Highest isolation level to prevent race conditions in double booking
    }
  );

  return appointment;
};

const updateAppointmentStatus = async (userId, userRole, appointmentId, data) => {
  const appointment = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    include: {
      patient: true,
      doctor: true,
    }
  });

  if (!appointment) {
    throw new AppError('Appointment not found', 404);
  }

  // Authorization check (case-insensitive)
  const normalizedRole = userRole.toUpperCase();
  if (normalizedRole === 'PATIENT' && appointment.patient.user_id !== userId) {
    throw new AppError('You do not have permission to update this appointment', 403);
  }
  if (normalizedRole === 'DOCTOR' && appointment.doctor.user_id !== userId) {
    throw new AppError('You do not have permission to update this appointment', 403);
  }

  // State machine rules
  if (normalizedRole === 'PATIENT') {
    if (data.status !== 'CANCELLED') {
      throw new AppError('Patients can only cancel appointments', 400);
    }
  }

  const updateData = { status: data.status };

  const updatedAppointment = await prisma.appointment.update({
    where: { id: appointmentId },
    data: updateData,
  });

  if (normalizedRole === 'DOCTOR') {
    await prisma.notification.create({
      data: {
        user_id: appointment.patient.user_id,
        content: `Your appointment status was updated to ${data.status}`
      }
    });
  }

  return updatedAppointment;
};

const getUserAppointments = async (userId, userRole, page = 1, limit = 10) => {
  let whereClause = {};

  const normalizedRole = userRole.toUpperCase();
  if (normalizedRole === 'PATIENT') {
    const patient = await prisma.patient.findUnique({ where: { user_id: userId } });
    if (!patient) throw new AppError('Patient profile not found', 404);
    whereClause.patient_id = patient.id;
  } else if (normalizedRole === 'DOCTOR') {
    const doctor = await prisma.doctor.findUnique({ where: { user_id: userId } });
    if (!doctor) throw new AppError('Doctor profile not found', 404);
    whereClause.doctor_id = doctor.id;
  } else {
    throw new AppError('Only Patients and Doctors can view appointments', 403);
  }

  const skip = (page - 1) * limit;

  const [appointments, total] = await Promise.all([
    prisma.appointment.findMany({
      where: whereClause,
      include: {
        patient: {
          include: { user: { select: { full_name: true, email: true } } }
        },
        doctor: {
          include: { user: { select: { full_name: true, email: true } } }
        }
      },
      orderBy: {
        date: 'asc'
      },
      skip,
      take: limit
    }),
    prisma.appointment.count({ where: whereClause })
  ]);

  return {
    appointments,
    meta: {
      totalItems: total,
      currentPage: page,
      totalPages: Math.ceil(total / limit)
    }
  };
};

const payAppointment = async (userId, appointmentId) => {
  const appointment = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    include: { patient: true }
  });

  if (!appointment) {
    throw new AppError('Appointment not found', 404);
  }

  if (appointment.patient.user_id !== userId) {
    throw new AppError('You are not authorized to pay for this appointment', 403);
  }

  // Schema might use 'PENDING' based on Prisma enum formatting
  const currentStatus = appointment.status.toUpperCase();
  if (currentStatus !== 'PENDING') {
    throw new AppError('Only pending appointments can be paid for', 400);
  }

  // Simulate a 2-second delay for the payment gateway
  await new Promise(resolve => setTimeout(resolve, 2000));

  // Note: Depending on Prisma schema, the enum might be 'CONFIRMED' or 'Confirmed'
  // I will use 'CONFIRMED' as defined in schema.prisma: `enum AppointmentStatus { PENDING CONFIRMED ... }`
  const updatedAppointment = await prisma.appointment.update({
    where: { id: appointmentId },
    data: { status: 'CONFIRMED' }
  });

  return updatedAppointment;
};

const getSessionAgoraToken = async (userId, userRole, sessionId) => {
  const appointment = await prisma.appointment.findUnique({
    where: { id: sessionId },
    include: {
      patient: true,
      doctor: true,
    },
  });

  if (!appointment) {
    throw new AppError('Session appointment not found', 404);
  }

  const normalizedRole = userRole.toUpperCase();
  const isAuthorizedPatient =
    normalizedRole === 'PATIENT' && appointment.patient?.user_id === userId;
  const isAuthorizedDoctor =
    normalizedRole === 'DOCTOR' && appointment.doctor?.user_id === userId;

  if (!isAuthorizedPatient && !isAuthorizedDoctor) {
    throw new AppError('You do not have permission to join this session', 403);
  }

  if (appointment.appointment_type === 'OFFLINE') {
    throw new AppError('Video calls are only available for online appointments', 400);
  }

  if (appointment.status.toUpperCase() !== 'CONFIRMED') {
    throw new AppError('Video session is only available for confirmed appointments', 400);
  }

  const appId = process.env.AGORA_APP_ID?.trim();
  const appCertificate = process.env.AGORA_APP_CERTIFICATE?.trim();

  if (
    !appId ||
    !appCertificate ||
    appId.startsWith('your_') ||
    appCertificate.startsWith('your_')
  ) {
    throw new AppError(
      'Agora credentials (AGORA_APP_ID and AGORA_APP_CERTIFICATE) are not configured on the server.',
      500
    );
  }

  const channelName = appointment.id;
  const uid = buildAgoraUid(userId, normalizedRole);
  const token = RtcTokenBuilder.buildTokenWithUid(
    appId,
    appCertificate,
    channelName,
    uid,
    RtcRole.PUBLISHER,
    AGORA_TOKEN_EXPIRY_SECONDS,
    AGORA_TOKEN_EXPIRY_SECONDS
  );

  return {
    appId,
    channelName,
    token,
    uid,
  };
};

module.exports = {
  bookAppointment,
  updateAppointmentStatus,
  getUserAppointments,
  payAppointment,
  getSessionAgoraToken,
};
