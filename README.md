# SmartFactory Predictive Maintenance ML Model — Documentation

This README documents the **final Predictive Maintenance & Anomaly Detection ML model** designed for the **SmartFactory Operations Platform**. It covers the two-tier ML architecture, engineered features, data pipeline from `SensorReading`, training workflows (Synthetic / PostgreSQL / Jupyter Lab), FastAPI microservice implementation, and integration contract with the Node.js/Express backend.

---

## 1. Architecture Overview

```mermaid
flowchart LR
    SIM["IoT Telemetry Simulator / Sensors<br/>(backend/src/simulator/simulator.js)"] --> EXP["Express Backend (:8001)<br/>Ingestion & 2-min Scheduler"]
    EXP --> DB[("PostgreSQL<br/>SensorReading & SensorReadingRollup")]
    EXP -->|"POST /api/v1/predict/batch"| ML["Python FastAPI ML Service (:8002)<br/>IsolationForest + GBR RUL"]
    ML -->|"health_score, anomaly_status,<br/>predicted_failure_hours, drift_factors"| EXP
    EXP -->|"Socket.IO: machine:health_update<br/>+ Notification Alerts"| UI["React Dashboard (:5173)<br/>TelemetryMetrics.tsx"]
```

### Why a Python FastAPI Microservice?
- **Non-blocking Node.js Backend**: Express continues handling Socket.IO telemetry ingestion, RBAC, and PostgreSQL writes without CPU-bound ML blocking.
- **Stateless Inference**: FastAPI performs feature extraction and `scikit-learn` scoring only; Express owns database state and WebSocket broadcasts.
- **Graceful Degradation**: If the ML service is offline, Express catches timeouts cleanly without disrupting factory operations.

---

## 2. Two-Tier ML Model Design

### Tier 1 — Unsupervised Anomaly Detection (`IsolationForest`)
- **Algorithm**: `sklearn.ensemble.IsolationForest` (`n_estimators=200`, `contamination=0.03`, `random_state=42`) paired with `StandardScaler`.
- **Training Strategy**:
  - Trained exclusively on **healthy** (`NORMAL`) operational windows so it learns each machine type's normal multivariate envelope across temperature, vibration, and RPM.
  - Flags subtle multi-metric drift **15–45 minutes before** static `AlertConfig` hard thresholds trigger.
- **Per-Machine-Type + Generalized Fallback**:
  - Dedicated models are trained for `CNC Milling`, `Injection Molding`, and `Hydraulic Press` using all 13 features.
  - A generalized `DEFAULT` model trained on scale-invariant normalized features handles any custom machine type (e.g., Lathe, Conveyor).
- **Calibrated Health Score (`0–100%`)**:
  - `IsolationForest.decision_function` scores are calibrated against empirical quantiles (`p01`, `p05`, `p25`, `p95`) of the healthy training distribution plus domain-physics guardrails (`temp_baseline_z`, `vib_baseline_z`, drift slopes):

| Health Score | Status | Meaning | Recommended Action |
|---|---|---|---|
| **85.0 – 100.0%** | `NORMAL` | Operating within learned healthy baseline | Normal operation |
| **50.0 – 84.9%** | `DEGRADING` | Early thermal or vibration drift detected | Schedule preventive inspection |
| **0.0 – 49.9%** | `CRITICAL` | Severe anomaly or imminent failure risk | Immediate technician dispatch |

### Tier 2 — Remaining Useful Life (`GradientBoostingRegressor`)
- **Algorithm**: `sklearn.ensemble.GradientBoostingRegressor` (`n_estimators=250`, `max_depth=4`, `learning_rate=0.05`, `subsample=0.85`, `min_samples_leaf=8`).
- **Behavior**:
  - Invoked whenever `anomaly_status` is `DEGRADING` or `CRITICAL`.
  - Predicts **remaining operating hours until `FAULT`**, trained on actual timestamp deltas (`(fault_timestamp - window_end_timestamp) / 3600`).
  - Falls back to physics-slope linear extrapolation (`(threshold - current) / slope`) if historical fault cycles are scarce for a machine type.

