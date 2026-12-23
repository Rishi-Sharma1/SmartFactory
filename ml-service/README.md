# SmartFactory Predictive Maintenance ML Service

FastAPI microservice providing two-tier predictive maintenance inference for the SmartFactory platform:
- **Tier 1 (`IsolationForest`)**: Calibrated `0–100%` machine health score and anomaly classification (`NORMAL`, `DEGRADING`, `CRITICAL`).
- **Tier 2 (`GradientBoostingRegressor`)**: Remaining Useful Life (RUL) estimation in operating hours until `FAULT`, with physics-slope fallback.
- **Tabular Failure Mode Classifier (`GradientBoostingClassifier` + `RandomForestClassifier`)**: Trained on `.xlsx` / `.csv` operating snapshots (`data/factory_analysis.xlsx`) to predict binary failure risk and physical root cause (`Heat Dissipation Failure`, `Power Failure`, `Overstrain Failure`, `Tool Wear Failure`).

## Quick Start

```powershell
cd ml-service
pip install -r requirements.txt

# 1. Train time-series models (synthetic physics or PostgreSQL telemetry)
python -m src.train --source synthetic --days 14
# OR from PostgreSQL:
# python -m src.train --source postgres --db-url "postgresql://postgres:rishi2004sh@localhost:5432/smart_factory"

# 2. Train tabular failure-mode model from Excel or CSV
python -m src.train_failure_model --file-path ../data/factory_analysis.xlsx

# 3. Run verification tests
pytest -v

# 4. Start FastAPI service on :8002
uvicorn src.main:app --host 0.0.0.0 --port 8002
```

## Endpoints

- `GET /health` — Service readiness and loaded machine-type & failure-mode models.
- `POST /api/v1/predict/batch` — Batch time-series anomaly & RUL inference protected by `X-Service-Key`.
- `POST /api/v1/diagnose/batch` — Batch tabular failure risk & root-cause failure mode classification protected by `X-Service-Key`.
