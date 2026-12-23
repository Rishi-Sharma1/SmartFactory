import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import jwt from 'jsonwebtoken';

import app from '../src/app.js';
import env from '../src/config/env.js';
import {
  callMlDiagnoseBatch,
  callMlPredictBatch,
} from '../src/services/healthPredictor.service.js';

test('GET /api/v1/telemetry/machine/:id/health requires auth token', async () => {
  const res = await request(app).get('/api/v1/telemetry/machine/test-id/health');
  assert.equal(res.status, 401);
});

test('GET /api/v1/telemetry/machine/:id/health requires X-Factory-ID', async () => {
  const token = jwt.sign({ sub: 'test-user-id', factories: [] }, env.JWT_ACCESS_SECRET);
  const res = await request(app)
    .get('/api/v1/telemetry/machine/test-id/health')
    .set('Authorization', `Bearer ${token}`);
  assert.equal(res.status, 400);
});

test('callMlPredictBatch returns [] for empty payload and null gracefully when ML service unreachable', async () => {
  const emptyRes = await callMlPredictBatch([]);
  assert.deepEqual(emptyRes, []);

  // Point temporarily to an unused local port to verify graceful degradation
  const originalUrl = env.ML_SERVICE_URL;
  env.ML_SERVICE_URL = 'http://127.0.0.1:19999';
  try {
    const res = await callMlPredictBatch([
      {
        machine_id: 'm-1',
        machine_type: 'CNC Milling',
        readings: [
          {
            timestamp: new Date().toISOString(),
            temperature: 65.2,
            vibration: 1.5,
            rpm: 2400,
          },
        ],
      },
    ]);
    assert.equal(res, null);
  } finally {
    env.ML_SERVICE_URL = originalUrl;
  }
});

test('POST /api/v1/telemetry/diagnose requires auth token and X-Factory-ID', async () => {
  const unauth = await request(app).post('/api/v1/telemetry/diagnose').send({ records: [] });
  assert.equal(unauth.status, 401);

  const token = jwt.sign({ sub: 'test-user-id', factories: [] }, env.JWT_ACCESS_SECRET);
  const missingFactory = await request(app)
    .post('/api/v1/telemetry/diagnose')
    .set('Authorization', `Bearer ${token}`)
    .send({ records: [] });
  assert.equal(missingFactory.status, 400);
});

test('callMlDiagnoseBatch returns [] for empty input and null when ML service unreachable', async () => {
  const emptyRes = await callMlDiagnoseBatch([]);
  assert.deepEqual(emptyRes, []);

  const originalUrl = env.ML_SERVICE_URL;
  env.ML_SERVICE_URL = 'http://127.0.0.1:19999';
  try {
    const res = await callMlDiagnoseBatch([
      {
        machine_id: 'm-1',
        type: 'M',
        air_temp_k: 300.0,
        process_temp_k: 310.2,
        rot_speed_rpm: 1550,
        torque_nm: 38.0,
        tool_wear_min: 90,
      },
    ]);
    assert.equal(res, null);
  } finally {
    env.ML_SERVICE_URL = originalUrl;
  }
});
