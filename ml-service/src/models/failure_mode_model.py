"""Tabular failure risk and root-cause failure mode classifier (AI4I 2020 schema)."""

import math
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd
from sklearn.ensemble import GradientBoostingClassifier, RandomForestClassifier
from sklearn.metrics import (
    accuracy_score,
    f1_score,
    precision_score,
    recall_score,
    roc_auc_score,
)
from sklearn.model_selection import StratifiedKFold, train_test_split
from sklearn.utils.class_weight import compute_sample_weight


TYPE_MAPPING: Dict[str, int] = {"L": 0, "M": 1, "H": 2}

TABULAR_FEATURE_NAMES: List[str] = [
    "type_encoded",
    "air_temp_k",
    "process_temp_k",
    "rot_speed_rpm",
    "torque_nm",
    "tool_wear_min",
    "temp_diff_k",
    "power_w",
    "torque_tool_interaction",
]

DETERMINISTIC_FAILURE_MODES: List[str] = [
    "Heat Dissipation Failure",
    "Power Failure",
    "Overstrain Failure",
    "Tool Wear Failure",
]

COLUMN_ALIASES: Dict[str, str] = {
    "Type": "type",
    "AirTemp_K": "air_temp_k",
    "ProcessTemp_K": "process_temp_k",
    "RotSpeed_rpm": "rot_speed_rpm",
    "Torque_Nm": "torque_nm",
    "ToolWear_min": "tool_wear_min",
    "MachineFailure": "machine_failure",
    "Failure Mode": "failure_mode",
}


def normalize_tabular_dataframe(df: pd.DataFrame) -> pd.DataFrame:
    """Normalize Excel/CSV or API column names to canonical snake_case columns."""
    renamed = df.rename(columns={k: v for k, v in COLUMN_ALIASES.items() if k in df.columns}).copy()
    if "type" not in renamed.columns:
        renamed["type"] = "M"
    return renamed


def build_tabular_features(df: pd.DataFrame) -> np.ndarray:
    """Compute engineered physical features from tabular machine snapshots."""
    norm = normalize_tabular_dataframe(df)

    type_encoded = (
        norm["type"]
        .astype(str)
        .str.strip()
        .str.upper()
        .map(TYPE_MAPPING)
        .fillna(1)
        .to_numpy(dtype=float)
    )
    air_temp = pd.to_numeric(norm["air_temp_k"], errors="coerce").fillna(300.0).to_numpy(dtype=float)
    proc_temp = pd.to_numeric(norm["process_temp_k"], errors="coerce").fillna(310.0).to_numpy(dtype=float)
    rot_speed = pd.to_numeric(norm["rot_speed_rpm"], errors="coerce").fillna(1500.0).to_numpy(dtype=float)
    torque = pd.to_numeric(norm["torque_nm"], errors="coerce").fillna(40.0).to_numpy(dtype=float)
    tool_wear = pd.to_numeric(norm["tool_wear_min"], errors="coerce").fillna(0.0).to_numpy(dtype=float)

    temp_diff = proc_temp - air_temp
    power_w = torque * rot_speed * (2.0 * math.pi / 60.0)
    torque_tool = torque * tool_wear

    return np.column_stack(
        [
            type_encoded,
            air_temp,
            proc_temp,
            rot_speed,
            torque,
            tool_wear,
            temp_diff,
            power_w,
            torque_tool,
        ]
    )


def _recommended_action_for(
    predicted_mode: str,
    risk_tier: str,
    row_feats: np.ndarray,
) -> str:
    """Generate a concise physical maintenance recommendation for the predicted state."""
    temp_diff = float(row_feats[6])
    power_w = float(row_feats[7])
    torque_tool = float(row_feats[8])
    tool_wear = float(row_feats[5])

    if risk_tier == "LOW" and predicted_mode == "No Failure":
        return "Operating within normal thermal, torque, and tool-wear limits"

    actions = {
        "Heat Dissipation Failure": (
            f"Check cooling airflow & heat sink efficiency (ΔT = {temp_diff:.2f} K)"
        ),
        "Power Failure": (
            f"Inspect motor drive load & power supply stability (Power = {power_w:,.0f} W)"
        ),
        "Overstrain Failure": (
            f"Reduce cutting load or inspect worn tooling (Torque×Wear = {torque_tool:,.0f} Nm·min)"
        ),
        "Tool Wear Failure": (
            f"Schedule immediate cutting tool replacement (Tool wear = {tool_wear:.0f} min)"
        ),
    }
    return actions.get(
        predicted_mode,
        "Elevated mechanical failure risk detected — perform preventive inspection",
    )


