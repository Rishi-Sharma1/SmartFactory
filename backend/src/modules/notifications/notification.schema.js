import { z } from 'zod';

export const updateConfigSchema = z.object({
  body: z.object({
    productionThresholdPct: z.number().int().min(1).max(100).optional(),
    rejectionThresholdPct: z.number().int().min(1).max(100).optional(),
    machineIdleMinutes: z.number().int().min(1).optional(),
    tempMaxThreshold: z.number().min(0).max(300).optional(),
    vibMaxThreshold: z.number().min(0).max(50).optional(),
    rpmMinThreshold: z.number().min(0).max(10000).optional(),
    rpmMaxThreshold: z.number().min(0).max(10000).optional(),
    alertCooldownMinutes: z.number().int().min(1).max(1440).optional(),
  }),
});
