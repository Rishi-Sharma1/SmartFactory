import { z } from 'zod';

const singleReadingSchema = z.object({
  machineId: z.string().uuid({ message: 'Valid Machine UUID is required' }),
  temp: z.number().optional(),
  temperature: z.number().optional(),
  vib: z.number().optional(),
  vibration: z.number().optional(),
  rpm: z.number(),
  state: z.enum(['HEALTHY', 'DEGRADING', 'FAULT', 'REPAIR']).optional(),
  timestamp: z.union([z.string(), z.number(), z.date()]).optional(),
  ts: z.union([z.string(), z.number(), z.date()]).optional(),
}).refine(
  (data) => data.temp !== undefined || data.temperature !== undefined,
  { message: 'Temperature (temp or temperature) is required' }
).refine(
  (data) => data.vib !== undefined || data.vibration !== undefined,
  { message: 'Vibration (vib or vibration) is required' }
);

export const ingestTelemetrySchema = z.object({
  body: z.object({
    factoryId: z.string().min(1, 'Factory ID is required'),
    readings: z.array(singleReadingSchema).min(1, 'At least one reading is required'),
  }).or(
    z.object({
      factoryId: z.string().min(1, 'Factory ID is required'),
      machineId: z.string().uuid(),
      temp: z.number().optional(),
      temperature: z.number().optional(),
      vib: z.number().optional(),
      vibration: z.number().optional(),
      rpm: z.number(),
      state: z.enum(['HEALTHY', 'DEGRADING', 'FAULT', 'REPAIR']).optional(),
      timestamp: z.union([z.string(), z.number(), z.date()]).optional(),
      ts: z.union([z.string(), z.number(), z.date()]).optional(),
    })
  ),
});

const tabularDiagnosticRecordSchema = z.object({
  machine_id: z.string().min(1).default('machine-1'),
  type: z.enum(['L', 'M', 'H']).default('M'),
  air_temp_k: z.number(),
  process_temp_k: z.number(),
  rot_speed_rpm: z.number(),
  torque_nm: z.number(),
  tool_wear_min: z.number().min(0),
});

export const diagnoseFailureModeSchema = z.object({
  body: z.object({
    records: z.array(tabularDiagnosticRecordSchema).min(1).max(500),
  }),
});