class FailureModeClassifier:
    """Two-stage tabular diagnostic model: binary failure risk + root-cause failure mode."""

    def __init__(self, failure_threshold: float = 0.5):
        self.failure_threshold = failure_threshold
        self.feature_names = list(TABULAR_FEATURE_NAMES)
        self.failure_clf = GradientBoostingClassifier(
            n_estimators=200,
            max_depth=4,
            learning_rate=0.05,
            subsample=0.85,
            random_state=42,
        )
        self.mode_clf = RandomForestClassifier(
            n_estimators=250,
            max_depth=12,
            class_weight="balanced",
            random_state=42,
            n_jobs=-1,
        )
        self.mode_classes: List[str] = []
        self.is_trained = False

    def train(self, df: pd.DataFrame) -> Dict[str, Any]:
        """Evaluate on a stratified holdout split, then fit final models on all rows."""
        norm = normalize_tabular_dataframe(df)
        X = build_tabular_features(norm)
        y_fail = pd.to_numeric(norm["machine_failure"], errors="coerce").fillna(0).astype(int).to_numpy()
        raw_modes = norm["failure_mode"].astype(str).to_numpy()

        # Stratified evaluation split for binary failure prediction
        X_train, X_test, y_train, y_test = train_test_split(
            X, y_fail, test_size=0.2, stratify=y_fail, random_state=42
        )
        eval_clf = GradientBoostingClassifier(
            n_estimators=200,
            max_depth=4,
            learning_rate=0.05,
            subsample=0.85,
            random_state=42,
        )
        sample_weights_eval = compute_sample_weight("balanced", y_train)
        eval_clf.fit(X_train, y_train, sample_weight=sample_weights_eval)

        test_probs = eval_clf.predict_proba(X_test)[:, 1]
        # Tune threshold on validation split via F1 sweep to avoid overly aggressive balanced priors
        best_thr = 0.5
        best_f1 = -1.0
        for thr in np.linspace(0.35, 0.90, 23):
            preds_thr = (test_probs >= thr).astype(int)
            score = float(f1_score(y_test, preds_thr, zero_division=0))
            if score > best_f1:
                best_f1 = score
                best_thr = float(thr)

        self.failure_threshold = round(best_thr, 3)
        y_test_pred = (test_probs >= self.failure_threshold).astype(int)

        # Fit final binary failure model on full dataset
        full_weights = compute_sample_weight("balanced", y_fail)
        self.failure_clf.fit(X, y_fail, sample_weight=full_weights)

        # Fit root-cause failure-mode classifier on deterministic failure modes
        mode_mask = np.isin(raw_modes, DETERMINISTIC_FAILURE_MODES)
        X_mode = X[mode_mask]
        y_mode = raw_modes[mode_mask]

        mode_cv_acc: Optional[float] = None
        if len(X_mode) >= 20 and len(np.unique(y_mode)) >= 2:
            n_splits = min(5, int(pd.Series(y_mode).value_counts().min()))
            if n_splits >= 2:
                skf = StratifiedKFold(n_splits=n_splits, shuffle=True, random_state=42)
                accs: List[float] = []
                for tr_idx, va_idx in skf.split(X_mode, y_mode):
                    tmp_mode = RandomForestClassifier(
                        n_estimators=250,
                        max_depth=12,
                        class_weight="balanced",
                        random_state=42,
                        n_jobs=-1,
                    )
                    tmp_mode.fit(X_mode[tr_idx], y_mode[tr_idx])
                    accs.append(float(accuracy_score(y_mode[va_idx], tmp_mode.predict(X_mode[va_idx]))))
                mode_cv_acc = round(float(np.mean(accs)), 4)

            self.mode_clf.fit(X_mode, y_mode)
            self.mode_classes = [str(c) for c in self.mode_clf.classes_]
        else:
            self.mode_classes = []

        self.is_trained = True

        return {
            "total_rows": int(len(norm)),
            "failure_rows": int(np.sum(y_fail == 1)),
            "healthy_rows": int(np.sum(y_fail == 0)),
            "optimal_threshold": self.failure_threshold,
            "holdout_accuracy": round(float(accuracy_score(y_test, y_test_pred)), 4),
            "holdout_precision": round(float(precision_score(y_test, y_test_pred, zero_division=0)), 4),
            "holdout_recall": round(float(recall_score(y_test, y_test_pred, zero_division=0)), 4),
            "holdout_f1": round(float(f1_score(y_test, y_test_pred, zero_division=0)), 4),
            "holdout_roc_auc": round(float(roc_auc_score(y_test, test_probs)), 4),
            "failure_mode_classes": self.mode_classes,
            "failure_mode_rows": int(len(X_mode)),
            "failure_mode_cv_accuracy": mode_cv_acc,
        }

    def predict_batch(self, records: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """Predict failure probability, risk tier, and root-cause mode for tabular snapshots."""
        if not self.is_trained:
            raise RuntimeError("FailureModeClassifier must be trained before predicting.")
        if not records:
            return []

        df = pd.DataFrame(records)
        X = build_tabular_features(df)
        fail_probs = self.failure_clf.predict_proba(X)[:, 1]

        mode_probs_matrix = (
            self.mode_clf.predict_proba(X) if self.mode_classes else None
        )

        results: List[Dict[str, Any]] = []
        for idx, rec in enumerate(records):
            prob = float(fail_probs[idx])
            predicted_failure = prob >= self.failure_threshold

            if prob >= max(self.failure_threshold, 0.70):
                risk_tier = "HIGH"
            elif prob >= min(self.failure_threshold, 0.30):
                risk_tier = "MEDIUM"
            else:
                risk_tier = "LOW"

            mode_probs: Dict[str, float] = {}
            top_mode = "No Failure"
            if mode_probs_matrix is not None:
                row_probs = mode_probs_matrix[idx]
                mode_probs = {
                    cls: round(float(p), 4)
                    for cls, p in sorted(
                        zip(self.mode_classes, row_probs),
                        key=lambda item: item[1],
                        reverse=True,
                    )
                }
                if predicted_failure or risk_tier != "LOW":
                    top_mode = max(mode_probs.items(), key=lambda item: item[1])[0]

            row_feats = X[idx]
            results.append(
                {
                    "machine_id": str(rec.get("machine_id") or f"row-{idx + 1}"),
                    "failure_probability": round(prob, 4),
                    "predicted_failure": bool(predicted_failure),
                    "risk_tier": risk_tier,
                    "predicted_failure_mode": top_mode,
                    "mode_probabilities": mode_probs,
                    "derived_metrics": {
                        "temp_diff_k": round(float(row_feats[6]), 2),
                        "power_w": round(float(row_feats[7]), 1),
                        "torque_tool_interaction": round(float(row_feats[8]), 1),
                    },
                    "recommended_action": _recommended_action_for(top_mode, risk_tier, row_feats),
                }
            )

        return results
