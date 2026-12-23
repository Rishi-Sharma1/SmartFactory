import env from '../config/env.js';

/**
 * Middleware to authenticate background services and IoT simulators
 * via the X-Service-Key HTTP header.
 */
export const serviceAuthMiddleware = (req, res, next) => {
  const serviceKey = req.headers['x-service-key'];

  if (!serviceKey || serviceKey !== env.SIMULATOR_API_KEY) {
    return res.status(401).json({ error: 'Unauthorized: Invalid or missing service API key' });
  }

  next();
};

export default serviceAuthMiddleware;
