import http from 'http';
import app from './src/app.js';
import env from './src/config/env.js';
import { initSocket } from './src/config/socket.js';
import { cleanupOldTelemetry } from './src/services/telemetryCleanup.service.js';
import { runHealthPredictions } from './src/services/healthPredictor.service.js';

const server = http.createServer(app);

// Initialize Socket.IO instance
initSocket(server);

// Schedule 7-day telemetry downsampling & rollup cleanup job every 6 hours
const SIX_HOURS = 6 * 60 * 60 * 1000;
setInterval(() => {
  cleanupOldTelemetry(7);
}, SIX_HOURS);

// Schedule ML predictive maintenance scoring every 30 seconds
const PREDICTION_INTERVAL_MS = 30 * 1000;
setInterval(() => {
  runHealthPredictions();
}, PREDICTION_INTERVAL_MS);

const PORT = env.PORT || 4000;

server.listen(PORT, () => {
  console.log(`Smart Factory Backend Server running on port ${PORT} [${env.NODE_ENV}]`);
  setTimeout(() => {
    runHealthPredictions();
  }, 5000);
});
