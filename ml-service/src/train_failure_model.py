"""Training CLI for the tabular Failure Risk & Failure Mode Classifier (.xlsx / .csv)."""

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict

import joblib
import pandas as pd

from src.config import settings
from src.models.failure_mode_model import FailureModeClassifier


def load_tabular_file(file_path: Path) -> pd.DataFrame:
    """Load tabular machine operating data from .xlsx or .csv."""
    suffix = file_path.suffix.lower()
    if suffix in {".xlsx", ".xls"}:
        return pd.read_excel(file_path)
    if suffix == ".csv":
        return pd.read_csv(file_path)
    raise ValueError(f"Unsupported file format '{suffix}'. Expected .xlsx, .xls, or .csv.")


def train_failure_mode_model(
    file_path: Path = settings.DEFAULT_ANALYSIS_EXCEL_PATH,
    bundle_path: Path = settings.FAILURE_MODEL_BUNDLE_PATH,
    metadata_path: Path = settings.FAILURE_METADATA_PATH,
) -> Dict[str, Any]:
    """Load Excel/CSV dataset, train FailureModeClassifier, and persist bundle + metadata."""
    df = load_tabular_file(Path(file_path))
    classifier = FailureModeClassifier()
    metrics = classifier.train(df)

    trained_at = datetime.now(timezone.utc).isoformat()
    bundle = {
        "classifier": classifier,
        "trained_at": trained_at,
        "source_file": str(file_path),
    }

    bundle_path.parent.mkdir(parents=True, exist_ok=True)
    joblib.dump(bundle, bundle_path)

    metadata = {
        "trained_at": trained_at,
        "source_file": str(file_path),
        "feature_names": classifier.feature_names,
        "metrics": metrics,
    }
    metadata_path.parent.mkdir(parents=True, exist_ok=True)
    metadata_path.write_text(json.dumps(metadata, indent=2), encoding="utf-8")
    return metadata


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Train SmartFactory tabular Failure Mode Classifier from Excel or CSV."
    )
    parser.add_argument(
        "--file-path",
        type=Path,
        default=settings.DEFAULT_ANALYSIS_EXCEL_PATH,
        help="Path to .xlsx or .csv training sheet.",
    )
    args = parser.parse_args()

    print(f"[FailureModel] Loading dataset from {args.file_path}...")
    metadata = train_failure_mode_model(file_path=args.file_path)
    print("[FailureModel] Training complete. Evaluation summary:")
    print(json.dumps(metadata["metrics"], indent=2))
    print(f"[FailureModel] Saved bundle to {settings.FAILURE_MODEL_BUNDLE_PATH}")


if __name__ == "__main__":
    main()
