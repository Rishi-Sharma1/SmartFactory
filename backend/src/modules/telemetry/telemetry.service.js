import prisma from '../../config/db.js';
import { emitToFactory } from '../../config/socket.js';
import { checkTelemetryAlerts } from '../alerts/alert.engine.js';

/**
 * Returns machine metadata (id, name, type, status) for a given factory.
 * Used by the simulator to discover machines.
 */
export const getMachinesForSimulator = async (factoryId) => {
  let machines = await prisma.machine.findMany({
    where: { factoryId },
    select: {
      id: true,
      name: true,
      type: true,
      status: true,
    },
    orderBy: { createdAt: 'asc' },
  });

  // If factory has no machines yet, initialize a default line and machine
  if (machines.length === 0) {
    let line = await prisma.productionLine.findFirst({ where: { factoryId } });
    if (!line) {
      line = await prisma.productionLine.create({
        data: { name: 'Line A - Main Assembly', factoryId },
      });
    }

    await prisma.machine.createMany({
      data: [
        {
          factoryId,
          lineId: line.id,
          name: 'CNC Milling Unit A-1',
          type: 'CNC Milling',
          status: 'ACTIVE',
        },
        {
          factoryId,
          lineId: line.id,
          name: 'Injection Mold B-2',
          type: 'Injection Molding',
          status: 'ACTIVE',
        },
        {
          factoryId,
          lineId: line.id,
          name: 'Hydraulic Press C-1',
          type: 'Hydraulic Press',
          status: 'ACTIVE',
        },
      ],
    });

    machines = await prisma.machine.findMany({
      where: { factoryId },
      select: {
        id: true,
        name: true,
        type: true,
        status: true,
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  return machines;
};

/**
 * Batch ingests wide IoT telemetry readings, updates machine state machine transitions,
 * evaluates threshold alerts, and broadcasts to live Socket.IO factory room.
 */
export const ingestReadings = async (factoryId, rawReadings) => {
  const readingsList = Array.isArray(rawReadings) ? rawReadings : [rawReadings];
  if (readingsList.length === 0) return { inserted: 0 };

  // Fetch all valid machine IDs for this factory to ensure multi-tenant isolation
  const validMachines = await prisma.machine.findMany({
    where: { factoryId },
    select: { id: true, name: true, status: true },
  });
  const machineMap = new Map(validMachines.map((m) => [m.id, m]));

  const recordsToInsert = [];
  const broadcastEvents = [];

  // Find a system user ID to set as reporter for automated simulator fault logs
  let systemUser = await prisma.user.findFirst({ select: { id: true } });

  for (const item of readingsList) {
    const machine = machineMap.get(item.machineId);
    if (!machine) {
      continue; // Skip readings for machines outside the specified factory
    }

    const temperature = Number(item.temp ?? item.temperature ?? 0);
    const vibration = Number(item.vib ?? item.vibration ?? 0);
    const rpm = Number(item.rpm ?? 0);
    const timestamp = item.ts || item.timestamp ? new Date(item.ts || item.timestamp) : new Date();

    recordsToInsert.push({
      machineId: item.machineId,
      factoryId,
      temperature,
      vibration,
      rpm,
      timestamp,
    });

    const payload = {
      machineId: item.machineId,
      machineName: machine.name,
      factoryId,
      temperature,
      vibration,
      rpm,
      state: item.state || machine.status,
      timestamp: timestamp.toISOString(),
    };

    broadcastEvents.push(payload);

    // ─── Handle Simulator State Machine Transitions ───────────────────────
    if (item.state) {
      if (item.state === 'FAULT' && machine.status !== 'FAULT') {
        // Transition: -> FAULT. Update status and create a maintenance log
        await prisma.machine.update({
          where: { id: machine.id },
          data: { status: 'FAULT' },
        });
        machine.status = 'FAULT';

        // Check if there is already an open fault log
        const openLog = await prisma.maintenanceLog.findFirst({
          where: { machineId: machine.id, downtimeEnd: null },
        });

        if (!openLog && systemUser) {
          const log = await prisma.maintenanceLog.create({
            data: {
              machineId: machine.id,
              reportedBy: systemUser.id,
              faultDescription: `Automated Telemetry Sensor Fault: Temp ${temperature.toFixed(1)}°C, Vib ${vibration.toFixed(2)} mm/s`,
              downtimeStart: timestamp,
              maintenanceType: 'CORRECTIVE',
            },
          });

          emitToFactory(factoryId, 'machine:fault', {
            machineId: machine.id,
            name: machine.name,
            description: log.faultDescription,
            severity: 'CRITICAL',
            reportedBy: 'IoT Telemetry Node',
          });
        }
      } else if (item.state === 'REPAIR' && machine.status !== 'MAINTENANCE') {
        // Transition: -> REPAIR (MAINTENANCE)
        await prisma.machine.update({
          where: { id: machine.id },
          data: { status: 'MAINTENANCE' },
        });
        machine.status = 'MAINTENANCE';

        emitToFactory(factoryId, 'machine:updated', {
          machineId: machine.id,
          name: machine.name,
          status: 'MAINTENANCE',
        });
      } else if (item.state === 'HEALTHY' && (machine.status === 'FAULT' || machine.status === 'MAINTENANCE')) {
        // Transition: -> HEALTHY. Resolve open maintenance log & return status to ACTIVE
        await prisma.machine.update({
          where: { id: machine.id },
          data: { status: 'ACTIVE', lastMaintenance: timestamp },
        });
        machine.status = 'ACTIVE';

        const openLog = await prisma.maintenanceLog.findFirst({
          where: { machineId: machine.id, downtimeEnd: null },
        });

        if (openLog) {
          const downtimeEnd = timestamp;
          const downtimeMinutes = Math.round((downtimeEnd.getTime() - new Date(openLog.downtimeStart).getTime()) / (1000 * 60));
          await prisma.maintenanceLog.update({
            where: { id: openLog.id },
            data: {
              downtimeEnd,
              resolvedBy: systemUser?.id || openLog.reportedBy,
            },
          });

          emitToFactory(factoryId, 'machine:resolved', {
            machineId: machine.id,
            name: machine.name,
            downtimeMinutes,
          });
        }
      }
    }

    // ─── Evaluate Threshold Alerts (Notifications ONLY, no logFault) ───
    await checkTelemetryAlerts(machine.id, machine.name, factoryId, {
      temperature,
      vibration,
      rpm,
    });
  }

  // Bulk save wide readings to database with fallback if Prisma client not reloaded
  if (recordsToInsert.length > 0) {
    if (prisma.sensorReading?.createMany) {
      await prisma.sensorReading.createMany({
        data: recordsToInsert,
      });
    } else {
      for (const rec of recordsToInsert) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO "SensorReading" ("id", "machineId", "factoryId", "temperature", "vibration", "rpm", "timestamp") VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)`,
          rec.machineId,
          rec.factoryId,
          rec.temperature,
          rec.vibration,
          rec.rpm,
          rec.timestamp
        );
      }
    }
  }

  // Broadcast latest readings to the factory Socket.IO room
  for (const event of broadcastEvents) {
    emitToFactory(factoryId, 'telemetry:reading', event);
  }

  return { inserted: recordsToInsert.length };
};

/**
 * Returns recent wide telemetry sensor readings for a given machine,
 * enforcing factory ownership.
 */
export const getMachineTelemetry = async (machineId, factoryId, limit = 50) => {
  const machine = await prisma.machine.findFirst({
    where: { id: machineId, factoryId },
  });

  if (!machine) {
    throw { statusCode: 404, message: 'Machine not found in this factory' };
  }

  let readings = [];
  if (prisma.sensorReading?.findMany) {
    readings = await prisma.sensorReading.findMany({
      where: { machineId },
      orderBy: { timestamp: 'desc' },
      take: limit,
    });
  } else {
    readings = await prisma.$queryRawUnsafe(
      `SELECT "id", "machineId", "factoryId", "temperature", "vibration", "rpm", "timestamp" FROM "SensorReading" WHERE "machineId" = $1 ORDER BY "timestamp" DESC LIMIT $2`,
      machineId,
      limit
    );
  }

  return {
    machineId,
    machineName: machine.name,
    machineType: machine.type,
    readings: readings.reverse(), // Chronological order for chart rendering
  };
};
