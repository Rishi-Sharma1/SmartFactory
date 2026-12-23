"""GradientBoostingRegressor Remaining Useful Life (RUL) predictor with physics fallback."""

from typing import Dict, Optional, Sequence
import numpy as np
from sklearn.ensemble import GradientBoostingRegressor
from sklearn.model_selection import cross_val_score
from sklearn.preprocessing import StandardScaler

from src.features import FEATURE_NAMES, get_profile


class RULPredictor:
    """Tier-2 regression model estimating remaining operating hours until FAULT."""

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

    def train(self, X: np.ndarray, y_hours: np.ndarray) -> Optional[float]:
        """Train RUL regressor and return cross-validated MAE (hours) when CV is feasible."""
        X_arr = np.atleast_2d(np.asarray(X, dtype=float))
        y_arr = np.asarray(y_hours, dtype=float)
        if len(X_arr) < 5:
            return None

        X_scaled = self.scaler.fit_transform(X_arr)
        self.model.fit(X_scaled, y_arr)
        self.is_trained = True

        if len(X_arr) < 16:
            preds = self.model.predict(X_scaled)
            return round(float(np.mean(np.abs(y_arr - preds))), 4)

        n_splits = min(5, max(2, len(X_arr) // 10))
        scores = cross_val_score(
            self.model,
            X_scaled,
            y_arr,
            cv=n_splits,
            scoring="neg_mean_absolute_error",
        )
        return round(float(-scores.mean()), 4)

    def predict(self, X: np.ndarray) -> float:
        """Predict remaining useful life in hours (minimum 0.05 hours)."""
        if not self.is_trained:
            raise RuntimeError("RULPredictor must be trained before calling predict().")
        X_arr = np.atleast_2d(np.asarray(X, dtype=float))
        pred = float(self.model.predict(self.scaler.transform(X_arr))[0])
        return round(max(0.05, pred), 2)

    @staticmethod
    def estimate_heuristic_rul(
        latest_temp: float,
        latest_vib: float,
        feats: Dict[str, float],
        machine_type: str,
    ) -> float:
        """Fallback linear extrapolation to threshold bounds when GBR is unavailable."""
        profile = get_profile(machine_type)
        candidates = []
        if feats.get("temp_slope", 0.0) > 0.02:
            candidates.append((max(0.2, profile["tempMax"] - latest_temp) / feats["temp_slope"]) / 60.0)
        if feats.get("vib_slope", 0.0) > 0.005:
            candidates.append((max(0.05, profile["vibMax"] - latest_vib) / feats["vib_slope"]) / 60.0)
        return round(float(np.clip(min(candidates), 0.05, 48.0)), 2) if candidates else 4.0
