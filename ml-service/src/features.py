"""Sliding-window telemetry feature extraction synced with simulator physics."""

from typing import Dict, List, Sequence
import numpy as np
import pandas as pd


MACHINE_PROFILES: Dict[str, Dict[str, float]] = {
    "CNC Milling": {
        "tempBase": 65.0,
        "tempNoise": 1.2,
        "tempMax": 82.0,
        "vibBase": 1.5,
        "vibNoise": 0.3,
        "vibMax": 4.8,
        "rpmBase": 2400.0,
        "rpmNoise": 50.0,
        "rpmMin": 1800.0,
        "rpmMax": 3200.0,
    },
    "Injection Molding": {
        "tempBase": 195.0,
        "tempNoise": 2.5,
        "tempMax": 235.0,
        "vibBase": 0.8,
        "vibNoise": 0.15,
        "vibMax": 3.5,
        "rpmBase": 1200.0,
        "rpmNoise": 30.0,
        "rpmMin": 900.0,
        "rpmMax": 1600.0,
    },
    "Hydraulic Press": {
        "tempBase": 55.0,
        "tempNoise": 1.0,
        "tempMax": 78.0,
        "vibBase": 2.8,
        "vibNoise": 0.4,
        "vibMax": 6.5,
        "rpmBase": 850.0,
        "rpmNoise": 20.0,
        "rpmMin": 600.0,
        "rpmMax": 1100.0,
    },
    "DEFAULT": {
        "tempBase": 70.0,
        "tempNoise": 1.5,
        "tempMax": 85.0,
        "vibBase": 2.0,
        "vibNoise": 0.3,
        "vibMax": 5.0,
        "rpmBase": 1500.0,
        "rpmNoise": 40.0,
        "rpmMin": 800.0,
        "rpmMax": 3000.0,
    },
}

FEATURE_NAMES: List[str] = [
    "temp_mean",
    "temp_std",
    "temp_slope",
    "temp_range",
    "vib_mean",
    "vib_std",
    "vib_slope",
    "vib_crest",
    "rpm_mean",
    "rpm_std",
    "vib_rpm_ratio",
    "temp_baseline_z",
    "vib_baseline_z",
]

NORMALIZED_FEATURE_NAMES: List[str] = [
    "temp_baseline_z",
    "temp_std",
    "temp_slope",
    "temp_range",
    "vib_baseline_z",
    "vib_std",
    "vib_slope",
    "vib_crest",
    "rpm_std",
    "vib_rpm_ratio",
]


def get_profile(machine_type: str) -> Dict[str, float]:
    """Return baseline telemetry profile for a machine type, falling back to DEFAULT."""
    return MACHINE_PROFILES.get(machine_type, MACHINE_PROFILES["DEFAULT"])


def _safe_linear_slope(t_minutes: np.ndarray, values: np.ndarray) -> float:
    """Compute OLS linear slope (units/min) safely for short or constant windows."""
    if len(t_minutes) < 2 or float(t_minutes[-1] - t_minutes[0]) <= 1e-6:
        return 0.0
    t_centered = t_minutes - np.mean(t_minutes)
    denom = float(np.dot(t_centered, t_centered))
    if denom <= 1e-12:
        return 0.0
    return float(np.dot(t_centered, values - np.mean(values)) / denom)


def _clean_numeric_series(series: pd.Series) -> np.ndarray:
    """Coerce a telemetry series to float64 with forward/backward/zero fill."""
    return (
        pd.to_numeric(series, errors="coerce")
        .ffill()
        .bfill()
        .fillna(0.0)
        .to_numpy(dtype=float)
    )


def extract_features(readings: pd.DataFrame, machine_type: str) -> Dict[str, float]:
    """Extract the 13 engineered statistical, slope, and baseline-z features from a window."""
    if readings.empty:
        return {name: 0.0 for name in FEATURE_NAMES}

    df = readings.sort_values("timestamp")
    profile = get_profile(machine_type)

    temp = _clean_numeric_series(df["temperature"])
    vib = _clean_numeric_series(df["vibration"])
    rpm = _clean_numeric_series(df["rpm"])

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


def features_to_matrix(feats: Dict[str, float], feature_names: Sequence[str]) -> np.ndarray:
    """Convert a single feature dictionary into a (1, n_features) float64 array."""
    return np.array([[float(feats.get(name, 0.0)) for name in feature_names]], dtype=float)
