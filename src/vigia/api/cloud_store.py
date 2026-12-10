"""Supabase persistence through a private, authenticated Edge Function.

The browser never receives storage credentials. SQLite stays the default for local/VPS use.
"""

import base64
import datetime as dt
import io
import os
import uuid
from typing import Any

import httpx
from PIL import Image

from vigia.api.reports import PHOTO_MAX_SIDE, REPORT_TTL, Report, ReportStore, Trust


class PersistenceUnavailable(RuntimeError):
    pass


class SupabaseReportStore:
    def __init__(self, url: str, token: str, transport: httpx.BaseTransport | None = None):
        if not url.startswith("https://") or len(token) < 32:
            raise ValueError("Configura SUPABASE_GATEWAY_URL HTTPS y VIGIA_STORAGE_TOKEN (32+).")
        self._client = httpx.Client(
            base_url=url,
            headers={"X-Vigia-Storage-Token": token},
            timeout=45.0,
            transport=transport,
        )

    def _call(self, action: str, **fields: Any) -> Any:
        try:
            response = self._client.post("", json={"action": action, **fields})
            if action == "photo" and response.status_code == 404:
                return None
            if response.status_code == 409 and response.json().get("error") == "worker_offline":
                raise PersistenceUnavailable(
                    "El analizador local está apagado; inténtalo cuando vuelva a estar disponible"
                )
            if response.status_code == 429:
                raise PersistenceUnavailable("El analizador está ocupado; espera un momento")
            response.raise_for_status()
            return response.content if action == "photo" else response.json()
        except (httpx.HTTPError, ValueError) as error:
            raise PersistenceUnavailable("Almacenamiento temporalmente no disponible") from error

    def add(self, image: Image.Image, **fields: Any) -> Report:
        copy = image.convert("RGB")
        copy.thumbnail((PHOTO_MAX_SIDE, PHOTO_MAX_SIDE))
        buffer = io.BytesIO()
        # Explicit encoding drops EXIF/GPS, just like the local store.
        copy.save(buffer, format="JPEG", quality=85)
        return Report(
            **self._call(
                "add",
                fields={"scores": "{}", **fields},
                image=base64.b64encode(buffer.getvalue()).decode("ascii"),
                photo_key=f"{uuid.uuid4()}.jpg",
            )
        )

    def get(self, report_id: int) -> Report | None:
        row = self._call("get", id=report_id)
        return Report(**row) if row else None

    def _list(self, **query: Any) -> list[Report]:
        rows = []
        offset = 0
        while True:
            page = self._call("list", offset=offset, **query)
            rows.extend(Report(**row) for row in page)
            if len(page) < 500:
                return rows
            offset += len(page)

    def recent(
        self, since_id: int = 0, now: dt.datetime | None = None, reliable_only: bool = True
    ) -> list[Report]:
        cutoff = (now or dt.datetime.now(dt.UTC)) - REPORT_TTL
        reports = self._list(recent=True, since_id=since_id, cutoff=cutoff.isoformat())
        return [r for r in reports if r.reliable] if reliable_only else reports

    def all(self, trust: Trust | None = None) -> list[Report]:
        return [r for r in self._list(recent=False) if trust is None or r.trust == trust]

    def set_note(self, report_id: int, note: str) -> Report | None:
        row = self._call("note", id=report_id, note=note.strip())
        return Report(**row) if row else None

    def delete(self, report_id: int) -> bool:
        return bool(self._call("delete", id=report_id))

    def read_photo(self, report: Report) -> bytes | None:
        return self._call("photo", id=report.id)


def configured_store(reports_dir):
    backend = os.environ.get("VIGIA_REPORTS_BACKEND", "sqlite")
    if backend == "sqlite":
        return ReportStore(reports_dir / "reports.sqlite3", reports_dir / "photos")
    if backend == "supabase":
        return SupabaseReportStore(
            os.environ.get("SUPABASE_GATEWAY_URL", ""),
            os.environ.get("VIGIA_STORAGE_TOKEN", ""),
        )
    # Never silently fall back to ephemeral SQLite when cloud configuration is wrong.
    raise ValueError("VIGIA_REPORTS_BACKEND debe ser sqlite o supabase")
