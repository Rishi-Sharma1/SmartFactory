import * as telemetryService from './telemetry.service.js';
import {
  callMlDiagnoseBatch,
  getMachineHealthPrediction,
} from '../../services/healthPredictor.service.js';

export const getSimulatorMachines = async (req, res, next) => {
  try {
    const factoryId = req.query.factoryId || req.headers['x-factory-id'];
    if (!factoryId) {
      return res.status(400).json({ error: 'factoryId query parameter or X-Factory-ID header is required' });
    }

    const machines = await telemetryService.getMachinesForSimulator(factoryId);
    res.json({ factoryId, machines });
  } catch (err) {
    next(err);
  }
};

export const ingestTelemetry = async (req, res, next) => {
  try {
    const factoryId = req.body.factoryId || req.query.factoryId || req.headers['x-factory-id'];
    if (!factoryId) {
      return res.status(400).json({ error: 'factoryId is required in body, query, or header' });
    }

    const payload = req.body.readings || req.body;
    const result = await telemetryService.ingestReadings(factoryId, payload);
    res.json({ message: 'Telemetry readings ingested successfully', ...result });
  } catch (err) {
    next(err);
  }
};

export const getMachineTelemetry = async (req, res, next) => {
  try {
    const { machineId } = req.params;
    const limit = req.query.limit ? parseInt(req.query.limit, 10) : 50;

    const data = await telemetryService.getMachineTelemetry(machineId, req.factoryId, limit);
    res.json(data);
  } catch (err) {
    next(err);
  }
};

export const getMachineHealth = async (req, res, next) => {
  try {
    const { machineId } = req.params;
    const prediction = await getMachineHealthPrediction(machineId, req.factoryId);
    res.json({ machineId, prediction });
  } catch (err) {
    next(err);
  }
};

export const diagnoseFailureMode = async (req, res, next) => {
  try {
    const { records } = req.body;
    const results = await callMlDiagnoseBatch(records);
    if (!results) {
      return res.status(503).json({
        error: 'ML diagnostic service is currently unavailable',
      });
    }
    res.json({ results });
  } catch (err) {
    next(err);
  }
};
