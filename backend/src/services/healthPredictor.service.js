import prisma from '../config/db.js';
import env from '../config/env.js';
import { emitToFactory } from '../config/socket.js';

const latestHealthCache = new Map();
const CACHE_TTL_MS = 25 * 1000;

/**
 * Shared POST helper for calling the Python FastAPI ML microservice.
 * Returns parsed JSON or null if the ML service is unreachable/errors.
 */
const postToMlService = async (path, payload) => {
  try {
    const response = await fetch(`${env.ML_SERVICE_URL}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Key': env.SIMULATOR_API_KEY,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      console.warn(`[HealthPredictor] ML service ${path} HTTP ${response.status}: ${errText}`);
      return null;
    }

    return await response.json();
  } catch (err) {
    console.warn(`[HealthPredictor] ML service unavailable (${err.message}). Continuing without ML scoring.`);
    return null;
  }
};

/**
 * Calls the Python FastAPI ML microservice for a batch of machine telemetry payloads.
 * Returns an array of prediction objects or null if the ML service is unreachable.
 */
export const callMlPredictBatch = async (machinesPayload) => {
  if (!machinesPayload || machinesPayload.length === 0) return [];
  return postToMlService('/api/v1/predict/batch', { machines: machinesPayload });
};

/**
 * Calls the Python FastAPI ML microservice for tabular failure-mode diagnostics.
 * Returns an array of diagnostic results or null if the ML service is unreachable.
 */
export const callMlDiagnoseBatch = async (recordsPayload) => {
  if (!recordsPayload || recordsPayload.length === 0) return [];
  return postToMlService('/api/v1/diagnose/batch', { records: recordsPayload });
};

/**
 * Fetches recent chronological SensorReading rows for a single machine.
 */
const fetchRecentReadings = async (machineId, limit = 30) => {
  const rows = await prisma.sensorReading.findMany({
    where: { machineId },
    orderBy: { timestamp: 'desc' },
    take: limit,
    select: {
      timestamp: true,
      temperature: true,
      vibration: true,
      rpm: true,
    },
  });

  return rows.reverse().map((r) => ({
    timestamp: r.timestamp.toISOString(),
    temperature: Number(r.temperature),
    vibration: Number(r.vibration),
    rpm: Number(r.rpm),
  }));
};

/**
 * Evaluates cooldown-deduplicated predictive maintenance alerts when anomaly_status !== 'NORMAL'.
 */
const evaluatePredictiveAlert = async (machine, prediction, cooldownMinutes = 10) => {
  if (!prediction || prediction.anomaly_status === 'NORMAL') return;

  const cooldownCutoff = new Date(Date.now() - cooldownMinutes * 60 * 1000);
  const existingAlert = await prisma.notification.findFirst({
    where: {
      factoryId: machine.factoryId,
      message: { contains: `ML Predictive Alert on ${machine.name}` },
      createdAt: { gte: cooldownCutoff },
    },
  });

  if (existingAlert) return;

  const rulPart =
    prediction.predicted_failure_hours != null
      ? `, est. RUL ${prediction.predicted_failure_hours}h`
      : '';
  const severity = prediction.anomaly_status === 'CRITICAL' ? 'CRITICAL' : 'WARNING';
  const message = `ML Predictive Alert on ${machine.name}: ${prediction.anomaly_status} (Health ${prediction.health_score}%${rulPart}) — ${prediction.top_concern}`;

  const notification = await prisma.notification.create({
    data: {
      factoryId: machine.factoryId,
      type: 'MACHINE_FAULT',
      severity,
      message,
    },
  });

  emitToFactory(machine.factoryId, 'alert:fired', notification);
};

/**
 * Scheduled job: fetches the last 30 SensorReading rows per active machine,
 * calls the FastAPI ML service, broadcasts machine:health_update, and creates
 * cooldown-deduplicated notifications for degrading/critical assets.
 */
export const runHealthPredictions = async (factoryIdFilter = null) => {
  try {
    const whereClause = {
      status: { in: ['ACTIVE', 'IDLE', 'FAULT'] },
      ...(factoryIdFilter ? { factoryId: factoryIdFilter } : {}),
    };

    const machines = await prisma.machine.findMany({
      where: whereClause,
      select: {
        id: true,
        name: true,
        type: true,
        factoryId: true,
        status: true,
      },
    });

    if (machines.length === 0) return [];

    const payload = [];
    const machineMap = new Map();

    for (const machine of machines) {
      const readings = await fetchRecentReadings(machine.id, 30);
      if (readings.length === 0) continue;

      machineMap.set(machine.id, machine);
      payload.push({
        machine_id: machine.id,
        machine_type: machine.type,
        readings,
      });
    }

    if (payload.length === 0) return [];

    const predictions = await callMlPredictBatch(payload);
    if (!predictions) return [];

    // Fetch cooldown configs per factory
    const factoryIds = [...new Set(machines.map((m) => m.factoryId))];
    const configs = await prisma.alertConfig.findMany({
      where: { factoryId: { in: factoryIds } },
      select: { factoryId: true, alertCooldownMinutes: true },
    });
    const cooldownMap = new Map(configs.map((c) => [c.factoryId, c.alertCooldownMinutes ?? 10]));

    for (const pred of predictions) {
      const machine = machineMap.get(pred.machine_id);
      if (!machine) continue;

      const enriched = {
        ...pred,
        factoryId: machine.factoryId,
        machineName: machine.name,
        updatedAt: new Date().toISOString(),
      };

      latestHealthCache.set(machine.id, {
        data: enriched,
        cachedAt: Date.now(),
      });

      emitToFactory(machine.factoryId, 'machine:health_update', enriched);
      await evaluatePredictiveAlert(machine, pred, cooldownMap.get(machine.factoryId) ?? 10);
    }

    return predictions;
  } catch (err) {
    console.error('[HealthPredictor] Prediction cycle failed:', err.message);
    return [];
  }
};

/**
 * Returns the latest ML health prediction for a specific machine (from cache or on-demand).
 */
export const getMachineHealthPrediction = async (machineId, factoryId) => {
  const machine = await prisma.machine.findFirst({
    where: { id: machineId, factoryId },
    select: { id: true, name: true, type: true, factoryId: true },
  });

  if (!machine) {
    throw { statusCode: 404, message: 'Machine not found in this factory' };
  }

  const cached = latestHealthCache.get(machineId);
  if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
    return cached.data;
  }

  const readings = await fetchRecentReadings(machineId, 30);
  if (readings.length === 0) {
    return null;
  }

  const predictions = await callMlPredictBatch([
    {
      machine_id: machine.id,
      machine_type: machine.type,
      readings,
    },
  ]);

  if (!predictions || predictions.length === 0) {
    return cached?.data || null;
  }

  const enriched = {
    ...predictions[0],
    factoryId: machine.factoryId,
    machineName: machine.name,
    updatedAt: new Date().toISOString(),
  };

  latestHealthCache.set(machineId, {
    data: enriched,
    cachedAt: Date.now(),
  });

  return enriched;
};
