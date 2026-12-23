# Technical Report: IoT Telemetry & Real-Time Pipeline Feature

## 1. Feature Overview & Architecture

The **IoT Telemetry & Real-Time Pipeline** feature provides a hardware-less, software-simulated IoT telemetry infrastructure for the Smart Factory platform. It mimics an Arduino/SCADA sensor node emitting real-time telemetry metrics (Temperature, Vibration, and RPM) per machine over HTTP and Socket.IO.

The rest of the platform treats this data identically to real physical hardware, storing time-series data for future predictive maintenance Machine Learning models while rendering live sparklines, gauges, threshold alerts, and signal heartbeat indicators on the web dashboard.

```mermaid
sequenceDiagram
    autonumber
    participant Sim as IoT Telemetry Simulator Node
    participant API as Express Ingestion Endpoint
    participant DB as PostgreSQL (Prisma ORM)
    participant Alert as Alert Engine (Deduplication)
    participant Socket as Socket.IO Gateway
    participant Dashboard as React Web Frontend

    Sim->>API: GET /api/v1/telemetry/machines (X-Service-Key)
    API-->>Sim: Returns Factory Machine List & Types
    Sim->>API: POST /api/v1/telemetry/ingest (Wide JSON Readouts + State)
    API->>API: Validate Service Key & Machine-Factory Ownership
    API->>DB: Bulk Insert wide rows into SensorReading (createMany)
    opt Simulator State Transition (FAULT / REPAIR / HEALTHY)
        API->>DB: Update Machine Status & MaintenanceLog
        API->>Socket: Emit machine:fault / machine:resolved events
    end
    API->>Alert: Evaluate Telemetry Limits (Dedup Check)
    opt Threshold Exceeded & Cooldown Expired
        Alert->>DB: Create Notification (Notifications ONLY, no logFault)
        Alert->>Socket: Emit alert:fired
    end
    API->>Socket: Broadcast telemetry:reading to room factory:{factoryId}
    Socket->>Dashboard: Live UI Update (Sparklines, Badges, Signal Status)
```

---

## 2. Key Components Added

### A. Database Modeling & Time-Series Storage ([`schema.prisma`](file:///c:/Programs/SmartFactory/backend/prisma/schema.prisma))

1. **Wide `SensorReading` Model (Raw Telemetry)**:
   - Stores 1 wide record per machine per reading containing `temperature` (°C), `vibration` (mm/s), `rpm` (RPM), and `timestamp`.
   - Indexed on `(machineId, timestamp)` and `(factoryId, timestamp)` for query optimization.
2. **`SensorReadingRollup` Model (Long-Term Retention)**:
   - Stores 1-minute aggregated downsamples (`tempAvg/Min/Max`, `vibAvg/Min/Max`, `rpmAvg/Min/Max`) per machine bucket.
   - Unique index on `(machineId, bucket)`.
3. **Extended `AlertConfig` Model**:
   - Added telemetry bounds (`tempMaxThreshold`, `vibMaxThreshold`, `rpmMinThreshold`, `rpmMaxThreshold`) and `alertCooldownMinutes`.

---

### B. Backend Ingestion & Telemetry Module ([`backend/src/modules/telemetry/`](file:///c:/Programs/SmartFactory/backend/src/modules/telemetry/))

