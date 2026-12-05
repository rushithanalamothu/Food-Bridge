"""Donation photo byte storage behind a small port.

Metadata (owner, draft/donation link, type, size, hash) always lives in ``donation_photos`` so
authorization and the minimum-photo rule stay transactional. Only the bytes go through a
``PhotoStore``. The PostgreSQL store writes them in the caller's transaction.

An object-store backend (S3/MinIO) can implement the same three methods and ignore ``session``.
It is not transactional with the database, so it should upload before the metadata commit and
treat a delete as best effort (or sweep keys with no ``donation_photos`` row), never the reverse.
"""

from typing import Protocol

from sqlalchemy import delete
from sqlalchemy.orm import Session

from foodbridge.db.models import PhotoBlob
from foodbridge.settings import Settings


class PhotoStore(Protocol):
    def save(self, session: Session, key: str, data: bytes, content_type: str) -> None: ...

    def load(self, session: Session, key: str) -> bytes | None: ...

    def delete(self, session: Session, key: str) -> None: ...


class PostgresPhotoStore:
    """Stores bytes in ``photo_blobs`` inside the caller's transaction."""

    def save(self, session: Session, key: str, data: bytes, content_type: str) -> None:
        session.add(PhotoBlob(key=key, data=data))

    def load(self, session: Session, key: str) -> bytes | None:
        row = session.get(PhotoBlob, key)
        return bytes(row.data) if row else None

    def delete(self, session: Session, key: str) -> None:
        session.execute(delete(PhotoBlob).where(PhotoBlob.key == key))


def photo_store(settings: Settings) -> PhotoStore:
    if settings.photo_storage == "postgres":
        return PostgresPhotoStore()
    raise ValueError(f"unsupported photo storage: {settings.photo_storage}")


JPEG = b"\xff\xd8\xff"
PNG = b"\x89PNG\r\n\x1a\n"


def sniff_photo(data: bytes) -> str | None:
    """Detect the image type from its bytes; the client's Content-Type is not trusted."""
    if data.startswith(JPEG):
        return "image/jpeg"
    if data.startswith(PNG):
        return "image/png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None