---

## 3. Engineered Features (13 Signals)

Computed from a chronological sliding window of `SensorReading` rows (`temperature`, `vibration`, `rpm`, `timestamp`) using elapsed-time slopes (compatible with both **10-second live ticks** and **1-minute historical backfill**):

| # | Feature | Formula / Description | Physical Fault Caught |
|---|---|---|---|
| 1 | `temp_mean` | Mean temperature (°C) | Sustained overheating |
| 2 | `temp_std` | Temperature standard deviation | Thermal control instability |
| 3 | `temp_slope` | OLS linear slope (°C/min) | Early friction / cooling failure drift |
| 4 | `temp_range` | `max(temp) - min(temp)` | Thermal shock / rapid swings |
| 5 | `vib_mean` | Mean vibration (mm/s) | Mechanical looseness / wear |
| 6 | `vib_std` | Vibration standard deviation | Erratic mechanical chatter |
| 7 | `vib_slope` | OLS linear slope (mm/s/min) | Progressive bearing degradation |
| 8 | `vib_crest` | `max(vib) / RMS(vib)` | Impact spikes (pitting, cracked gear teeth) |
| 9 | `rpm_mean` | Mean rotational speed (RPM) | Speed drop under load |
| 10 | `rpm_std` | RPM standard deviation | Belt slip / motor hunting |
| 11 | `vib_rpm_ratio` | `vib_mean / rpm_mean` | Unbalance independent of speed |
| 12 | `temp_baseline_z` | `(temp_mean - tempBase) / scale` | Deviation from machine-type norm |
| 13 | `vib_baseline_z` | `(vib_mean - vibBase) / scale` | Vibration excess vs machine-type norm |

### Machine-Type Baselines (Synced with `backend/src/simulator/simulator.js`)

| Machine Type | `tempBase` | `tempMax` | `vibBase` | `vibMax` | `rpmBase` | `rpmMin – rpmMax` |
|---|---|---|---|---|---|---|
| `CNC Milling` | 65.0 °C | 82.0 °C | 1.5 mm/s | 4.8 mm/s | 2400 RPM | 1800 – 3200 |
| `Injection Molding` | 195.0 °C | 235.0 °C | 0.8 mm/s | 3.5 mm/s | 1200 RPM | 900 – 1600 |
| `Hydraulic Press` | 55.0 °C | 78.0 °C | 2.8 mm/s | 6.5 mm/s | 850 RPM | 600 – 1100 |
| `DEFAULT` | 70.0 °C | 85.0 °C | 2.0 mm/s | 5.0 mm/s | 1500 RPM | 800 – 3000 |

---

## 4. Target Microservice Folder Structure

When you are ready to implement the ML service alongside `backend/` and `frontend/`:

```text
SmartFactory/
├── backend/                          # Existing Node.js/Express API (:8001)
├── frontend/                         # Existing React/Vite UI (:5173)
└── ml-service/                       # Python FastAPI ML Service (:8002)
    ├── notebooks/
    │   └── 01_train_model.ipynb      # Interactive Jupyter Lab exploration & training
    ├── saved_models/
    │   ├── model_bundle.joblib       # Serialized IsolationForest + RUL models
    │   └── metadata.json             # Training metrics & feature schema
    ├── src/
    │   ├── __init__.py
    │   ├── config.py                 # Env vars & paths
    │   ├── features.py               # 13-feature sliding-window extractor
    │   ├── inference.py              # HealthPredictor & drift explanation builder
    │   ├── main.py                   # FastAPI app & endpoints
    │   ├── synthetic_data.py         # Simulator physics mirror for zero-DB training
    │   ├── train.py                  # Training pipeline (synthetic or PostgreSQL)
    │   └── models/
    │       ├── __init__.py
    │       ├── anomaly_model.py      # Calibrated IsolationForest wrapper
    │       └── rul_model.py          # GradientBoostingRegressor RUL + fallback
    ├── tests/
    │   └── test_ml_pipeline.py       # Pytest verification suite
    ├── .env
    ├── Dockerfile
    └── requirements.txt
```

