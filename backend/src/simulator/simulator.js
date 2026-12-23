import http from 'http';
import https from 'https';

/**
 * Standalone IoT Telemetry Simulator Node Script
 * Command line arguments:
 *   --factory <factoryId>       (default: '7666d9c1-95f5-4fa5-a471-47f7ad2fac74')
 *   --interval <seconds>        (default: 10)
 *   --force-fault <machineId>   (forces specific machine into FAULT state)
 *   --backfill-days <N>         (generates N days of historical readings before live loop)
 *   --host <url>                (default: 'http://localhost:4000')
 *   --key <serviceApiKey>       (default: 'smart_factory_sim_secret_key_2026')
 */

// ─── CLI Argument Parser ────────────────────────────────────────────────
const args = process.argv.slice(2);
const getArg = (flag, defaultValue) => {
  const index = args.indexOf(flag);
  return index !== -1 && args[index + 1] ? args[index + 1] : defaultValue;
};

const factoryId = getArg('--factory', '7666d9c1-95f5-4fa5-a471-47f7ad2fac74');
const intervalSec = parseFloat(getArg('--interval', '10'));
const forceFaultId = getArg('--force-fault', null);
const backfillDays = parseInt(getArg('--backfill-days', '0'), 10);
const baseUrl = getArg('--host', `http://localhost:${process.env.PORT || 8001}`);
const serviceKey = getArg('--key', 'smart_factory_sim_secret_key_2026');

