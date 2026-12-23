import prisma from '../../config/db.js';
import { emitToFactory } from '../../config/socket.js';

export const checkProductionAlerts = async (productionRecord, factoryId) => {
  try {
    const config = await prisma.alertConfig.findUnique({
      where: { factoryId },
    });

    const prodThreshold = config?.productionThresholdPct ?? 80;
    const rejThreshold = config?.rejectionThresholdPct ?? 5;

    const target = productionRecord.targetUnits || 1;
    const produced = productionRecord.producedUnits || 0;
    const rejected = productionRecord.rejectedUnits || 0;

    const efficiencyPct = (produced / target) * 100;
    const rejectionRatePct = produced > 0 ? (rejected / produced) * 100 : 0;

    // 1. Efficiency check
    if (efficiencyPct < prodThreshold) {
      const msg = `Low production efficiency on line: ${efficiencyPct.toFixed(1)}% (Target: ${prodThreshold}%)`;
      const notification = await prisma.notification.create({
        data: {
          factoryId,
          type: 'LOW_PRODUCTION',
          severity: 'WARNING',
          message: msg,
        },
      });

      emitToFactory(factoryId, 'alert:fired', notification);
    }

    // 2. Rejection rate check
    if (rejectionRatePct > rejThreshold) {
      const severity = rejectionRatePct > 10 ? 'CRITICAL' : 'WARNING';
      const msg = `High rejection rate detected: ${rejectionRatePct.toFixed(1)}% (${rejected} units rejected)`;
      const notification = await prisma.notification.create({
        data: {
          factoryId,
          type: 'HIGH_REJECTION',
          severity,
          message: msg,
        },
      });

      emitToFactory(factoryId, 'alert:fired', notification);
    }
  } catch (err) {
    console.error('Alert Engine Error (Production):', err.message);
  }
};

export const checkMachineAlerts = async (machine, alertType, extraDetails = '', factoryId) => {
  try {
    let severity = 'WARNING';
    let message = '';

    if (alertType === 'MACHINE_FAULT') {
      severity = 'CRITICAL';
      message = `Machine Fault reported on ${machine.name} (${machine.type}): ${extraDetails}`;
    } else if (alertType === 'MACHINE_IDLE') {
      severity = 'WARNING';
      message = `Machine ${machine.name} has been idle beyond threshold: ${extraDetails}`;
    }

    if (message) {
      const notification = await prisma.notification.create({
        data: {
          factoryId,
          type: alertType,
          severity,
          message,
        },
      });

      emitToFactory(factoryId, 'alert:fired', notification);
    }
  } catch (err) {
    console.error('Alert Engine Error (Machine):', err.message);
  }
};

/**
 * Evaluates telemetry metrics against factory threshold limits.
 * Emits notifications ONLY (does not log fault). Includes cooldown deduplication logic.
 */
export const checkTelemetryAlerts = async (machineId, machineName, factoryId, metrics) => {
  try {
    const config = await prisma.alertConfig.findUnique({
      where: { factoryId },
    });

    const tempLimit = config?.tempMaxThreshold ?? 85.0;
    const vibLimit = config?.vibMaxThreshold ?? 5.0;
    const rpmMinLimit = config?.rpmMinThreshold ?? 800.0;
    const rpmMaxLimit = config?.rpmMaxThreshold ?? 3000.0;
    const cooldownMinutes = config?.alertCooldownMinutes ?? 10;

    const cooldownCutoff = new Date(Date.now() - cooldownMinutes * 60 * 1000);

    const breaches = [];

    if (metrics.temperature > tempLimit) {
      breaches.push({
        metricKey: 'Temperature',
        message: `High Temperature on ${machineName}: ${metrics.temperature.toFixed(1)}°C (Limit: ${tempLimit}°C)`,
        severity: metrics.temperature > tempLimit + 15 ? 'CRITICAL' : 'WARNING',
      });
    }

    if (metrics.vibration > vibLimit) {
      breaches.push({
        metricKey: 'Vibration',
        message: `High Vibration on ${machineName}: ${metrics.vibration.toFixed(2)} mm/s (Limit: ${vibLimit} mm/s)`,
        severity: metrics.vibration > vibLimit + 3 ? 'CRITICAL' : 'WARNING',
      });
    }

    if (metrics.rpm < rpmMinLimit || metrics.rpm > rpmMaxLimit) {
      breaches.push({
        metricKey: 'RPM',
        message: `RPM Out-of-Range on ${machineName}: ${metrics.rpm} RPM (Limits: ${rpmMinLimit}-${rpmMaxLimit} RPM)`,
        severity: 'WARNING',
      });
    }

    for (const breach of breaches) {
      // Deduplication check: see if a notification for this machine & metric key was emitted within cooldown
      const existingAlert = await prisma.notification.findFirst({
        where: {
          factoryId,
          message: { contains: `${breach.metricKey} on ${machineName}` },
          createdAt: { gte: cooldownCutoff },
        },
      });

      if (!existingAlert) {
        const notification = await prisma.notification.create({
          data: {
            factoryId,
            type: 'MACHINE_FAULT',
            severity: breach.severity,
            message: breach.message,
          },
        });

        emitToFactory(factoryId, 'alert:fired', notification);
      }
    }
  } catch (err) {
    console.error('Alert Engine Error (Telemetry):', err.message);
  }
};
