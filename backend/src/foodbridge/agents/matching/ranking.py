"""Pure deterministic ranking over an already eligible cohort."""

from dataclasses import dataclass
from math import asin, cos, radians, sin, sqrt
from uuid import UUID

from foodbridge.agents.matching.config import MatchingConfig
from foodbridge.domain.intake import EligibilityCandidate, IntakeHandoff

EARTH_RADIUS_M = 6_371_000.0


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in metres for pre-filtering nearby drivers before road routing."""
    d_lat = radians(lat2 - lat1)
    d_lon = radians(lon2 - lon1)
    a = sin(d_lat / 2) ** 2 + cos(radians(lat1)) * cos(radians(lat2)) * sin(d_lon / 2) ** 2
    return 2 * EARTH_RADIUS_M * asin(min(1.0, sqrt(a)))


@dataclass(frozen=True)
class RankedCandidate:
    candidate: EligibilityCandidate
    score: float
    features: dict[str, float]


def eligible_cohort(handoff: IntakeHandoff) -> list[EligibilityCandidate]:
    approved = {
        decision.recipient_organization_id: decision.recipient_version
        for decision in handoff.result.decisions
        if decision.eligible and decision.recipient_version >= 1
    }
    return [
        candidate
        for candidate in handoff.eligible_candidates
        if approved.get(candidate.recipient.organization_id) == candidate.recipient.version
        and candidate.route is not None
        and candidate.driver is not None
    ]


def distance_only(handoff: IntakeHandoff) -> RankedCandidate | None:
    cohort = eligible_cohort(handoff)
    if not cohort:
        return None
    candidate = min(cohort, key=lambda c: (c.route.distance_m, str(c.recipient.organization_id)))
    return RankedCandidate(
        candidate=candidate,
        score=1.0,
        features={"distance_m": candidate.route.distance_m},
    )


def multi_criteria(
    handoff: IntakeHandoff,
    config: MatchingConfig,
    allocated_kg: dict[UUID, float],
    reliability: dict[UUID, float] | None = None,
) -> list[RankedCandidate]:
    cohort = eligible_cohort(handoff)
    decisions = {d.recipient_organization_id: d for d in handoff.result.decisions}
    weights = config.weights_for(handoff.result.urgency.priority)
    largest_allocation = max(
        (allocated_kg.get(c.recipient.organization_id, 0) for c in cohort), default=0
    )
    rows = []
    for candidate in cohort:
        recipient = candidate.recipient
        distance = candidate.route.distance_m
        available = recipient.available_capacity_kg_by_storage[handoff.donation.storage]
        slack = decisions[recipient.organization_id].slack_s or 0
        raw_rel = reliability.get(recipient.organization_id, 1.0) if reliability else 1.0
        rel = max(0.0, min(1.0, float(raw_rel)))
        features = {
            "distance": max(0.0, 1 - distance / config.max_search_radius_m),
            "capacity": min(1.0, available / (2 * handoff.donation.quantity_kg)),
            "fairness": (
                1 - allocated_kg.get(recipient.organization_id, 0) / largest_allocation
                if largest_allocation
                else 1.0
            ),
            "slack": max(0.0, min(1.0, slack / config.slack_horizon_s)),
            "reliability": rel,
        }
        base_score = sum(weights[name] * features[name] for name in weights)
        score = base_score * (0.7 + 0.3 * rel)
        rows.append(RankedCandidate(candidate=candidate, score=score, features=features))
    return sorted(
        rows,
        key=lambda row: (
            -row.score,
            row.candidate.route.travel_time_s,
            str(row.candidate.recipient.organization_id),
        ),
    )


def deterministic_explanation(
    selected: RankedCandidate, handoff: IntakeHandoff, algorithm: str
) -> str:
    route = selected.candidate.route
    km = route.distance_m / 1000
    drive_min = max(1, round(route.travel_time_s / 60))
    if algorithm == "distance_only":
        return f"Nearest eligible recipient by road distance ({km:.1f} km, ~{drive_min} min drive)."
    decision = next(
        (
            d
            for d in handoff.result.decisions
            if d.recipient_organization_id == selected.candidate.recipient.organization_id
        ),
        None,
    )
    slack_min = max(0, round((decision.slack_s or 0) / 60)) if decision else 0
    rel_pct = round(selected.features.get("reliability", 1.0) * 100)
    priority = handoff.result.urgency.priority
    return (
        f"Selected eligible recipient ({km:.1f} km, ~{drive_min} min drive, "
        f"{slack_min} min slack, {rel_pct}% reliability; {priority} urgency weights)."
    )
