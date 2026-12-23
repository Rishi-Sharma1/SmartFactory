"""Calibrated IsolationForest anomaly detector for Tier-1 machine health scoring."""

from typing import Dict, Optional, Sequence
import numpy as np
from sklearn.ensemble import IsolationForest
from sklearn.preprocessing import StandardScaler

from src.features import FEATURE_NAMES


def classify_health_status(health_score: float) -> str:
    """Map calibrated 0-100 health score to operational status tier."""
    if health_score >= 85.0:
        return "NORMAL"
    if health_score >= 50.0:
        return "DEGRADING"
    return "CRITICAL"


class AnomalyDetector:
    """Unsupervised anomaly detector trained on healthy telemetry feature windows."""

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
        self.calibration = {
            "p01": -0.02,
            "p05": 0.02,
            "p25": 0.08,
            "p50": 0.14,
            "p95": 0.22,
        }

    def train(self, X: np.ndarray) -> None:
        """Fit StandardScaler and IsolationForest on healthy windows and record quantiles."""
        X_arr = np.atleast_2d(np.asarray(X, dtype=float))
        X_scaled = self.scaler.fit_transform(X_arr)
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
        """Compute a calibrated 0.0-100.0 health score with domain-physics guardrails."""
        X_arr = np.atleast_2d(np.asarray(X, dtype=float))
        raw = float(self.model.decision_function(self.scaler.transform(X_arr))[0])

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
