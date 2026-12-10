import base64
import datetime as dt
import io
import json
from dataclasses import asdict

import httpx
import pytest
from PIL import Image

from vigia.api.cloud_store import PersistenceUnavailable, SupabaseReportStore, configured_store
from vigia.api.reports import Report, ReportStore
from vigia.photo.classifier import Classification
from vigia.photo.queued import QueuedPhotoClassifier, decode_classification
from vigia.photo.worker import process_job

URL = "https://example.supabase.co/functions/v1/vigia-storage"
TOKEN = "test-token-" * 5


def report(**changes):
    fields = dict(
        id=1,
        created_at=dt.datetime.now(dt.UTC).isoformat(),
        barrio_id="santa-marta",
        cell_id="c1",
        lat=7.3,
        lon=-72.6,
        label="derrumbe",
        confidence=0.9,
        severity="grave",
        predicted_level="bajo",
        result="no_prevista",
        scenario_extra_rain_mm=0,
        scenario_month_rain_mm=None,
        source="web",
        photo="test.jpg",
    )
    return {**fields, **changes}


def store_with(handler):
    return SupabaseReportStore(URL, TOKEN, httpx.MockTransport(handler))


def test_storage_failure_never_becomes_an_empty_success():
    store = store_with(lambda r: httpx.Response(503, json={"error": "private database error"}))
    with pytest.raises(PersistenceUnavailable, match="temporalmente") as caught:
        store.recent()
    assert "private" not in str(caught.value)


def test_paginated_history_and_public_privacy():
    seen = []

    def handler(request):
        assert request.headers["X-Vigia-Storage-Token"] == TOKEN
        body = json.loads(request.content)
        seen.append(body)
        page = (
            [report(id=i + 1) for i in range(500)]
            if body["offset"] == 0
            else [report(id=501, result="dudosa")]
        )
        return httpx.Response(200, json=page)

    store = store_with(handler)
    assert len(store.recent(since_id=12)) == 500
    assert [r["offset"] for r in seen] == [0, 500]
    assert all(r["since_id"] == 12 and r["recent"] for r in seen)
    public = Report(**report()).public()
    assert not ({"lat", "lon", "photo", "scores", "note", "note_updated_at"} & public.keys())


def test_photo_upload_reencodes_without_exif():
    def handler(request):
        body = json.loads(request.content)
        assert body["action"] == "add"
        saved = Image.open(io.BytesIO(base64.b64decode(body["image"])))
        assert saved.format == "JPEG" and max(saved.size) <= 1280
        assert not saved.getexif()
        assert body["photo_key"].endswith(".jpg")
        return httpx.Response(200, json=report(photo=body["photo_key"]))

    original = Image.new("RGB", (2000, 1800))
    original.getexif()[270] = "private metadata"
    fields = report()
    for key in ("id", "created_at", "photo"):
        fields.pop(key)
    assert store_with(handler).add(original, **fields).id == 1


def test_local_default_and_invalid_backend(tmp_path, monkeypatch):
    monkeypatch.delenv("VIGIA_REPORTS_BACKEND", raising=False)
    assert isinstance(configured_store(tmp_path), ReportStore)
    monkeypatch.setenv("VIGIA_REPORTS_BACKEND", "supabase")
    monkeypatch.delenv("SUPABASE_GATEWAY_URL", raising=False)
    with pytest.raises(ValueError):
        configured_store(tmp_path)
    monkeypatch.setenv("VIGIA_REPORTS_BACKEND", "typo")
    with pytest.raises(ValueError):
        configured_store(tmp_path)


def classification():
    return Classification(
        "derrumbe",
        0.85,
        "grave",
        {"derrumbe": 0.85, "inundacion": 0.05, "incendio": 0.05, "ninguno": 0.05},
    )


def test_queue_returns_original_model_result_and_cleans_job():
    actions = []

    def handler(request):
        body = json.loads(request.content)
        actions.append(body["action"])
        if body["action"] == "job_result":
            return httpx.Response(200, json=asdict(classification()))
        return httpx.Response(200, json={"ok": True})

    result = QueuedPhotoClassifier(store_with(handler)).classify_image(Image.new("RGB", (224, 224)))
    assert result == classification()
    assert actions == ["job_create", "job_result", "job_cancel"]


def test_offline_worker_is_actionable_and_never_claims_success():
    def handler(request):
        action = json.loads(request.content)["action"]
        return (
            httpx.Response(409, json={"error": "worker_offline"})
            if action == "job_create"
            else httpx.Response(200, json={"ok": True})
        )

    with pytest.raises(PersistenceUnavailable, match="apagado"):
        QueuedPhotoClassifier(store_with(handler)).classify_image(Image.new("RGB", (10, 10)))


def test_timeout_cancels_job():
    actions = []

    def handler(request):
        actions.append(json.loads(request.content)["action"])
        return httpx.Response(200, json={"ok": True})

    with pytest.raises(PersistenceUnavailable, match="tardó"):
        QueuedPhotoClassifier(store_with(handler), timeout_s=0).classify_image(
            Image.new("RGB", (10, 10))
        )
    assert actions == ["job_create", "job_cancel"]


@pytest.mark.parametrize(
    "changes",
    [
        {"confidence": float("nan")},
        {"label": "otro"},
        {"severity": "peligro"},
        {"scores": {"foo": 1.0}},
    ],
)
def test_rejects_invalid_worker_output(changes):
    with pytest.raises(ValueError):
        decode_classification({**asdict(classification()), **changes})


def test_worker_preserves_lease_and_does_not_accept_cancelled_completion():
    class Model:
        def classify_image(self, image):
            return classification()

    def handler(request):
        body = json.loads(request.content)
        assert body["job_id"] == "job1" and body["lease_id"] == "lease1"
        assert body["result"] == asdict(classification())
        return httpx.Response(200, json=False)

    buffer = io.BytesIO()
    Image.new("RGB", (10, 10)).save(buffer, format="PNG")
    assert not process_job(
        store_with(handler),
        Model(),
        {"id": "job1", "lease_id": "lease1", "image": base64.b64encode(buffer.getvalue()).decode()},
    )