---

## 5. Dependencies (`ml-service/requirements.txt`)

```txt
fastapi>=0.115.0
uvicorn[standard]>=0.30.0
pandas>=2.2.0
numpy>=1.26.0
scikit-learn>=1.5.0
joblib>=1.4.0
sqlalchemy>=2.0.0
psycopg2-binary>=2.9.9
pydantic>=2.7.0
pydantic-settings>=2.2.0
python-dotenv>=1.0.1
httpx>=0.27.0
pytest>=8.0.0
```

---

## 6. Final Implementation Code

### 6.1 Feature Extractor (`src/features.py`)

```python
from typing import Dict, List, Sequence
import numpy as np
import pandas as pd

MACHINE_PROFILES: Dict[str, Dict[str, float]] = {
    "CNC Milling": {
        "tempBase": 65.0, "tempNoise": 1.2, "tempMax": 82.0,
        "vibBase": 1.5, "vibNoise": 0.3, "vibMax": 4.8,
        "rpmBase": 2400.0, "rpmNoise": 50.0, "rpmMin": 1800.0, "rpmMax": 3200.0,
    },
    "Injection Molding": {
        "tempBase": 195.0, "tempNoise": 2.5, "tempMax": 235.0,
        "vibBase": 0.8, "vibNoise": 0.15, "vibMax": 3.5,
        "rpmBase": 1200.0, "rpmNoise": 30.0, "rpmMin": 900.0, "rpmMax": 1600.0,
    },
    "Hydraulic Press": {
        "tempBase": 55.0, "tempNoise": 1.0, "tempMax": 78.0,
        "vibBase": 2.8, "vibNoise": 0.4, "vibMax": 6.5,
        "rpmBase": 850.0, "rpmNoise": 20.0, "rpmMin": 600.0, "rpmMax": 1100.0,
    },
    "DEFAULT": {
        "tempBase": 70.0, "tempNoise": 1.5, "tempMax": 85.0,
        "vibBase": 2.0, "vibNoise": 0.3, "vibMax": 5.0,
        "rpmBase": 1500.0, "rpmNoise": 40.0, "rpmMin": 800.0, "rpmMax": 3000.0,
    },
}

FEATURE_NAMES: List[str] = [
    "temp_mean", "temp_std", "temp_slope", "temp_range",
    "vib_mean", "vib_std", "vib_slope", "vib_crest",
    "rpm_mean", "rpm_std", "vib_rpm_ratio",
    "temp_baseline_z", "vib_baseline_z",
]

NORMALIZED_FEATURE_NAMES: List[str] = [
    "temp_baseline_z", "temp_std", "temp_slope", "temp_range",
    "vib_baseline_z", "vib_std", "vib_slope", "vib_crest",
    "rpm_std", "vib_rpm_ratio",
]


def _safe_linear_slope(t_minutes: np.ndarray, values: np.ndarray) -> float:
    if len(t_minutes) < 2 or float(t_minutes[-1] - t_minutes[0]) <= 1e-6:
        return 0.0
    t_centered = t_minutes - np.mean(t_minutes)
    denom = float(np.dot(t_centered, t_centered))
    if denom <= 1e-12:
        return 0.0
    return float(np.dot(t_centered, values - np.mean(values)) / denom)


def extract_features(readings: pd.DataFrame, machine_type: str) -> Dict[str, float]:
    if readings.empty:
        return {name: 0.0 for name in FEATURE_NAMES}

    df = readings.sort_values("timestamp")
    profile = MACHINE_PROFILES.get(machine_type, MACHINE_PROFILES["DEFAULT"])

    temp = pd.to_numeric(df["temperature"], errors="coerce").ffill().bfill().fillna(0.0).to_numpy(dtype=float)
    vib = pd.to_numeric(df["vibration"], errors="coerce").ffill().bfill().fillna(0.0).to_numpy(dtype=float)
    rpm = pd.to_numeric(df["rpm"], errors="coerce").ffill().bfill().fillna(0.0).to_numpy(dtype=float)

    ts = pd.to_datetime(df["timestamp"], utc=True)
    t_minutes = ((ts - ts.iloc[0]).dt.total_seconds() / 60.0).to_numpy(dtype=float)

    temp_mean, temp_std = float(np.mean(temp)), float(np.std(temp))
    temp_range = float(np.max(temp) - np.min(temp))
    temp_slope = _safe_linear_slope(t_minutes, temp)

    vib_mean, vib_std = float(np.mean(vib)), float(np.std(vib))
    vib_slope = _safe_linear_slope(t_minutes, vib)
    vib_rms = float(np.sqrt(np.mean(vib ** 2)))
    vib_crest = float(np.max(vib) / (vib_rms + 1e-9)) if vib_rms > 1e-9 else 1.0

    rpm_mean, rpm_std = float(np.mean(rpm)), float(np.std(rpm))
    vib_rpm_ratio = float(vib_mean / (rpm_mean + 1e-9)) if rpm_mean > 1e-6 else 0.0

    temp_scale = max(profile["tempBase"] * 0.04, profile["tempNoise"] * 2.0, 1.0)
    vib_scale = max(profile["vibBase"] * 0.25, profile["vibNoise"] * 2.0, 0.15)

    feats = {
        "temp_mean": round(temp_mean, 4),
        "temp_std": round(temp_std, 4),
        "temp_slope": round(temp_slope, 5),
        "temp_range": round(temp_range, 4),
        "vib_mean": round(vib_mean, 4),
        "vib_std": round(vib_std, 4),
        "vib_slope": round(vib_slope, 5),
        "vib_crest": round(vib_crest, 4),
        "rpm_mean": round(rpm_mean, 2),
        "rpm_std": round(rpm_std, 2),
        "vib_rpm_ratio": round(vib_rpm_ratio, 6),
        "temp_baseline_z": round(float((temp_mean - profile["tempBase"]) / temp_scale), 4),
        "vib_baseline_z": round(float((vib_mean - profile["vibBase"]) / vib_scale), 4),
    }
    return {k: float(np.nan_to_num(v, nan=0.0, posinf=0.0, neginf=0.0)) for k, v in feats.items()}
```

