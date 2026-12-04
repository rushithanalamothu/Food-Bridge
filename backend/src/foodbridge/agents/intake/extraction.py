"""Conservative offline extraction. Missing is distinct from an explicitly declared empty list."""

import re
from datetime import datetime, timedelta
from math import isfinite
from zoneinfo import ZoneInfo

from foodbridge.agents.intake.policy import ALLERGENS, DIET_CONFLICTS, normalize
from foodbridge.domain.contracts import PickupWindow
from foodbridge.domain.intake import ExtractionResult, IntakePolicy, ProposedFields, ReviewIssue

UNIT_ALIASES = {
    "kg": "kg",
    "kilogram": "kg",
    "kilograms": "kg",
    "g": "g",
    "gram": "g",
    "grams": "g",
    "lb": "lb",
    "lbs": "lb",
    "pound": "lb",
    "pounds": "lb",
}
UNIT_TO_KG = {
    "kg": 1.0,
    "g": 0.001,
    "lb": 0.45359237,
}
MASS_PATTERN = re.compile(
    r"(?<![\w.])(-?\s*\d+(?:\.\d+)?)\s*(kg|kilograms?|grams?|g|lbs?|pounds?)\b",
    re.I,
)
EACH_MASS_PATTERN = re.compile(
    r"(?<![\w.-])(\d+)\s*(?:x|×|trays?|crates?|cases?|bags?|packs?|boxes|box|containers?|pans?)\s*"
    r"(?:,|of|at|x|×)?\s*(\d+(?:\.\d+)?)\s*(kg|kilograms?|grams?|g|lbs?|pounds?)"
    r"(?:\s*(?:each|per\s+\w+))?\b",
    re.I,
)


def find_source_span(description: str, quote: str) -> str | None:
    """Locate a quote in description (exact, or case/whitespace-normalized) and return raw slice."""
    cleaned = quote.strip()
    if not cleaned:
        return None
    if cleaned in description:
        return cleaned
    tokens = cleaned.split()
    if not tokens:
        return None
    pattern = r"\s+".join(re.escape(token) for token in tokens)
    match = re.search(pattern, description, re.I)
    return description[match.start() : match.end()] if match else None


def extract_explicit_mass_kg(
    text: str, policy: IntakePolicy | None = None
) -> tuple[float | None, str | None]:
    """Parse explicit mass units deterministically without inferring weight from meal counts."""
    policy = policy or IntakePolicy()
    # Explicit multiplicative pack weights ("3 trays, 5 kg each" or "3 x 5 kg").
    each_matches = [
        m
        for m in EACH_MASS_PATTERN.finditer(text)
        if (
            "each" in m.group(0).lower()
            or "per " in m.group(0).lower()
            or "x" in m.group(0).lower()
            or "×" in m.group(0)
        )
        and UNIT_ALIASES[m.group(3).lower()] in policy.accepted_quantity_units
    ]
    if len(each_matches) == 1:
        m = each_matches[0]
        count = int(m.group(1))
        unit_mass = float(m.group(2)) * UNIT_TO_KG[UNIT_ALIASES[m.group(3).lower()]]
        total = count * unit_mass
        if count > 0 and isfinite(total) and 0 < round(total, 3) <= 999999999.999:
            return round(total, 3), text[m.start() : m.end()]

    matches = list(MASS_PATTERN.finditer(text))
    if not matches:
        return None, None
    valid_amounts: list[tuple[float, re.Match[str]]] = []
    for match in matches:
        canonical_unit = UNIT_ALIASES[match.group(2).lower()]
        if canonical_unit not in policy.accepted_quantity_units:
            continue
        raw = re.sub(r"\s+", "", match.group(1))
        try:
            amount = float(raw) * UNIT_TO_KG[canonical_unit]
        except ValueError:
            return None, None
        if not isfinite(amount) or round(amount, 3) <= 0 or round(amount, 3) > 999999999.999:
            return None, None
        valid_amounts.append((amount, match))
    if not valid_amounts:
        return None, None
    if len(valid_amounts) == 1:
        amount, match = valid_amounts[0]
        return round(amount, 3), text[match.start() : match.end()]
    # Sum multiple explicit item weights when no explicit "total" summary is present.
    if re.search(r"\btotal\b", text, re.I):
        return None, None
    total = sum(amount for amount, _ in valid_amounts)
    if isfinite(total) and 0 < round(total, 3) <= 999999999.999:
        start = valid_amounts[0][1].start()
        end = valid_amounts[-1][1].end()
        return round(total, 3), text[start:end]
    return None, None


