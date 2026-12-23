import express from 'express';
import * as telemetryController from './telemetry.controller.js';
import serviceAuthMiddleware from '../../middleware/serviceAuth.middleware.js';
import authenticateToken from '../../middleware/auth.middleware.js';
import { resolveFactoryContext } from '../../middleware/rbac.middleware.js';
import validate from '../../middleware/validate.js';
import {
  diagnoseFailureModeSchema,
  ingestTelemetrySchema,
} from './telemetry.schema.js';

const router = express.Router();

// ─── Service Routes (Protected by Service API Key) ─────────────────────
router.get('/machines', serviceAuthMiddleware, telemetryController.getSimulatorMachines);
router.post('/ingest', serviceAuthMiddleware, validate(ingestTelemetrySchema), telemetryController.ingestTelemetry);

// ─── Dashboard Routes (Protected by User JWT + RBAC Factory Context) ──
router.get(
  '/machine/:machineId',
  authenticateToken,
  resolveFactoryContext,
  telemetryController.getMachineTelemetry
);
router.get(
  '/machine/:machineId/health',
  authenticateToken,
  resolveFactoryContext,
  telemetryController.getMachineHealth
);
router.post(
  '/diagnose',
  authenticateToken,
  resolveFactoryContext,
  validate(diagnoseFailureModeSchema),
  telemetryController.diagnoseFailureMode
);

export default router;