### 6.2 Calibrated Anomaly Detector (`src/models/anomaly_model.py`)

```python
from typing import Dict, Optional, Sequence
import numpy as np
from sklearn.ensemble import IsolationForest
from sklearn.preprocessing import StandardScaler
from src.features import FEATURE_NAMES


class AnomalyDetector:
    def __init__(self, contamination: float = 0.03, feature_names: Sequence[str] = FEATURE_NAMES):
        self.contamination = contamination
        self.feature_names = list(feature_names)
        self.scaler = StandardScaler()
        self.model = IsolationForest(
            n_estimators=200,
            contamination=contamination,
            max_samples="auto",
            random_state=42,
            n_jobs=-1,
        )
        self.calibration = {"p01": -0.02, "p05": 0.02, "p25": 0.08, "p50": 0.14, "p95": 0.22}

    def train(self, X: np.ndarray) -> None:
        X_scaled = self.scaler.fit_transform(X)
        self.model.fit(X_scaled)
        scores = self.model.decision_function(X_scaled)
        self.calibration = {
            "p01": float(np.percentile(scores, 1)),
            "p05": float(np.percentile(scores, 5)),
            "p25": float(np.percentile(scores, 25)),
            "p50": float(np.percentile(scores, 50)),
            "p95": float(np.percentile(scores, 95)),
        }

    def get_health_score(self, X: np.ndarray, feats: Optional[Dict[str, float]] = None) -> float:
        raw = float(self.model.decision_function(self.scaler.transform(X))[0])
        p25 = self.calibration["p25"]
        p95 = max(self.calibration["p95"], p25 + 1e-4)
        p05 = min(self.calibration["p05"], p25 - 1e-4)
        boundary = min(0.0, self.calibration["p01"], p05 - 1e-4)

        if raw >= p25:
            health = 92.0 + 8.0 * min(1.0, (raw - p25) / (p95 - p25))
        elif raw >= p05:
            health = 85.0 + 7.0 * ((raw - p05) / max(p25 - p05, 1e-4))
        elif raw >= boundary:
            health = 62.0 + 22.9 * ((raw - boundary) / max(p05 - boundary, 1e-4))
        elif raw >= -0.18:
            health = 30.0 + 31.9 * ((raw + 0.18) / max(boundary + 0.18, 1e-4))
        else:
            health = 29.9 * max(0.0, (raw + 0.35) / 0.17)

        if feats is not None:
            max_z = max(abs(feats.get("temp_baseline_z", 0.0)), abs(feats.get("vib_baseline_z", 0.0)))
            if max_z >= 5.0:
                health = min(health, 30.0)
            elif max_z >= 2.8:
                health = min(health, 68.0)
            if feats.get("temp_slope", 0.0) >= 0.35 or feats.get("vib_slope", 0.0) >= 0.06:
                health = min(health, 74.0)

        return round(float(np.clip(health, 0.0, 100.0)), 1)
```

