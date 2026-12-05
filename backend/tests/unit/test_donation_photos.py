"""Photo type detection, the non-disableable minimum, and upload routing guards."""

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from foodbridge.api.main import create_app
from foodbridge.domain.intake import IntakePolicy
from foodbridge.integrations.photo_storage import PostgresPhotoStore, photo_store, sniff_photo
from foodbridge.settings import Settings

PNG = bytes.fromhex("89504e470d0a1a0a") + b"\x00" * 16
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 16
WEBP = b"RIFF\x10\x00\x00\x00WEBPVP8 " + b"\x00" * 8


@pytest.mark.parametrize(
    ("data", "expected"),
    [
        (PNG, "image/png"),
        (JPEG, "image/jpeg"),
        (WEBP, "image/webp"),
        (b"GIF89a" + b"\x00" * 16, None),
        (b"<svg xmlns='http://www.w3.org/2000/svg'/>", None),
        (b"RIFF\x10\x00\x00\x00WAVE", None),
        (b"", None),
    ],
)
def test_photo_type_comes_from_bytes(data, expected):
    assert sniff_photo(data) == expected


def test_policy_always_requires_at_least_one_photo():
    assert IntakePolicy().min_photos == 1
    with pytest.raises(ValidationError):
        IntakePolicy(min_photos=0)
    with pytest.raises(ValidationError):
        IntakePolicy(min_photos=3, max_photos=2)


def test_default_store_is_postgres():
    assert isinstance(photo_store(Settings()), PostgresPhotoStore)


def test_upload_requires_authentication():
    client = TestClient(create_app(Settings(enable_local_intake_demo=False)))
    draft = "00000000-0000-0000-0000-000000000001"
    response = client.post(f"/api/v1/donation-drafts/{draft}/photos", content=PNG)
    assert response.status_code == 401
    assert client.get(f"/api/v1/donation-photos/{draft}").status_code == 401
