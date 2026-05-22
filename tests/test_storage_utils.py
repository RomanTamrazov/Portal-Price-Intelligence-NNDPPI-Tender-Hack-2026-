from datetime import UTC, datetime

from app.storage.repositories import _ensure_utc


def test_ensure_utc_adds_timezone_to_naive_datetime() -> None:
    value = datetime(2026, 4, 30, 12, 0, 0)

    normalized = _ensure_utc(value)

    assert normalized is not None
    assert normalized.tzinfo == UTC


def test_ensure_utc_preserves_aware_datetime() -> None:
    value = datetime(2026, 4, 30, 12, 0, 0, tzinfo=UTC)

    normalized = _ensure_utc(value)

    assert normalized == value

