"""Validated matching settings; intake owns the hard policy."""

import math
from functools import lru_cache
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field, model_validator


class MatchingConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: str = Field(min_length=1)
    eligibility_policy_version: str = Field(min_length=1)
    weights: dict[str, float]
    urgency_weights: dict[str, dict[str, float]] = Field(default_factory=dict)
    max_search_radius_m: float = Field(gt=0, le=100_000)
    offer_ttl_s: int = Field(gt=0, le=3600)
    fairness_window_days: int = Field(gt=0, le=365)
    slack_horizon_s: int = Field(gt=0, le=86_400)
    max_candidates: int = Field(gt=0, le=100)
    max_driver_routes: int = Field(gt=0, le=20)
    note: str

    @staticmethod
    def _validate_weight_map(weights: dict[str, float], label: str) -> None:
        if set(weights) != {"distance", "capacity", "fairness", "slack"}:
            raise ValueError(f"{label} require distance, capacity, fairness and slack")
        if any(not math.isfinite(value) or value < 0 or value > 1 for value in weights.values()):
            raise ValueError(f"{label} must be in [0, 1]")
        if abs(sum(weights.values()) - 1) > 1e-9:
            raise ValueError(f"{label} must sum to 1")

    @model_validator(mode="after")
    def valid_weights(self):
        self._validate_weight_map(self.weights, "matching weights")
        if not set(self.urgency_weights) <= {"critical", "high", "normal"}:
            raise ValueError("urgency_weights keys must be critical, high, or normal")
        for level, weights in self.urgency_weights.items():
            self._validate_weight_map(weights, f"urgency_weights[{level}]")
        return self

    def weights_for(self, urgency: str) -> dict[str, float]:
        return self.urgency_weights.get(urgency, self.weights)


@lru_cache(maxsize=4)
def load_matching_config(path: str = "config/matching.json") -> MatchingConfig:
    return MatchingConfig.model_validate_json(Path(path).read_text())
