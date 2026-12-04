from datetime import UTC, datetime

import httpx
import pytest

from foodbridge.agents.intake.extraction import extract_rules
from foodbridge.integrations.extraction import extract, strict_schema
from foodbridge.settings import Settings

NOW = datetime(2026, 10, 30, 20, tzinfo=UTC)
TEXT = (
    "Food: vegetable rice bowls. 20 meals, 10 kg. Refrigerated. Vegetarian. Allergens: soy. "
    "Today pickup 4 PM to 6 PM. Use by 8 PM."
)


def test_explicit_values_are_proposed_with_source_quotes():
    value = extract_rules(TEXT, "America/Los_Angeles", NOW)
    assert value.provider == "rules"
    assert value.fields.food_name == "vegetable rice bowls"
    assert value.fields.quantity_kg == 10
    assert value.fields.portions == 20
    assert value.fields.storage == "chilled"
    assert value.fields.allergens == ["soy"]
    assert value.fields.pickup_window.start.hour == 16
    assert value.fields.safe_use_by.hour == 20
    assert value.issues == []
    assert all(quote in TEXT for quote in value.evidence.values())


def test_missing_allergens_and_deadline_are_not_invented():
    value = extract_rules("20 meals from lunch", "America/Los_Angeles", NOW)
    assert value.fields.allergens is None
    assert value.fields.quantity_kg is None
    assert value.fields.safe_use_by is None
    assert {"allergens", "safe_use_by", "quantity_kg"} <= {i.field for i in value.issues}


def test_explicit_no_allergens_is_distinct_from_unknown():
    assert extract_rules("Allergens: none.", "UTC", NOW).fields.allergens == []
    assert extract_rules("Allergens: unknown.", "UTC", NOW).fields.allergens is None


@pytest.mark.parametrize(
    "text",
    [
        "Pickup 4 to 6 today. Use by 8.",
        "Pickup 4 PM to 6 PM. Use by 8 PM.",
        "Today pickup 6 PM to 4 PM. Use by 8 PM.",
        "Today pickup 4 PM to 6 PM. Tomorrow use by 8 PM.",
    ],
)
def test_ambiguous_times_require_review(text):
    value = extract_rules(text, "America/Los_Angeles", NOW)
    assert value.fields.pickup_window is None


def test_unit_conversion_is_explicit():
    assert extract_rules("2000 g", "UTC", NOW).fields.quantity_kg == 2


def test_unavailable_model_falls_back_without_leaking_credentials():
    settings = Settings(
        _env_file=None,
        ai_provider="openai",
        ai_model="test-model",
        ai_api_key="test-only-never-sent",
    )

    def handler(request):
        assert request.url.path == "/v1/responses"
        assert request.headers["authorization"] == "Bearer test-only-never-sent"
        return httpx.Response(503)

    result = extract(TEXT, "UTC", NOW, settings, httpx.MockTransport(handler))
    assert result.provider == "rules"
    assert any(issue.code == "provider_unavailable" for issue in result.issues)
    assert "test-only-never-sent" not in result.model_dump_json()


def test_model_must_cite_real_source_text():
    import json

    settings = Settings(
        _env_file=None,
        ai_provider="openai",
        ai_model="test-model",
        ai_api_key="test-only-never-sent",
    )
    proposal = {
        "fields": {"quantity_kg": 99, "allergens": []},
        "evidence": [{"field": "quantity_kg", "quote": "imaginary 99 kg"}],
    }

    def handler(request):
        body = json.loads(request.content)
        assert body["store"] is False
        assert body["text"]["format"]["strict"] is True
        return httpx.Response(
            200,
            json={
                "status": "completed",
                "output": [
                    {
                        "type": "message",
                        "content": [{"type": "output_text", "text": json.dumps(proposal)}],
                    }
                ],
            },
        )

    result = extract(TEXT, "UTC", NOW, settings, httpx.MockTransport(handler))
    assert result.provider == "openai"
    assert result.fields.quantity_kg is None
    assert result.fields.allergens is None
    assert any(issue.code == "source_mismatch" for issue in result.issues)


def test_model_schema_has_no_implicit_optional_properties():
    def visit(value):
        if isinstance(value, dict):
            assert "default" not in value
            if value.get("type") == "object" and "properties" in value:
                assert set(value["required"]) == set(value["properties"])
                assert value["additionalProperties"] is False
            for item in value.values():
                visit(item)
        elif isinstance(value, list):
            for item in value:
                visit(item)

    visit(strict_schema())


