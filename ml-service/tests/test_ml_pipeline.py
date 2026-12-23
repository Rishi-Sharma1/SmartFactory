"""Verification tests for feature extraction, ML models, training, and FastAPI endpoints."""

from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pandas as pd
import pytest
from fastapi.testclient import TestClient

from src.config import settings
from src.features import FEATURE_NAMES, MACHINE_PROFILES, extract_features
from src.inference import HealthPredictor
from src.main import app, diagnostic_predictor, predictor as app_predictor
from src.models.anomaly_model import AnomalyDetector, classify_health_status
from src.models.rul_model import RULPredictor
from src.synthetic_data import generate_synthetic_dataset
from src.train import train_models
from src.train_failure_model import train_failure_mode_model


def _make_readings(
    machine_type: str = "CNC Milling",
    count: int = 15,
    interval_seconds: int = 10,
    temp_step: float = 0.0,
    vib_step: float = 0.0,
    temp_offset: float = 0.0,
    vib_offset: float = 0.0,
):
    profile = MACHINE_PROFILES.get(machine_type, MACHINE_PROFILES["DEFAULT"])
    base_ts = datetime(2026, 12, 1, 4, 0, 0, tzinfo=timezone.utc)
    rows = []
    for i in range(count):
        ts = base_ts + timedelta(seconds=i * interval_seconds)
        rows.append(
            {
                "timestamp": ts.isoformat(),
                "temperature": round(profile["tempBase"] + temp_offset + i * temp_step, 3),
                "vibration": round(profile["vibBase"] + vib_offset + i * vib_step, 4),
                "rpm": profile["rpmBase"],
            }
        )
    return rows


def test_feature_extraction_names_and_time_scale_slope():
    rows_10s = _make_readings("CNC Milling", count=13, interval_seconds=10, temp_step=0.1, vib_step=0.02)
    feats_10s = extract_features(pd.DataFrame(rows_10s), "CNC Milling")

    assert set(feats_10s.keys()) == set(FEATURE_NAMES)
    # 0.1 C per 10s == 0.6 C/min
    assert feats_10s["temp_slope"] == pytest.approx(0.6, abs=0.02)
    # 0.02 mm/s per 10s == 0.12 mm/s/min
    assert feats_10s["vib_slope"] == pytest.approx(0.12, abs=0.005)
    assert all(np.isfinite(v) for v in feats_10s.values())


def test_feature_extraction_handles_empty_dataframe():
    feats = extract_features(pd.DataFrame(), "CNC Milling")
    assert set(feats.keys()) == set(FEATURE_NAMES)
    assert all(v == 0.0 for v in feats.values())


def test_heuristic_rul_fallback():
    feats = {"temp_slope": 0.5, "vib_slope": 0.1}
    rul = RULPredictor.estimate_heuristic_rul(75.0, 2.5, feats, "CNC Milling")
    assert 0.05 <= rul <= 48.0


def test_train_models_and_inference_end_to_end(tmp_path: Path):
    df = generate_synthetic_dataset(days=3, seed=7)
    bundle_path = tmp_path / "model_bundle.joblib"
    metadata_path = tmp_path / "metadata.json"

    metadata = train_models(
        df=df,
        source="synthetic",
        bundle_path=bundle_path,
        metadata_path=metadata_path,
    )

    assert bundle_path.exists()
    assert metadata_path.exists()
    assert set(metadata["models"]) == {"CNC Milling", "Injection Molding", "Hydraulic Press", "DEFAULT"}

    predictor = HealthPredictor(bundle_path)
    assert predictor.is_loaded

    # Healthy CNC window -> NORMAL
    healthy_res = predictor.predict_machine(
        "m-cnc-healthy",
        "CNC Milling",
        _make_readings("CNC Milling", count=15, interval_seconds=10),
    )
    assert healthy_res["anomaly_status"] == "NORMAL"
    assert healthy_res["health_score"] >= 85.0
    assert healthy_res["predicted_failure_hours"] is None
    assert healthy_res["model_used"] == "CNC Milling"

    # Degrading CNC window -> DEGRADING or CRITICAL with RUL
    degrading_res = predictor.predict_machine(
        "m-cnc-deg",
        "CNC Milling",
        _make_readings("CNC Milling", count=15, interval_seconds=10, temp_offset=7.5, temp_step=0.45, vib_offset=1.4, vib_step=0.09),
    )
    assert degrading_res["anomaly_status"] in {"DEGRADING", "CRITICAL"}
    assert degrading_res["health_score"] < 85.0
    assert degrading_res["predicted_failure_hours"] is not None
    assert degrading_res["predicted_failure_hours"] >= 0.05
    assert degrading_res["drift_factors"]

    # Severe fault window -> CRITICAL
    critical_res = predictor.predict_machine(
        "m-cnc-crit",
        "CNC Milling",
        _make_readings("CNC Milling", count=15, interval_seconds=10, temp_offset=20.0, temp_step=0.5, vib_offset=4.0, vib_step=0.12),
    )
    assert critical_res["anomaly_status"] == "CRITICAL"
    assert critical_res["health_score"] < 50.0

    # Custom machine type -> DEFAULT generalized model
    custom_res = predictor.predict_machine(
        "m-pack-01",
        "Packaging",
        _make_readings("Packaging", count=15, interval_seconds=10),
    )
    assert custom_res["model_used"] == "DEFAULT"
    assert custom_res["anomaly_status"] == "NORMAL"