// ─── HTTP Helper Functions ──────────────────────────────────────────────
const httpRequest = (method, path, body = null) => {
  return new Promise((resolve, reject) => {
    const url = new URL(`${baseUrl}${path}`);
    const options = {
      method,
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Key': serviceKey,
        'X-Factory-ID': factoryId,
      },
    };

    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            resolve(data);
          }
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${data}`));
        }
      });
    });

    req.on('error', (err) => reject(err));
    if (body) {
      req.write(JSON.stringify(body));
    }
    req.end();
  });
};

// ─── Realistic Baseline Profiles Per Machine Type ─────────────────────
const MACHINE_PROFILES = {
  'CNC Milling': {
    tempBase: 65.0, tempNoise: 1.2, tempMax: 82.0,
    vibBase: 1.5, vibNoise: 0.3, vibMax: 4.8,
    rpmBase: 2400, rpmNoise: 50, rpmMin: 1800, rpmMax: 3200,
  },
  'Injection Molding': {
    tempBase: 195.0, tempNoise: 2.5, tempMax: 235.0,
    vibBase: 0.8, vibNoise: 0.15, vibMax: 3.5,
    rpmBase: 1200, rpmNoise: 30, rpmMin: 900, rpmMax: 1600,
  },
  'Hydraulic Press': {
    tempBase: 55.0, tempNoise: 1.0, tempMax: 78.0,
    vibBase: 2.8, vibNoise: 0.4, vibMax: 6.5,
    rpmBase: 850, rpmNoise: 20, rpmMin: 600, rpmMax: 1100,
  },
  'DEFAULT': {
    tempBase: 70.0, tempNoise: 1.5, tempMax: 85.0,
    vibBase: 2.0, vibNoise: 0.3, vibMax: 5.0,
    rpmBase: 1500, rpmNoise: 40, rpmMin: 800, rpmMax: 3000,
  },
};

const getProfile = (type) => MACHINE_PROFILES[type] || MACHINE_PROFILES['DEFAULT'];

// ─── In-Memory Machine Simulator Node Class ─────────────────────────────
class MachineNode {
  constructor(machine) {
    this.id = machine.id;
    this.name = machine.name;
    this.type = machine.type;
    this.profile = getProfile(machine.type);

    // State machine: 'HEALTHY' | 'DEGRADING' | 'FAULT' | 'REPAIR'
    this.state = machine.status === 'FAULT' ? 'FAULT' : (machine.status === 'MAINTENANCE' ? 'REPAIR' : 'HEALTHY');

    // Current metric state values (random walk start)
    this.temp = this.profile.tempBase;
    this.vib = this.profile.vibBase;
    this.rpm = this.profile.rpmBase;

    // Degradation drift & repair timers
    this.degradingCycles = 0;
    this.repairEndMs = 0;
  }

  step(forceFault = false) {
    const p = this.profile;

    // Force fault override flag
    if (forceFault && this.state !== 'FAULT') {
      this.state = 'FAULT';
      this.temp = p.tempMax + 5;
      this.vib = p.vibMax + 2;
    }

    const now = Date.now();

    // ─── State Machine Transitions ──────────────────────────────────────
    switch (this.state) {
      case 'HEALTHY': {
        // Random walk near baseline
        this.temp += (Math.random() - 0.48) * p.tempNoise;
        this.vib += (Math.random() - 0.48) * p.vibNoise;
        this.rpm += (Math.random() - 0.5) * p.rpmNoise;

        // Keep healthy values bounded near baseline
        this.temp = Math.max(p.tempBase - 5, Math.min(p.tempBase + 10, this.temp));
        this.vib = Math.max(p.vibBase - 0.5, Math.min(p.vibBase + 1.5, this.vib));

        // 5% chance to start degrading, 1% chance of sudden instant fault
        const rand = Math.random();
        if (rand < 0.01) {
          this.state = 'FAULT';
          this.temp = p.tempMax + 8.0;
          this.vib = p.vibMax + 2.5;
        } else if (rand < 0.06) {
          this.state = 'DEGRADING';
          this.degradingCycles = 0;
        }
        break;
      }

      case 'DEGRADING': {
        this.degradingCycles++;
        // Thermal and vibration drift upward over time
        this.temp += 0.4 + Math.random() * 0.5;
        this.vib += 0.08 + Math.random() * 0.1;
        this.rpm += (Math.random() - 0.55) * p.rpmNoise;

        // 10% chance of transient recovery back to HEALTHY
        if (Math.random() < 0.10) {
          this.state = 'HEALTHY';
        }
        // If metrics breach threshold or degrading cycles > 12, transition to FAULT
        else if (this.temp >= p.tempMax || this.vib >= p.vibMax || this.degradingCycles > 12) {
          this.state = 'FAULT';
        }
        break;
      }

      case 'FAULT': {
        // High error values while in fault state
        this.temp = Math.max(p.tempMax + 2, this.temp + (Math.random() - 0.5) * 2);
        this.vib = Math.max(p.vibMax + 1, this.vib + (Math.random() - 0.5) * 0.5);

        // Transition from FAULT -> REPAIR (simulated maintenance dispatch)
        this.state = 'REPAIR';
        // Random 5 to 30 minutes repair duration (speeded up for fast simulation)
        const repairDurationMinutes = 5 + Math.floor(Math.random() * 25);
        this.repairEndMs = now + repairDurationMinutes * 60 * 1000;
        console.log(`[Simulator] Machine ${this.name} entered REPAIR state (Duration: ${repairDurationMinutes} min)`);
        break;
      }

      case 'REPAIR': {
        // Temperature cools down during maintenance
        this.temp = Math.max(p.tempBase, this.temp - 2.5);
        this.vib = Math.max(p.vibBase, this.vib - 0.5);
        this.rpm = Math.max(0, this.rpm - 100);

        // Once repair duration expires (or 30% chance per cycle for demo speed), return to HEALTHY
        if (now >= this.repairEndMs || Math.random() < 0.3) {
          this.state = 'HEALTHY';
          this.temp = p.tempBase;
          this.vib = p.vibBase;
          this.rpm = p.rpmBase;
          console.log(`[Simulator] Machine ${this.name} REPAIR completed. Returned to HEALTHY.`);
        }
        break;
      }
    }

    return {
      machineId: this.id,
      temp: parseFloat(this.temp.toFixed(1)),
      vib: parseFloat(this.vib.toFixed(2)),
      rpm: Math.round(this.rpm),
      state: this.state,
    };
  }
}

// ─── Historical Backfill Generator ─────────────────────────────────────
const runBackfill = async (nodes, days) => {
  console.log(`[Simulator] Starting historical backfill for ${days} days...`);
  const now = Date.now();
  const totalMs = days * 24 * 60 * 60 * 1000;
  const intervalMs = 60 * 1000; // 1-minute historical resolution for fast backfill
  const steps = Math.floor(totalMs / intervalMs);

  const batchSize = 100;
  let accumulatedBatch = [];
  let sentCount = 0;

  for (let i = steps; i >= 0; i--) {
    const timestamp = new Date(now - i * intervalMs).toISOString();

    for (const node of nodes) {
      const reading = node.step();
      accumulatedBatch.push({
        ...reading,
        ts: timestamp,
      });

      if (accumulatedBatch.length >= batchSize) {
        try {
          await httpRequest('POST', '/api/v1/telemetry/ingest', {
            factoryId,
            readings: accumulatedBatch,
          });
          sentCount += accumulatedBatch.length;
        } catch (err) {
          console.error('[Simulator Backfill Error]:', err.message);
        }
        accumulatedBatch = [];
      }
    }
  }

  if (accumulatedBatch.length > 0) {
    try {
      await httpRequest('POST', '/api/v1/telemetry/ingest', {
        factoryId,
        readings: accumulatedBatch,
      });
      sentCount += accumulatedBatch.length;
    } catch (err) {
      console.error('[Simulator Backfill Error]:', err.message);
    }
  }

  console.log(`[Simulator] Backfill complete. Generated and ingested ${sentCount} wide telemetry readings.`);
};

// ─── Main Execution Loop ────────────────────────────────────────────────
const main = async () => {
  console.log('----------------------------------------------------');
  console.log(`Smart Factory IoT Telemetry Simulator`);
  console.log(`Factory ID: ${factoryId}`);
  console.log(`Interval  : ${intervalSec} seconds`);
  console.log(`Target    : ${baseUrl}`);
  console.log('----------------------------------------------------');

  try {
    // 1. Discover machines from backend service endpoint
    const response = await httpRequest('GET', `/api/v1/telemetry/machines?factoryId=${factoryId}`);
    const machines = response.machines || [];

    if (machines.length === 0) {
      console.error('[Simulator Error] No machines found for this factory.');
      process.exit(1);
    }

    console.log(`[Simulator] Discovered ${machines.length} machine(s):`);
    machines.forEach((m) => console.log(` - [${m.id}] ${m.name} (${m.type}) [State: ${m.status}]`));

    const nodes = machines.map((m) => new MachineNode(m));

    // 2. Perform backfill if --backfill-days N is passed
    if (backfillDays > 0) {
      await runBackfill(nodes, backfillDays);
    }

    // 3. Live Simulation Loop
    console.log(`\n[Simulator] Starting live simulation loop (emitting every ${intervalSec}s)...`);

    const sendTelemetry = async () => {
      const readings = nodes.map((node) => {
        const isTargetForceFault = forceFaultId && (node.id === forceFaultId || node.name.includes(forceFaultId));
        return node.step(isTargetForceFault);
      });

      try {
        const res = await httpRequest('POST', '/api/v1/telemetry/ingest', {
          factoryId,
          readings,
        });

        const timeStr = new Date().toLocaleTimeString();
        console.log(`[${timeStr}] Ingested ${readings.length} machine reading(s).`);
        readings.forEach((r) => {
          const nodeName = nodes.find((n) => n.id === r.machineId)?.name;
          console.log(`   └─ ${nodeName}: Temp=${r.temp}°C, Vib=${r.vib}mm/s, RPM=${r.rpm} [State: ${r.state}]`);
        });
      } catch (err) {
        console.error(`[Simulator Error] Failed to send telemetry: ${err.message}`);
      }
    };

    // Run first emission immediately, then set interval
    await sendTelemetry();
    setInterval(sendTelemetry, intervalSec * 1000);

  } catch (err) {
    console.error('[Simulator Initialization Error]:', err.message);
    process.exit(1);
  }
};

main();
