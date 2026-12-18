const AppError = require('../utils/AppError');

const validate = (schema, property = 'body') => (req, res, next) => {
    try {
        req[property] = schema.parse(req[property]);
        next();
    } catch (error) {
        if (error.name === 'ZodError') {
            const issues = error.errors || error.issues || [];
            const message = issues
                .map(issue => {
                    const field = issue.path && issue.path.length > 0
                        ? issue.path.join(' ').replace(/_/g, ' ')
                        : '';
                    return field ? `${field.charAt(0).toUpperCase() + field.slice(1)}: ${issue.message}` : issue.message;
                })
                .join('. ');
            return next(new AppError(message || 'Please check your input and try again.', 400));
        }
        next(error);
    }
};

module.exports = validate;