def test_fastapi_endpoints(tmp_path: Path):
    df = generate_synthetic_dataset(days=2, seed=11)
    bundle_path = tmp_path / "model_bundle.joblib"
    metadata_path = tmp_path / "metadata.json"
    train_models(df=df, source="synthetic", bundle_path=bundle_path, metadata_path=metadata_path)

    app_predictor.bundle_path = bundle_path
    app_predictor.load()

    client = TestClient(app)

    health_resp = client.get("/health")
    assert health_resp.status_code == 200
    body = health_resp.json()
    assert body["status"] == "ok"
    assert "CNC Milling" in body["models_loaded"]
    assert "DEFAULT" in body["models_loaded"]

    payload = {
        "machines": [
            {
                "machine_id": "m-cnc-01",
                "machine_type": "CNC Milling",
                "readings": _make_readings("CNC Milling", count=12, interval_seconds=10),
            },
            {
                "machine_id": "m-rob-01",
                "machine_type": "Robotic Arm",
                "readings": _make_readings("Robotic Arm", count=12, interval_seconds=10, temp_offset=14.0, temp_step=0.5, vib_offset=2.5, vib_step=0.1),
            },
        ]
    }

    unauth_resp = client.post("/api/v1/predict/batch", json=payload)
    assert unauth_resp.status_code == 401

    auth_resp = client.post(
        "/api/v1/predict/batch",
        json=payload,
        headers={"X-Service-Key": settings.SIMULATOR_API_KEY},
    )
    assert auth_resp.status_code == 200
    preds = auth_resp.json()
    assert len(preds) == 2
    assert preds[0]["machine_id"] == "m-cnc-01"
    assert preds[0]["model_used"] == "CNC Milling"
    assert preds[1]["machine_id"] == "m-rob-01"
    assert preds[1]["model_used"] == "DEFAULT"
    assert preds[1]["anomaly_status"] in {"DEGRADING", "CRITICAL"}


def test_failure_mode_model_csv_and_diagnose_endpoint(tmp_path: Path):
    # Create a balanced synthetic CSV matching factory_analysis.xlsx columns
    rows = []
    for i in range(40):
        rows.append(
            {
                "Type": "M",
                "AirTemp_K": 300.0,
                "ProcessTemp_K": 310.2,
                "RotSpeed_rpm": 1550,
                "Torque_Nm": 38.0,
                "ToolWear_min": 80 + (i % 40),
                "MachineFailure": 0,
                "Failure Mode": "No Failure",
            }
        )
    for _ in range(15):
        rows.append(
            {
                "Type": "L",
                "AirTemp_K": 303.0,
                "ProcessTemp_K": 310.6,
                "RotSpeed_rpm": 1310,
                "Torque_Nm": 46.0,
                "ToolWear_min": 110,
                "MachineFailure": 1,
                "Failure Mode": "Heat Dissipation Failure",
            }
        )
    for _ in range(15):
        rows.append(
            {
                "Type": "L",
                "AirTemp_K": 300.0,
                "ProcessTemp_K": 310.2,
                "RotSpeed_rpm": 1330,
                "Torque_Nm": 64.0,
                "ToolWear_min": 215,
                "MachineFailure": 1,
                "Failure Mode": "Overstrain Failure",
            }
        )

    csv_path = tmp_path / "tabular_sample.csv"
    pd.DataFrame(rows).to_csv(csv_path, index=False)

    bundle_path = tmp_path / "failure_mode_bundle.joblib"
    metadata_path = tmp_path / "failure_mode_metadata.json"
    meta = train_failure_mode_model(
        file_path=csv_path,
        bundle_path=bundle_path,
        metadata_path=metadata_path,
    )

    assert bundle_path.exists()
    assert metadata_path.exists()
    assert meta["metrics"]["holdout_roc_auc"] >= 0.9

    diagnostic_predictor.bundle_path = bundle_path
    diagnostic_predictor.load()
    client = TestClient(app)

    diag_payload = {
        "records": [
            {
                "machine_id": "m-ok",
                "type": "M",
                "air_temp_k": 300.0,
                "process_temp_k": 310.2,
                "rot_speed_rpm": 1550,
                "torque_nm": 38.0,
                "tool_wear_min": 90,
            },
            {
                "machine_id": "m-heat",
                "type": "L",
                "air_temp_k": 303.0,
                "process_temp_k": 310.6,
                "rot_speed_rpm": 1310,
                "torque_nm": 46.0,
                "tool_wear_min": 110,
            },
        ]
    }

    unauth = client.post("/api/v1/diagnose/batch", json=diag_payload)
    assert unauth.status_code == 401

    resp = client.post(
        "/api/v1/diagnose/batch",
        json=diag_payload,
        headers={"X-Service-Key": settings.SIMULATOR_API_KEY},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert len(body) == 2
    assert body[0]["predicted_failure_mode"] == "No Failure"
    assert body[1]["predicted_failure"] is True
    assert body[1]["predicted_failure_mode"] == "Heat Dissipation Failure"