def test_empty_or_unrecognized_allergen_declaration_is_not_none():
    assert extract_rules("Allergens: ,.", "UTC", NOW).fields.allergens is None
    assert extract_rules("Allergens: may contain soy.", "UTC", NOW).fields.allergens is None


def test_packaging_and_explicit_notes_are_source_backed():
    result = extract_rules("20 boxed meals. Notes: Keep sealed for pickup.", "UTC", NOW)
    # Two packaging declarations require review rather than choosing one.
    assert result.fields.packaging_type is None
    result = extract_rules("20 boxed meals. Notes: Rear entrance.", "UTC", NOW)
    assert result.fields.packaging_type == "boxed"
    assert result.fields.portions == 20
    assert result.fields.handling_notes == "Rear entrance."
    assert all(
        quote in "20 boxed meals. Notes: Rear entrance." for quote in result.evidence.values()
    )


def test_configured_units_and_required_fields_are_enforced():
    from foodbridge.domain.intake import IntakePolicy

    policy = IntakePolicy(accepted_quantity_units=["kg"])
    policy.required_fields.append("packaging_type")
    result = extract_rules("10 lb. 20 meals.", "UTC", NOW, policy)
    assert result.fields.quantity_kg is None
    assert result.fields.portions is None
    assert any(issue.field == "packaging_type" for issue in result.issues)
    assert extract_rules("10 kg.", "UTC", NOW, policy).fields.quantity_kg == 10


@pytest.mark.parametrize(
    "text", ["-1 kg", "- 1 kg", "0 kg", "-20 meals", "- 20 meals", "9" * 1000 + " kg"]
)
def test_invalid_explicit_quantities_are_never_proposed_as_positive(text):
    result = extract_rules(text, "UTC", NOW)
    assert result.fields.quantity_kg is None
    assert result.fields.portions is None


def test_box_count_is_not_meal_count_or_weight():
    result = extract_rules("20 boxes of food", "UTC", NOW)
    assert result.fields.quantity_kg is None
    assert result.fields.portions is None
    assert result.fields.packaging_type == "boxed"


def test_multi_item_and_pack_weights_are_extracted_deterministically():
    summed = extract_rules("5 kg pasta and 3 kg salad, refrigerated.", "UTC", NOW)
    assert summed.fields.quantity_kg == 8.0
    assert summed.fields.category == "prepared_meals"
    assert summed.evidence["quantity_kg"] in "5 kg pasta and 3 kg salad, refrigerated."

    packed = extract_rules("3 trays, 5 kg each of fresh croissants. Ambient.", "UTC", NOW)
    assert packed.fields.quantity_kg == 15.0
    assert packed.fields.category == "bakery"
    assert packed.evidence["quantity_kg"] in "3 trays, 5 kg each of fresh croissants. Ambient."


def test_dietary_allergen_conflict_produces_early_review_issue():
    result = extract_rules("Food: vegan cheese pasta. 5 kg. Vegan. Allergens: milk.", "UTC", NOW)
    assert any(
        issue.field == "dietary_tags" and issue.code == "uncertain" and "vegan" in issue.message
        for issue in result.issues
    )


def test_model_extraction_normalizes_quote_case_whitespace_and_quoted_total():
    import json

    settings = Settings(
        _env_file=None,
        ai_provider="openai",
        ai_model="test-model",
        ai_api_key="test-only-never-sent",
    )
    description = "Food: Pasta trays. 5 kg pasta + 3 kg salad (8 kg total).  KEEP   CHILLED."
    proposal = {
        "fields": {
            "food_name": "Pasta trays",
            "category": "prepared_meals",
            "quantity_kg": 8.0,
            "storage": "chilled",
        },
        "evidence": [
            {"field": "food_name", "quote": "pasta trays"},
            {"field": "category", "quote": "pasta"},
            {"field": "quantity_kg", "quote": "8 kg total"},
            {"field": "storage", "quote": "keep chilled"},
        ],
    }

    def handler(_request):
        return httpx.Response(
            200,
            json={
                "status": "completed",
                "output": [
                    {
                        "type": "message",
                        "content": [{"type": "output_text", "text": json.dumps(proposal)}],
                    }
                ],
            },
        )

    result = extract(description, "UTC", NOW, settings, httpx.MockTransport(handler))
    assert result.fields.food_name == "Pasta trays"
    assert result.fields.quantity_kg == 8.0
    assert result.fields.storage == "chilled"
    assert all(quote in description for quote in result.evidence.values())
    assert not any(issue.code == "source_mismatch" for issue in result.issues)
