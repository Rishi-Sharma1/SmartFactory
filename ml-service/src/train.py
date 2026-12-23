"""Training pipeline for SmartFactory AnomalyDetector and RULPredictor models."""

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import joblib
import numpy as np
import pandas as pd
from sqlalchemy import create_engine

from src.config import settings
from src.features import (
    FEATURE_NAMES,
    MACHINE_PROFILES,
    NORMALIZED_FEATURE_NAMES,
    extract_features,
    get_profile,
)
from src.models.anomaly_model import AnomalyDetector
from src.models.rul_model import RULPredictor
from src.synthetic_data import generate_synthetic_dataset


PRIMARY_MACHINE_TYPES = ["CNC Milling", "Injection Molding", "Hydraulic Press"]


def _label_postgres_rows(df: pd.DataFrame) -> pd.DataFrame:
    """Infer operational state labels on historical DB rows when explicit labels are absent."""
    labeled_frames: List[pd.DataFrame] = []

    for machine_id, group in df.groupby("machineId"):
        g = group.sort_values("timestamp").reset_index(drop=True).copy()
        m_type = str(g["machine_type"].iloc[0])
        profile = get_profile(m_type)

        temp_warn = profile["tempBase"] + (profile["tempMax"] - profile["tempBase"]) * 0.55
        vib_warn = profile["vibBase"] + (profile["vibMax"] - profile["vibBase"]) * 0.50

        states: List[str] = []
        for row in g.itertuples():
            if row.temperature >= profile["tempMax"] or row.vibration >= profile["vibMax"]:
                states.append("FAULT")
            elif row.temperature >= temp_warn or row.vibration >= vib_warn:
                states.append("DEGRADING")
            elif row.rpm <= 100.0:
                states.append("REPAIR")
            else:
                states.append("HEALTHY")

        g["state"] = states
        labeled_frames.append(g)

    return pd.concat(labeled_frames, ignore_index=True) if labeled_frames else df


def load_postgres_dataset(db_url: str, factory_id: Optional[str] = None) -> pd.DataFrame:
    """Load historical SensorReading joined with Machine metadata from PostgreSQL."""
    engine = create_engine(db_url)
    where_clause = f'WHERE sr."factoryId" = :factory_id' if factory_id else ""
    query = f"""
        SELECT
            sr."machineId",
            m."type" AS machine_type,
            sr."temperature",
            sr."vibration",
            sr."rpm",
            sr."timestamp"
        FROM "SensorReading" sr
        JOIN "Machine" m ON sr."machineId" = m."id"
        {where_clause}
        ORDER BY sr."machineId", sr."timestamp" ASC
    """
    params = {"factory_id": factory_id} if factory_id else {}
    df = pd.read_sql(query, engine, params=params)
    if df.empty:
        return df
    return _label_postgres_rows(df)


def _extract_windows_for_machine(
    df_machine: pd.DataFrame,
    machine_type: str,
    window_size: int,
    step_size: int,
) -> Tuple[List[Dict[str, float]], List[Tuple[Dict[str, float], float]]]:
    """Slice sliding windows into healthy feature dicts and (degrading_feats, rul_hours) pairs."""
    g = df_machine.sort_values("timestamp").reset_index(drop=True)
    if len(g) < window_size:
        return [], []

    ts_series = pd.to_datetime(g["timestamp"], utc=True)
    fault_indices = g.index[g["state"] == "FAULT"].tolist()

    healthy_windows: List[Dict[str, float]] = []
    degrading_windows: List[Tuple[Dict[str, float], float]] = []

    for start in range(0, len(g) - window_size + 1, step_size):
        end = start + window_size - 1
        window_df = g.iloc[start : end + 1]
        states_in_window = set(window_df["state"].tolist())

        if states_in_window == {"HEALTHY"}:
            healthy_windows.append(extract_features(window_df, machine_type))
            continue

        if "DEGRADING" in states_in_window and "FAULT" not in states_in_window and "REPAIR" not in states_in_window:
            # Find the next FAULT timestamp after this window ends
            next_faults = [idx for idx in fault_indices if idx > end]
            if not next_faults:
                continue
            fault_idx = next_faults[0]
            # Ensure no REPAIR cycle occurred between window end and fault
            between_states = set(g.iloc[end + 1 : fault_idx]["state"].tolist())
            if "REPAIR" in between_states:
                continue

            rul_hours = (ts_series.iloc[fault_idx] - ts_series.iloc[end]).total_seconds() / 3600.0
            if 0.01 <= rul_hours <= 48.0:
                feats = extract_features(window_df, machine_type)
                degrading_windows.append((feats, float(rul_hours)))

    return healthy_windows, degrading_windows


