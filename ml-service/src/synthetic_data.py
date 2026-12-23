"""Synthetic telemetry generator mirroring backend/src/simulator/simulator.js physics."""

from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional
import numpy as np
import pandas as pd

from src.features import MACHINE_PROFILES


def generate_machine_telemetry(
    machine_id: str,
    machine_type: str,
    days: int = 14,
    interval_seconds: int = 60,
    seed: int = 42,
) -> pd.DataFrame:
    """Generate synthetic chronological telemetry with HEALTHY/DEGRADING/FAULT/REPAIR cycles."""
    rng = np.random.default_rng(seed)
    profile = MACHINE_PROFILES.get(machine_type, MACHINE_PROFILES["DEFAULT"])

    total_steps = max(100, int((days * 24 * 3600) / interval_seconds))
    start_ts = datetime.now(timezone.utc) - timedelta(seconds=total_steps * interval_seconds)

    state = "HEALTHY"
    temp = profile["tempBase"]
    vib = profile["vibBase"]
    rpm = profile["rpmBase"]

    degrading_cycles = 0
    repair_steps_left = 0
    cycle_id = 0
    # Vary degradation rate per episode so RUL spans 0.1h to ~2.5h realistically
    temp_drift_rate = 0.45
    vib_drift_rate = 0.09
    max_degrading_steps = 14

    rows: List[Dict[str, object]] = []
    step_scale = max(0.25, interval_seconds / 60.0)

    for step in range(total_steps):
        ts = start_ts + timedelta(seconds=step * interval_seconds)

        if state == "HEALTHY":
            temp += float((rng.random() - 0.48) * profile["tempNoise"])
            vib += float((rng.random() - 0.48) * profile["vibNoise"])
            rpm += float((rng.random() - 0.5) * profile["rpmNoise"])

            temp = float(np.clip(temp, profile["tempBase"] - 5.0, profile["tempBase"] + 10.0))
            vib = float(np.clip(vib, max(0.1, profile["vibBase"] - 0.5), profile["vibBase"] + 1.5))
            rpm = float(np.clip(rpm, profile["rpmMin"], profile["rpmMax"]))

            r = float(rng.random())
            if r < 0.004:
                # Sudden fault
                state = "FAULT"
                temp = profile["tempMax"] + 8.0
                vib = profile["vibMax"] + 2.5
                cycle_id += 1
            elif r < 0.032:
                state = "DEGRADING"
                degrading_cycles = 0
                cycle_id += 1
                # Randomized degradation speed (some fast 12-min faults, some slow 90-min drifts)
                slow_factor = float(rng.uniform(0.35, 1.35))
                temp_drift_rate = (0.4 + float(rng.random()) * 0.5) * step_scale * slow_factor
                vib_drift_rate = (0.08 + float(rng.random()) * 0.1) * step_scale * slow_factor
                max_degrading_steps = int(rng.integers(12, 48))

        elif state == "DEGRADING":
            degrading_cycles += 1
            temp += temp_drift_rate + float(rng.normal(0.0, profile["tempNoise"] * 0.2))
            vib += vib_drift_rate + float(rng.normal(0.0, profile["vibNoise"] * 0.15))
            rpm += float((rng.random() - 0.55) * profile["rpmNoise"] * 1.3)
            rpm = float(np.clip(rpm, profile["rpmMin"] * 0.85, profile["rpmMax"] * 1.05))

            if float(rng.random()) < 0.03 and degrading_cycles < 4:
                state = "HEALTHY"
                temp = profile["tempBase"] + float(rng.normal(0.0, profile["tempNoise"]))
                vib = max(0.1, profile["vibBase"] + float(rng.normal(0.0, profile["vibNoise"])))
            elif temp >= profile["tempMax"] or vib >= profile["vibMax"] or degrading_cycles >= max_degrading_steps:
                state = "FAULT"

        elif state == "FAULT":
            temp = max(profile["tempMax"] + 2.0, temp + float((rng.random() - 0.5) * 2.0))
            vib = max(profile["vibMax"] + 1.0, vib + float((rng.random() - 0.5) * 0.5))
            rpm = float(np.clip(rpm - profile["rpmNoise"] * 1.5, profile["rpmMin"] * 0.7, profile["rpmMax"]))

            rows.append({
                "machineId": machine_id,
                "machine_type": machine_type,
                "temperature": round(temp, 2),
                "vibration": round(vib, 3),
                "rpm": round(rpm, 1),
                "timestamp": ts,
                "state": state,
                "cycle_id": cycle_id,
            })
            state = "REPAIR"
            repair_minutes = int(rng.integers(5, 25))
            repair_steps_left = max(3, int((repair_minutes * 60) / interval_seconds))
            continue

        elif state == "REPAIR":
            temp = max(profile["tempBase"], temp - 2.5 * step_scale)
            vib = max(profile["vibBase"], vib - 0.5 * step_scale)
            rpm = max(0.0, rpm - 150.0 * step_scale)
            repair_steps_left -= 1

            if repair_steps_left <= 0:
                state = "HEALTHY"
                temp = profile["tempBase"]
                vib = profile["vibBase"]
                rpm = profile["rpmBase"]

        rows.append({
            "machineId": machine_id,
            "machine_type": machine_type,
            "temperature": round(temp, 2),
            "vibration": round(vib, 3),
            "rpm": round(rpm, 1),
            "timestamp": ts,
            "state": state,
            "cycle_id": cycle_id,
        })

    return pd.DataFrame(rows)


def generate_synthetic_dataset(
    days: int = 14,
    seed: int = 42,
    machine_types: Optional[List[str]] = None,
) -> pd.DataFrame:
    """Generate multi-machine synthetic telemetry covering all supported machine profiles."""
    types_to_generate = machine_types or list(MACHINE_PROFILES.keys())
    frames: List[pd.DataFrame] = []

    for idx, m_type in enumerate(types_to_generate):
        # Mix 1-minute history and 10-second live-like bursts for scale invariance
        df_min = generate_machine_telemetry(
            machine_id=f"syn-{m_type.lower().replace(' ', '-')}-1m",
            machine_type=m_type,
            days=days,
            interval_seconds=60,
            seed=seed + idx * 17,
        )
        df_sec = generate_machine_telemetry(
            machine_id=f"syn-{m_type.lower().replace(' ', '-')}-10s",
            machine_type=m_type,
            days=max(2, days // 4),
            interval_seconds=10,
            seed=seed + idx * 31 + 100,
        )
        frames.extend([df_min, df_sec])

    return pd.concat(frames, ignore_index=True)
