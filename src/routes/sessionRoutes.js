const express = require('express');
const appointmentController = require('../controllers/appointmentController');
const authMiddleware = require('../middlewares/authMiddleware');
const roleMiddleware = require('../middlewares/roleMiddleware');

const router = express.Router();

router.use(authMiddleware);

router.get(
  '/:sessionId/agora-token',
  roleMiddleware('PATIENT', 'DOCTOR'),
  appointmentController.getAgoraToken
);

module.exports = router;
