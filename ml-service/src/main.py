"""FastAPI microservice exposing predictive maintenance health, RUL, and failure-mode diagnostics."""

from contextlib import asynccontextmanager
from typing import Dict, List, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, status
from pydantic import BaseModel, Field

from src.config import settings
from src.inference import FailureDiagnosticPredictor, HealthPredictor


predictor = HealthPredictor(settings.MODEL_BUNDLE_PATH)
diagnostic_predictor = FailureDiagnosticPredictor(settings.FAILURE_MODEL_BUNDLE_PATH)


@asynccontextmanager
async def lifespan(_: FastAPI):
    """Ensure trained model bundles are loaded on server startup."""
    if not predictor.is_loaded and settings.MODEL_BUNDLE_PATH.exists():
        predictor.load()
    if not diagnostic_predictor.is_loaded and settings.FAILURE_MODEL_BUNDLE_PATH.exists():
        diagnostic_predictor.load()
    yield


app = FastAPI(
    title="SmartFactory Predictive Maintenance ML Service",
    version="1.1.0",
    lifespan=lifespan,
)


def verify_service_key(x_service_key: Optional[str] = Header(default=None)) -> None:
    """Validate X-Service-Key header against shared SIMULATOR_API_KEY."""
    if not x_service_key or x_service_key != settings.SIMULATOR_API_KEY:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Unauthorized: Invalid or missing X-Service-Key",
        )


class ReadingPoint(BaseModel):
    timestamp: str
    temperature: float
    vibration: float
    rpm: float


class MachineTelemetryPayload(BaseModel):
    machine_id: str
    machine_type: str = "DEFAULT"
    readings: List[ReadingPoint] = Field(default_factory=list)


class BatchPredictRequest(BaseModel):
    machines: List[MachineTelemetryPayload] = Field(default_factory=list)


class PredictionResult(BaseModel):
    machine_id: str
    health_score: float
    anomaly_status: str
    predicted_failure_hours: Optional[float] = None
    drift_factors: Dict[str, str] = Field(default_factory=dict)
    top_concern: str
    model_used: str


class TabularSnapshotPayload(BaseModel):
    machine_id: str = "machine-1"
    type: str = "M"
    air_temp_k: float
    process_temp_k: float
    rot_speed_rpm: float
    torque_nm: float
    tool_wear_min: float


class BatchDiagnoseRequest(BaseModel):
    records: List[TabularSnapshotPayload] = Field(default_factory=list)


class DiagnosticResult(BaseModel):
    machine_id: str
    failure_probability: float
    predicted_failure: bool
    risk_tier: str
    predicted_failure_mode: str
    mode_probabilities: Dict[str, float] = Field(default_factory=dict)
    derived_metrics: Dict[str, float] = Field(default_factory=dict)
    recommended_action: str


@app.get("/health")
def health_check() -> Dict[str, object]:
    """Return service readiness and loaded models for both ML tiers."""
    return {
        "status": "ok" if predictor.is_loaded else "model_not_loaded",
        "models_loaded": predictor.loaded_models,
        "trained_at": predictor.trained_at,
        "failure_mode_model_loaded": diagnostic_predictor.is_loaded,
        "failure_mode_classes": diagnostic_predictor.mode_classes,
        "failure_mode_trained_at": diagnostic_predictor.trained_at,
        "version": "1.1.0",
    }


@app.post(
    "/api/v1/predict/batch",
    response_model=List[PredictionResult],
    dependencies=[Depends(verify_service_key)],
)
def predict_batch(payload: BatchPredictRequest) -> List[PredictionResult]:
    """Run Tier-1 anomaly scoring and Tier-2 RUL prediction for a batch of machines."""
    if not predictor.is_loaded:
        if settings.MODEL_BUNDLE_PATH.exists():
            predictor.load()
        else:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="ML model bundle not found. Run training pipeline first.",
            )

    results: List[PredictionResult] = []
    for machine in payload.machines:
        raw_readings = [r.model_dump() for r in machine.readings]
        pred = predictor.predict_machine(
            machine_id=machine.machine_id,
            machine_type=machine.machine_type,
            readings=raw_readings,
        )
        results.append(PredictionResult(**pred))
    return results


@app.post(
    "/api/v1/diagnose/batch",
    response_model=List[DiagnosticResult],
    dependencies=[Depends(verify_service_key)],
)
def diagnose_batch(payload: BatchDiagnoseRequest) -> List[DiagnosticResult]:
    """Run tabular failure risk & root-cause failure mode classification."""
    if not diagnostic_predictor.is_loaded:
        if settings.FAILURE_MODEL_BUNDLE_PATH.exists():
            diagnostic_predictor.load()
        else:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Failure-mode model bundle not found. Run train_failure_model first.",
            )

    raw_records = [r.model_dump() for r in payload.records]
    results = diagnostic_predictor.diagnose_batch(raw_records)
    return [DiagnosticResult(**res) for res in results]


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("src.main:app", host="0.0.0.0", port=settings.PORT, reload=False)
