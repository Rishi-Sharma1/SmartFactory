"""Configuration settings for the SmartFactory ML service."""

from pathlib import Path
from pydantic_settings import BaseSettings, SettingsConfigDict


BASE_DIR = Path(__file__).resolve().parent.parent


class Settings(BaseSettings):
    """Runtime configuration loaded from environment variables or .env."""

    SIMULATOR_API_KEY: str = "smart_factory_sim_secret_key_2026"
    DATABASE_URL: str = "postgresql://postgres:rishi2004sh@localhost:5432/smart_factory"
    PORT: int = 8002
    LOG_LEVEL: str = "INFO"

    MODEL_BUNDLE_PATH: Path = BASE_DIR / "saved_models" / "model_bundle.joblib"
    METADATA_PATH: Path = BASE_DIR / "saved_models" / "metadata.json"
    FAILURE_MODEL_BUNDLE_PATH: Path = BASE_DIR / "saved_models" / "failure_mode_bundle.joblib"
    FAILURE_METADATA_PATH: Path = BASE_DIR / "saved_models" / "failure_mode_metadata.json"
    DEFAULT_ANALYSIS_EXCEL_PATH: Path = BASE_DIR.parent / "data" / "factory_analysis.xlsx"

    WINDOW_SIZE: int = 12
    STEP_SIZE: int = 3
    MIN_READINGS_FOR_INFERENCE: int = 3

    model_config = SettingsConfigDict(
        env_file=str(BASE_DIR / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )


settings = Settings()