def _dicts_to_matrix(dicts: List[Dict[str, float]], feature_names: List[str]) -> np.ndarray:
    return np.array([[d[name] for name in feature_names] for d in dicts], dtype=float)


def train_models(
    df: pd.DataFrame,
    source: str = "synthetic",
    window_size: int = settings.WINDOW_SIZE,
    step_size: int = settings.STEP_SIZE,
    bundle_path: Path = settings.MODEL_BUNDLE_PATH,
    metadata_path: Path = settings.METADATA_PATH,
) -> Dict[str, Any]:
    """Train per-machine-type and generalized DEFAULT models and persist bundle + metadata."""
    # Ensure every primary type has sufficient coverage, supplementing from synthetic if DB is sparse
    synthetic_fallback_df: Optional[pd.DataFrame] = None

    def get_synthetic_fallback() -> pd.DataFrame:
        nonlocal synthetic_fallback_df
        if synthetic_fallback_df is None:
            synthetic_fallback_df = generate_synthetic_dataset(days=10, seed=101)
        return synthetic_fallback_df

    anomaly_models: Dict[str, AnomalyDetector] = {}
    rul_models: Dict[str, RULPredictor] = {}
    training_metrics: Dict[str, Dict[str, Any]] = {}

    all_healthy_norm: List[Dict[str, float]] = []
    all_degrading_norm: List[Tuple[Dict[str, float], float]] = []

    for m_type in PRIMARY_MACHINE_TYPES:
        sub_df = df[df["machine_type"] == m_type] if not df.empty else pd.DataFrame()
        healthy_list: List[Dict[str, float]] = []
        degrading_list: List[Tuple[Dict[str, float], float]] = []

        if not sub_df.empty:
            for _, m_df in sub_df.groupby("machineId"):
                h, d = _extract_windows_for_machine(m_df, m_type, window_size, step_size)
                healthy_list.extend(h)
                degrading_list.extend(d)

        used_fallback = False
        if len(healthy_list) < 50 or len(degrading_list) < 20:
            fb_df = get_synthetic_fallback()
            fb_sub = fb_df[fb_df["machine_type"] == m_type]
            for _, m_df in fb_sub.groupby("machineId"):
                h, d = _extract_windows_for_machine(m_df, m_type, window_size, step_size)
                healthy_list.extend(h)
                degrading_list.extend(d)
            used_fallback = True

        X_healthy = _dicts_to_matrix(healthy_list, FEATURE_NAMES)
        detector = AnomalyDetector(contamination=0.03, feature_names=FEATURE_NAMES)
        detector.train(X_healthy)
        anomaly_models[m_type] = detector

        rul = RULPredictor(feature_names=FEATURE_NAMES)
        rul_mae = None
        if len(degrading_list) >= 10:
            X_deg = _dicts_to_matrix([item[0] for item in degrading_list], FEATURE_NAMES)
            y_deg = np.array([item[1] for item in degrading_list], dtype=float)
            rul_mae = rul.train(X_deg, y_deg)
        rul_models[m_type] = rul

        all_healthy_norm.extend(healthy_list)
        all_degrading_norm.extend(degrading_list)

        training_metrics[m_type] = {
            "healthy_windows": len(healthy_list),
            "degrading_windows": len(degrading_list),
            "rul_cv_mae_hours": rul_mae,
            "supplemented_with_synthetic": used_fallback,
        }

    # Include any non-primary machine types from df (e.g., Packaging, Robotic Arm, DEFAULT) into DEFAULT model
    if not df.empty:
        other_df = df[~df["machine_type"].isin(PRIMARY_MACHINE_TYPES)]
        for _, m_df in other_df.groupby("machineId"):
            m_type = str(m_df["machine_type"].iloc[0])
            h, d = _extract_windows_for_machine(m_df, m_type, window_size, step_size)
            all_healthy_norm.extend(h)
            all_degrading_norm.extend(d)

    if len(all_healthy_norm) < 50:
        fb_df = get_synthetic_fallback()
        fb_def = fb_df[fb_df["machine_type"] == "DEFAULT"]
        for _, m_df in fb_def.groupby("machineId"):
            h, d = _extract_windows_for_machine(m_df, "DEFAULT", window_size, step_size)
            all_healthy_norm.extend(h)
            all_degrading_norm.extend(d)

    # Train generalized DEFAULT model on scale-invariant NORMALIZED_FEATURE_NAMES
    X_def_healthy = _dicts_to_matrix(all_healthy_norm, NORMALIZED_FEATURE_NAMES)
    default_detector = AnomalyDetector(contamination=0.03, feature_names=NORMALIZED_FEATURE_NAMES)
    default_detector.train(X_def_healthy)
    anomaly_models["DEFAULT"] = default_detector

    default_rul = RULPredictor(feature_names=NORMALIZED_FEATURE_NAMES)
    default_mae = None
    if len(all_degrading_norm) >= 10:
        X_def_deg = _dicts_to_matrix([item[0] for item in all_degrading_norm], NORMALIZED_FEATURE_NAMES)
        y_def_deg = np.array([item[1] for item in all_degrading_norm], dtype=float)
        default_mae = default_rul.train(X_def_deg, y_def_deg)
    rul_models["DEFAULT"] = default_rul

    training_metrics["DEFAULT"] = {
        "healthy_windows": len(all_healthy_norm),
        "degrading_windows": len(all_degrading_norm),
        "rul_cv_mae_hours": default_mae,
        "supplemented_with_synthetic": False,
    }

    trained_at = datetime.now(timezone.utc).isoformat()
    bundle = {
        "anomaly_models": anomaly_models,
        "rul_models": rul_models,
        "feature_names": FEATURE_NAMES,
        "normalized_feature_names": NORMALIZED_FEATURE_NAMES,
        "trained_at": trained_at,
        "source": source,
    }

    bundle_path.parent.mkdir(parents=True, exist_ok=True)
    joblib.dump(bundle, bundle_path)

    metadata = {
        "trained_at": trained_at,
        "source": source,
        "window_size": window_size,
        "step_size": step_size,
        "models": list(anomaly_models.keys()),
        "feature_names": FEATURE_NAMES,
        "normalized_feature_names": NORMALIZED_FEATURE_NAMES,
        "metrics": training_metrics,
    }
    metadata_path.parent.mkdir(parents=True, exist_ok=True)
    metadata_path.write_text(json.dumps(metadata, indent=2), encoding="utf-8")

    return metadata