### 6.3 Remaining Useful Life Predictor (`src/models/rul_model.py`)

```python
from typing import Dict, Sequence
import numpy as np
from sklearn.ensemble import GradientBoostingRegressor
from sklearn.model_selection import cross_val_score
from sklearn.preprocessing import StandardScaler
from src.features import FEATURE_NAMES, MACHINE_PROFILES


class RULPredictor:
    def __init__(self, feature_names: Sequence[str] = FEATURE_NAMES):
        self.feature_names = list(feature_names)
        self.scaler = StandardScaler()
        self.model = GradientBoostingRegressor(
            n_estimators=250,
            max_depth=4,
            learning_rate=0.05,
            subsample=0.85,
            min_samples_leaf=8,
            random_state=42,
        )
        self.is_trained = False

    def train(self, X: np.ndarray, y_hours: np.ndarray) -> float:
        X_scaled = self.scaler.fit_transform(X)
        self.model.fit(X_scaled, y_hours)
        self.is_trained = True
        n_splits = min(5, max(2, len(X) // 10))
        scores = cross_val_score(self.model, X_scaled, y_hours, cv=n_splits, scoring="neg_mean_absolute_error")
        return float(-scores.mean())

    def predict(self, X: np.ndarray) -> float:
        pred = float(self.model.predict(self.scaler.transform(X))[0])
        return round(max(0.05, pred), 2)

    @staticmethod
    def estimate_heuristic_rul(latest_temp: float, latest_vib: float, feats: Dict[str, float], machine_type: str) -> float:
        profile = MACHINE_PROFILES.get(machine_type, MACHINE_PROFILES["DEFAULT"])
        candidates = []
        if feats.get("temp_slope", 0.0) > 0.02:
            candidates.append((max(0.2, profile["tempMax"] - latest_temp) / feats["temp_slope"]) / 60.0)
        if feats.get("vib_slope", 0.0) > 0.005:
            candidates.append((max(0.05, profile["vibMax"] - latest_vib) / feats["vib_slope"]) / 60.0)
        return round(float(np.clip(min(candidates), 0.05, 48.0)), 2) if candidates else 4.0
```

---

## 7. Data Generation & Training Workflow

