"""Inference engine and drift explanation builder for machine health scoring."""

from pathlib import Path
from typing import Any, Dict, List, Optional

import joblib
import pandas as pd

from src.config import settings
from src.features import (
    FEATURE_NAMES,
    NORMALIZED_FEATURE_NAMES,
    extract_features,
    features_to_matrix,
    get_profile,
)
from src.models.anomaly_model import classify_health_status
from src.models.rul_model import RULPredictor


class HealthPredictor:
    """Loads serialized IsolationForest + GBR RUL bundle and scores machine windows."""

    def __init__(self, bundle_path: Path = settings.MODEL_BUNDLE_PATH):
        self.bundle_path = Path(bundle_path)
        self.bundle: Optional[Dict[str, Any]] = None
        if self.bundle_path.exists():
            self.load()

    def load(self) -> None:
        """Load trained model bundle from disk."""
        self.bundle = joblib.load(self.bundle_path)

    @property
    def is_loaded(self) -> bool:
        return self.bundle is not None

    @property
    def loaded_models(self) -> List[str]:
        if not self.bundle:
            return []
        return list(self.bundle.get("anomaly_models", {}).keys())

    @property
    def trained_at(self) -> Optional[str]:
        if not self.bundle:
            return None
        return self.bundle.get("trained_at")

    def _build_drift_explanation(
        self,
        feats: Dict[str, float],
        latest_temp: float,
        latest_vib: float,
        latest_rpm: float,
        machine_type: str,
        anomaly_status: str,
    ) -> tuple[Dict[str, str], str]:
        """Generate structured drift factors and a concise operator-facing top concern."""
        profile = get_profile(machine_type)
        drift_factors: Dict[str, str] = {}

        temp_slope = feats.get("temp_slope", 0.0)
        vib_slope = feats.get("vib_slope", 0.0)
        temp_z = feats.get("temp_baseline_z", 0.0)
        vib_z = feats.get("vib_baseline_z", 0.0)
        rpm_std = feats.get("rpm_std", 0.0)

        if abs(temp_slope) >= 0.05 or temp_z >= 1.5:
            drift_factors["thermal_drift"] = f"{temp_slope:+.2f} °C/min"
        if abs(vib_slope) >= 0.01 or vib_z >= 1.5:
            drift_factors["vibration_drift"] = f"{vib_slope:+.3f} mm/s/min"
        if rpm_std > profile["rpmNoise"] * 2.0:
            drift_factors["rpm_instability"] = f"±{rpm_std:.0f} RPM"

        if anomaly_status == "NORMAL":
            return drift_factors, "Operating within learned healthy multivariate baseline"

        if temp_z >= vib_z and (temp_z >= 1.8 or temp_slope >= 0.25):
            top_concern = (
                f"Thermal elevation ({latest_temp:.1f}°C, drift {temp_slope:+.2f}°C/min) "
                "— inspect cooling & lubrication"
            )
        elif vib_z >= 1.5 or vib_slope >= 0.04 or feats.get("vib_crest", 1.0) >= 1.6:
            top_concern = (
                f"Vibration escalation ({latest_vib:.2f} mm/s, drift {vib_slope:+.3f} mm/s/min) "
                "— inspect bearings & spindle alignment"
            )
        elif rpm_std > profile["rpmNoise"] * 2.0 or latest_rpm < profile["rpmMin"]:
            top_concern = (
                f"Rotational speed instability ({latest_rpm:.0f} RPM, ±{rpm_std:.0f} RPM) "
                "— check drive belt & motor load"
            )
        else:
            top_concern = "Multivariate sensor drift detected — schedule preventive inspection"

        return drift_factors, top_concern

    def predict_machine(
        self,
        machine_id: str,
        machine_type: str,
        readings: List[Dict[str, Any]],
    ) -> Dict[str, Any]:
        """Score a machine's recent chronological readings for anomaly health and RUL."""
        if not self.bundle:
            raise RuntimeError("ML model bundle is not loaded. Train models first.")

        if not readings:
            return {
                "machine_id": machine_id,
                "health_score": 100.0,
                "anomaly_status": "NORMAL",
                "predicted_failure_hours": None,
                "drift_factors": {},
                "top_concern": "No telemetry readings provided",
                "model_used": machine_type if machine_type in self.bundle["anomaly_models"] else "DEFAULT",
            }

        df = pd.DataFrame(readings).sort_values("timestamp").reset_index(drop=True)
        feats = extract_features(df, machine_type)

        anomaly_models = self.bundle["anomaly_models"]
        rul_models = self.bundle["rul_models"]

        model_key = machine_type if machine_type in anomaly_models else "DEFAULT"
        detector = anomaly_models[model_key]
        rul_predictor = rul_models.get(model_key) or rul_models["DEFAULT"]

        feat_cols = FEATURE_NAMES if model_key != "DEFAULT" else NORMALIZED_FEATURE_NAMES
        X = features_to_matrix(feats, feat_cols)

        health_score = detector.get_health_score(X, feats=feats)
        anomaly_status = classify_health_status(health_score)

        latest_temp = float(pd.to_numeric(df["temperature"], errors="coerce").iloc[-1])
        latest_vib = float(pd.to_numeric(df["vibration"], errors="coerce").iloc[-1])
        latest_rpm = float(pd.to_numeric(df["rpm"], errors="coerce").iloc[-1])

        predicted_failure_hours: Optional[float] = None
        if anomaly_status != "NORMAL":
            heuristic_rul = RULPredictor.estimate_heuristic_rul(
                latest_temp=latest_temp,
                latest_vib=latest_vib,
                feats=feats,
                machine_type=machine_type,
            )
            if rul_predictor is not None and rul_predictor.is_trained:
                gbr_rul = rul_predictor.predict(X)
                profile = get_profile(machine_type)
                if latest_temp >= profile["tempMax"] or latest_vib >= profile["vibMax"]:
                    predicted_failure_hours = round(min(gbr_rul, heuristic_rul, 0.25), 2)
                else:
                    predicted_failure_hours = gbr_rul
            else:
                predicted_failure_hours = heuristic_rul

        drift_factors, top_concern = self._build_drift_explanation(
            feats=feats,
            latest_temp=latest_temp,
            latest_vib=latest_vib,
            latest_rpm=latest_rpm,
            machine_type=machine_type,
            anomaly_status=anomaly_status,
        )

        return {
            "machine_id": machine_id,
            "health_score": health_score,
            "anomaly_status": anomaly_status,
            "predicted_failure_hours": predicted_failure_hours,
            "drift_factors": drift_factors,
            "top_concern": top_concern,
            "model_used": model_key,
        }


class FailureDiagnosticPredictor:
    """Loads serialized tabular FailureModeClassifier bundle for root-cause diagnostics."""

    def __init__(self, bundle_path: Path = settings.FAILURE_MODEL_BUNDLE_PATH):
        self.bundle_path = Path(bundle_path)
        self.bundle: Optional[Dict[str, Any]] = None
        if self.bundle_path.exists():
            self.load()

    def load(self) -> None:
        """Load trained failure-mode model bundle from disk."""
        self.bundle = joblib.load(self.bundle_path)

    @property
    def is_loaded(self) -> bool:
        return self.bundle is not None

    @property
    def mode_classes(self) -> List[str]:
        if not self.bundle:
            return []
        clf = self.bundle.get("classifier")
        return list(getattr(clf, "mode_classes", []))

    @property
    def trained_at(self) -> Optional[str]:
        if not self.bundle:
            return None
        return self.bundle.get("trained_at")

    def diagnose_batch(self, records: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """Run failure risk & root-cause failure mode inference on tabular snapshots."""
        if not self.bundle:
            raise RuntimeError("Failure-mode model bundle is not loaded. Run train_failure_model first.")
        classifier = self.bundle["classifier"]
        return classifier.predict_batch(records)