def main() -> None:
    parser = argparse.ArgumentParser(description="Train SmartFactory Predictive Maintenance ML models.")
    parser.add_argument("--source", choices=["synthetic", "postgres"], default="synthetic")
    parser.add_argument("--days", type=int, default=14, help="Days of synthetic telemetry to generate.")
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--db-url", type=str, default=settings.DATABASE_URL)
    parser.add_argument("--factory-id", type=str, default=None)
    args = parser.parse_args()

    if args.source == "postgres":
        print(f"[Train] Loading SensorReading rows from PostgreSQL...")
        df = load_postgres_dataset(args.db_url, args.factory_id)
        print(f"[Train] Loaded {len(df)} telemetry rows across {df['machineId'].nunique() if not df.empty else 0} machine(s).")
    else:
        print(f"[Train] Generating {args.days} days of synthetic telemetry...")
        df = generate_synthetic_dataset(days=args.days, seed=args.seed)
        print(f"[Train] Generated {len(df)} synthetic telemetry rows.")

    metadata = train_models(df=df, source=args.source)
    print("[Train] Training complete. Model summary:")
    print(json.dumps(metadata["metrics"], indent=2))
    print(f"[Train] Saved bundle to {settings.MODEL_BUNDLE_PATH}")


if __name__ == "__main__":
    main()