def review_issues(fields: ProposedFields, policy: IntakePolicy | None = None) -> list[ReviewIssue]:
    policy = policy or IntakePolicy()
    issues = [
        ReviewIssue(field=name, code="missing", message=f"Please confirm {name.replace('_', ' ')}.")
        for name in policy.required_fields
        if getattr(fields, name) is None or getattr(fields, name) == ""
    ]
    if fields.dietary_tags and fields.allergens:
        normalized_allergens = {normalize(a): a for a in fields.allergens}
        for tag in fields.dietary_tags:
            conflicts = DIET_CONFLICTS.get(normalize(tag), set()) & set(normalized_allergens)
            if conflicts:
                conflict_names = ", ".join(sorted(normalized_allergens[c] for c in conflicts))
                issues.append(
                    ReviewIssue(
                        field="dietary_tags",
                        code="uncertain",
                        message=(
                            f"Dietary tag '{tag}' conflicts with declared allergen "
                            f"({conflict_names}). Please verify both before confirming."
                        ),
                    )
                )
    return issues


def _clock(hour: str, minute: str | None, meridiem: str, day: datetime) -> datetime:
    h = int(hour)
    if not 1 <= h <= 12:
        raise ValueError("ambiguous hour")
    return day.replace(
        hour=h % 12 + (12 if meridiem.lower() == "pm" else 0),
        minute=int(minute or 0),
        second=0,
        microsecond=0,
    )


