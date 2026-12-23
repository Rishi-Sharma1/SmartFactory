import prisma from '../config/db.js';

/**
 * Aggregates raw SensorReading records older than retentionDays into 1-minute
 * SensorReadingRollup buckets before purging raw records.
 */
export const cleanupOldTelemetry = async (retentionDays = 7) => {
  try {
    const cutoffDate = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);

    // Fetch raw readings older than retention cutoff
    const oldReadings = await prisma.sensorReading.findMany({
      where: { timestamp: { lt: cutoffDate } },
      orderBy: { timestamp: 'asc' },
    });

    if (oldReadings.length === 0) {
      return { rolledUpCount: 0, deletedCount: 0 };
    }

    // Group readings by machineId, factoryId, and 1-minute bucket timestamp
    const bucketMap = new Map();

    for (const r of oldReadings) {
      const bucketMs = Math.floor(new Date(r.timestamp).getTime() / (60 * 1000)) * (60 * 1000);
      const bucketDate = new Date(bucketMs);
      const key = `${r.machineId}_${bucketMs}`;

      if (!bucketMap.has(key)) {
        bucketMap.set(key, {
          machineId: r.machineId,
          factoryId: r.factoryId,
          bucket: bucketDate,
          temps: [],
          vibs: [],
          rpms: [],
        });
      }

      const group = bucketMap.get(key);
      group.temps.push(r.temperature);
      group.vibs.push(r.vibration);
      group.rpms.push(r.rpm);
    }

    // Calculate aggregations and perform upserts into SensorReadingRollup
    let rolledUpCount = 0;
    for (const group of bucketMap.values()) {
      const tempAvg = group.temps.reduce((a, b) => a + b, 0) / group.temps.length;
      const tempMin = Math.min(...group.temps);
      const tempMax = Math.max(...group.temps);

      const vibAvg = group.vibs.reduce((a, b) => a + b, 0) / group.vibs.length;
      const vibMin = Math.min(...group.vibs);
      const vibMax = Math.max(...group.vibs);

      const rpmAvg = group.rpms.reduce((a, b) => a + b, 0) / group.rpms.length;
      const rpmMin = Math.min(...group.rpms);
      const rpmMax = Math.max(...group.rpms);

      await prisma.sensorReadingRollup.upsert({
        where: {
          machineId_bucket: {
            machineId: group.machineId,
            bucket: group.bucket,
          },
        },
        update: {
          tempAvg, tempMin, tempMax,
          vibAvg, vibMin, vibMax,
          rpmAvg, rpmMin, rpmMax,
        },
        create: {
          machineId: group.machineId,
          factoryId: group.factoryId,
          bucket: group.bucket,
          tempAvg, tempMin, tempMax,
          vibAvg, vibMin, vibMax,
          rpmAvg, rpmMin, rpmMax,
        },
      });

      rolledUpCount++;
    }

    // Delete aggregated raw SensorReading records
    const deleteResult = await prisma.sensorReading.deleteMany({
      where: { timestamp: { lt: cutoffDate } },
    });

    console.log(`[Telemetry Retention] Aggregated ${rolledUpCount} minute rollups; deleted ${deleteResult.count} raw readings older than ${cutoffDate.toISOString()}`);
    return { rolledUpCount, deletedCount: deleteResult.count };
  } catch (err) {
    console.error('[Telemetry Retention Error]:', err.message);
    return { error: err.message };
  }
};