- **Service Key Authentication ([`serviceAuth.middleware.js`](file:///c:/Programs/SmartFactory/backend/src/middleware/serviceAuth.middleware.js))**:
  Validates `X-Service-Key` header (`smart_factory_sim_secret_key_2026`), allowing edge gateways and background simulators to ingest data securely without user JWT tokens.
- **Machine Discovery Route (`GET /api/v1/telemetry/machines`)**:
  Returns machine IDs, names, and machine types so the simulator auto-discovers active factory assets.
- **Batch Bulk Ingestion Route (`POST /api/v1/telemetry/ingest`)**:
  Validates incoming JSON payloads using Zod schemas, bulk inserts rows into PostgreSQL using `createMany` (with SQL fallbacks), handles simulator state machine transitions, and broadcasts events over Socket.IO.
- **User Dashboard Query Route (`GET /api/v1/telemetry/machine/:machineId`)**:
  Protected by user JWT (`authenticateToken`) and RBAC factory scoping (`resolveFactoryContext`) to return chronological readings for chart rendering.

---

### C. Threshold Alert Engine & Alert Deduplication ([`alert.engine.js`](file:///c:/Programs/SmartFactory/backend/src/modules/alerts/alert.engine.js))

- **Notifications-Only Policy**: Telemetry threshold breaches generate alert notifications for operators but **never create false-positive corrective maintenance tickets** (`logFault`).
- **Alert Deduplication**: Enforces a configurable cooldown period (default 10 minutes) per machine + metric, preventing notification spamming during prolonged threshold breaches.

---

### D. Automated 1-Minute Downsampling & Retention Cleanup ([`telemetryCleanup.service.js`](file:///c:/Programs/SmartFactory/backend/src/services/telemetryCleanup.service.js))

- Runs a background cleanup task every 6 hours (scheduled in [`server.js`](file:///c:/Programs/SmartFactory/backend/server.js)).
- Raw 10-second readings older than **7 days** are grouped into 1-minute buckets, aggregated (`min`, `max`, `avg`), inserted into `SensorReadingRollup`, and raw rows are deleted to prevent unbounded database growth.

---

### E. Standalone IoT Telemetry Simulator ([`simulator.js`](file:///c:/Programs/SmartFactory/backend/src/simulator/simulator.js))

- Runnable via `npm run simulator -- --factory <id> --interval 10`.
- **Machine-Type Baselines**: Implements realistic physics profiles (CNC Milling, Injection Molding, Hydraulic Press).
- **Finite State Machine Loop**:
  $$\text{HEALTHY} \longrightarrow \text{DEGRADING} \longrightarrow \text{FAULT} \longrightarrow \text{REPAIR} \longrightarrow \text{HEALTHY}$$
  - `HEALTHY`: Random walk near baseline metrics.
  - `DEGRADING`: Gradual upward temperature/vibration drift.
  - `FAULT`: Triggers critical maintenance log on backend.
  - `REPAIR`: Sets status to `MAINTENANCE` for 5–30 minutes before resolving back to `HEALTHY`.
- **CLI Flags**: `--factory`, `--interval`, `--force-fault <machineId>`, `--backfill-days <N>`.

---

### F. Frontend Dashboard & Live Metrics ([`Machines.tsx`](file:///c:/Programs/SmartFactory/frontend/src/pages/Machines.tsx) & [`TelemetryMetrics.tsx`](file:///c:/Programs/SmartFactory/frontend/src/components/telemetry/TelemetryMetrics.tsx))

- **Live Sensor Badges**: Displays current Temperature (°C), Vibration (mm/s), and Speed (RPM) with color-coded warning highlights.
- **Recharts SVG Sparklines**: Renders real-time trends for recent sensor ticks.
- **30-Second Signal Heartbeat**: Evaluates sensor timestamp freshness and displays a **"Stale / No Signal (30s+)"** warning badge if sensor transmissions cease.
- **Settings Panel ([`Settings.tsx`](file:///c:/Programs/SmartFactory/frontend/src/pages/Settings.tsx))**: User interface to view and modify factory threshold bounds and alert cooldown durations.

---

## 3. Summary Table for Technical Documentation

| Layer | Added Component | Description / Functionality |
| :--- | :--- | :--- |
| **Database** | `SensorReading` Model | Wide table storing raw 10s telemetry per machine (`temperature`, `vibration`, `rpm`, `timestamp`). |
| **Database** | `SensorReadingRollup` Model | 1-minute downsampled aggregation (`min`, `max`, `avg`) for long-term ML training. |
| **Backend API** | `/api/v1/telemetry/ingest` | Service API key protected batch endpoint for IoT node data ingestion. |
| **Backend API** | `/api/v1/telemetry/machines` | Service API key protected auto-discovery endpoint for edge nodes. |
| **Alert Engine**| Telemetry Dedup Logic | Notification-only alerts with configurable 10-minute cooldown window. |
| **Retention** | `cleanupOldTelemetry()` | Scheduled 6-hour job that downsamples raw rows older than 7 days into rollups. |
| **Simulator** | `simulator.js` (CLI) | Hardware-less Node script mimicking multi-sensor nodes with finite state machines. |
| **Frontend** | `TelemetryMetrics.tsx` | Live gauges, Recharts sparklines, and 30s heartbeat "Stale / No Signal" warning state. |
| **Frontend** | `Settings.tsx` Controls | Interface to dynamically configure telemetry threshold limits and alert cooldown. |