def extract_rules(
    description: str, timezone: str, now: datetime, policy: IntakePolicy | None = None
) -> ExtractionResult:
    policy = policy or IntakePolicy()
    text = description.lower()
    fields = ProposedFields()
    evidence: dict[str, str] = {}
    local = now.astimezone(ZoneInfo(timezone))
    if "tomorrow" in text:
        local += timedelta(days=1)
    # Never infer dates beyond an explicit today/tomorrow. Ambiguous times remain missing.
    explicit_day = bool(re.search(r"\b(today|tomorrow|tonight)\b", text)) and not (
        "tomorrow" in text and re.search(r"\b(today|tonight)\b", text)
    )
    quantity_kg, weight_evidence = extract_explicit_mass_kg(description, policy)
    if quantity_kg is not None and weight_evidence is not None:
        fields.quantity_kg = quantity_kg
        evidence["quantity_kg"] = weight_evidence
    count = re.search(
        r"(?<![\w.])(-?\s*\d+)\s+(?:individually\s+boxed\s+|boxed\s+)?(meals?|portions?|servings?|boxes|box)\b",
        text,
    )
    if (
        count
        and int(re.sub(r"\s+", "", count[1])) > 0
        and count[2] not in {"box", "boxes"}
        and (
            "meal"
            if count[2].startswith("meal")
            else "box"
            if count[2] in {"box", "boxes"}
            else "serving"
        )
        in policy.accepted_quantity_units
    ):
        fields.portions = int(re.sub(r"\s+", "", count[1]))
        evidence["portions"] = description[count.start() : count.end()]
    packaging = [
        (kind, re.search(pattern, text))
        for kind, pattern in (
            ("boxed", r"\b(boxed|boxes|box)\b"),
            ("sealed", r"\bsealed\b"),
            ("bulk", r"\bbulk\b"),
        )
    ]
    present = [(kind, match) for kind, match in packaging if match]
    if len(present) == 1:
        fields.packaging_type = present[0][0]
        evidence["packaging_type"] = description[present[0][1].start() : present[0][1].end()]
    notes = re.search(r"\b(?:handling notes|notes)\s*:\s*([^\n]+)", description, re.I)
    if notes:
        fields.handling_notes = notes[1].strip()[:1000]
        evidence["handling_notes"] = description[notes.start() : notes.end()]
    # Only use an explicit item label, rather than turning arbitrary prose into a food name.
    item = re.search(r"(?:^|[\n.;])\s*(?:food|item)\s*:\s*([^\n.;]+)", description, re.I)
    if item:
        fields.food_name = item[1].strip()[:200]
        evidence["food_name"] = item[0].strip()
    categories = [
        (
            "prepared_meals",
            r"\b(meals?|cooked rice|rice bowls?|boxed lunches|pasta|sandwiches?|wraps?|"
            r"salads?|soups?|curries|curry|burritos?|tacos?|casseroles?)\b",
        ),
        (
            "bakery",
            r"\b(bread|pastries|pastry|bagels?|muffins?|croissants?|donuts?|doughnuts?|"
            r"rolls?|buns?|loaves|loaf|cakes?)\b",
        ),
        (
            "produce",
            r"\b(fresh vegetables?|fresh produce|produce|fresh fruit|fruits?|apples?|"
            r"bananas?|oranges?|tomatoes?|lettuce|carrots?|potatoes?|onions?|berries)\b",
        ),
        ("dairy", r"\b(milk|yogurt|cheese|butter|eggs?)\b"),
        ("pantry", r"\b(canned|shelf.stable|dry goods|cereal|oats|dried beans|lentils|flour)\b"),
    ]
    found = [(category, re.search(pattern, text)) for category, pattern in categories]
    found = [(category, match) for category, match in found if match]
    if len(found) == 1:
        fields.category = found[0][0]
        evidence["category"] = description[found[0][1].start() : found[0][1].end()]
    for storage, pattern in [
        ("chilled", r"\b(refrigerated|fridge|chilled)\b"),
        ("frozen", r"\b(frozen|freezer)\b"),
        ("ambient", r"\b(ambient|room temperature|shelf.stable)\b"),
    ]:
        match = re.search(pattern, text)
        if match:
            if fields.storage is not None:
                fields.storage = None
                evidence.pop("storage", None)
                break
            fields.storage = storage
            evidence["storage"] = description[match.start() : match.end()]
    tags = [
        tag
        for tag in ("vegetarian", "vegan", "halal", "gluten-free", "dairy-free")
        if re.search(rf"\b{tag}\b", text) and not re.search(rf"\bnot\s+{tag}\b", text)
    ]
    fields.dietary_tags = tags or None
    allergen = re.search(r"\b(?:allergens?|contains)\s*:\s*([^.;\n]+)", text)
    if allergen:
        raw = allergen[1].strip()
        if raw in {"none", "none declared", "no known allergens"}:
            fields.allergens = []
        elif re.fullmatch(r"[a-z ,/-]+", raw) and not any(
            v in raw for v in ("unknown", "unsure", "maybe", "not ")
        ):
            parsed = [v.strip() for v in re.split(r",|\band\b", raw) if v.strip()]
            if parsed and {normalize(v) for v in parsed} <= ALLERGENS:
                fields.allergens = parsed
        evidence["allergens"] = description[allergen.start() : allergen.end()]
    window = re.search(
        r"\bpickup\s*:?\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(?:-|–|to)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b",
        text,
    )
    deadline = re.search(
        r"\b(?:use by|safe.use by|safe until)\s*:?\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b", text
    )
    if explicit_day:
        try:
            if window:
                start = _clock(window[1], window[2], window[3], local)
                end = _clock(window[4], window[5], window[6], local)
                if end > start:
                    fields.pickup_window = PickupWindow(start=start, end=end)
                    evidence["pickup_window"] = description[window.start() : window.end()]
            if deadline:
                fields.safe_use_by = _clock(deadline[1], deadline[2], deadline[3], local)
                evidence["safe_use_by"] = description[deadline.start() : deadline.end()]
        except ValueError:
            fields.pickup_window = None
            fields.safe_use_by = None
    return ExtractionResult(
        fields=fields, provider="rules", evidence=evidence, issues=review_issues(fields, policy)
    )