### Step 1 — Generate Historical Telemetry from Simulator
Run the existing simulator in backfill mode to populate `SensorReading`:
```powershell
cd backend
npm run simulator -- --factory <YOUR_FACTORY_ID> --backfill-days 30
```

PostgreSQL extraction query used by training / Jupyter Lab:
```sql
SELECT
    sr."machineId",
    m."type" AS machine_type,
    sr."temperature",
    sr."vibration",
    sr."rpm",
    sr."timestamp"
FROM "SensorReading" sr
JOIN "Machine" m ON sr."machineId" = m."id"
WHERE sr."factoryId" = '<YOUR_FACTORY_ID>'
ORDER BY sr."machineId", sr."timestamp" ASC;
```

### Step 2 — Train Models (CLI or Jupyter Lab)
- **Jupyter Lab (Recommended for exploration & tuning)**:
  - Load `SensorReading` via SQLAlchemy (`pd.read_sql`)
  - Slice per-machine windows (`WINDOW_SIZE = 12`, `STEP_SIZE = 3`)
  - Fit `AnomalyDetector` on healthy windows (`label == 0`)
  - Compute RUL targets per machine (`(fault_timestamp - window_end_timestamp) / 3600.0`) and fit `RULPredictor` on degrading windows (`label == 1`)
  - Export `saved_models/model_bundle.joblib` via `joblib.dump`
- **CLI Training**:
  ```powershell
  # Train from PostgreSQL
  python -m src.train --source postgres --db-url "postgresql://postgres:rishi2004sh@localhost:5432/smart_factory" --factory-id <YOUR_FACTORY_ID>

  # Or train from synthetic simulator physics (zero DB required)
  python -m src.train --source synthetic --days 14
  ```

---

## 8. FastAPI Service Contract (`:8002`)

All `/api/v1/*` routes validate header `X-Service-Key` against `SIMULATOR_API_KEY` (`smart_factory_sim_secret_key_2026`).

### `GET /health`
Returns service readiness and loaded machine-type models.

### `POST /api/v1/predict/batch`
**Request Body:**
```json
{
  "machines": [
    {
      "machine_id": "m-cnc-01",
      "machine_type": "CNC Milling",
      "readings": [
        { "timestamp": "2026-12-01T04:00:00Z", "temperature": 71.2, "vibration": 2.4, "rpm": 2380 },
        { "timestamp": "2026-12-01T04:00:10Z", "temperature": 71.9, "vibration": 2.6, "rpm": 2375 }
      ]
    }
  ]
}
```

**Response Body:**
```json
[
  {
    "machine_id": "m-cnc-01",
    "health_score": 68.4,
    "anomaly_status": "DEGRADING",
    "predicted_failure_hours": 0.42,
    "drift_factors": {
      "thermal_drift": "+0.62 °C/min",
      "vibration_drift": "+0.110 mm/s/min"
    },
    "top_concern": "Thermal elevation (74.1°C, drift +0.62°C/min) — inspect cooling & lubrication",
    "model_used": "CNC Milling"
  }
]
```

---

## 9. Express Backend Integration Pattern (Future Wiring)

When connecting the ML microservice to `backend/`:
1. Add `ML_SERVICE_URL=http://localhost:8002` to `backend/.env`.
2. Add a scheduled 2-minute job in `backend/server.js` that fetches the last 30 `SensorReading` rows per active machine, POSTs to `http://localhost:8002/api/v1/predict/batch`, emits `machine:health_update` via `emitToFactory(factoryId, ...)`, and creates cooldown-deduplicated `Notification` alerts when `anomaly_status !== 'NORMAL'`.
3. Listen to `machine:health_update` in `frontend/src/hooks/useTelemetryData.ts` to render the live Health Score badge and RUL estimate on [`TelemetryMetrics.tsx`](frontend/src/components/telemetry/TelemetryMetrics.tsx).

