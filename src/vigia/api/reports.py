"""Citizen reports: storage, comparison with the predicted risk and the map adjustment rule.

A report is reliable when the photo shows an event with enough confidence; otherwise it is
suspicious (no event in the photo, or a doubtful one). Only reliable reports are public and
change the map; suspicious ones are kept for the administrator to review. The administrator
can delete any report and attach a private note to it.
"""

import datetime as dt
import io
import json
import sqlite3
import threading
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Literal

from PIL import Image

from vigia.models.risk import LEVELS, Level

ReportResult = Literal["confirmado", "no_prevista", "reportado", "sin_evento", "dudosa"]
Trust = Literal["confiable", "sospechoso"]

RELIABLE_RESULTS: frozenset[str] = frozenset({"confirmado", "no_prevista", "reportado"})
# The map shows landslide risk. Fires are shown as reports, but do not change that risk.
LANDSLIDE_RELATED_LABELS: frozenset[str] = frozenset({"derrumbe", "inundacion"})
SUSPICION_REASON = {
    "sin_evento": "La foto no muestra un derrumbe, una inundación ni un incendio",
    "dudosa": "El clasificador no está seguro de lo que muestra la foto",
}

MIN_CONFIDENCE = 0.6
REPORT_TTL = dt.timedelta(hours=72)
NEIGHBOUR_RADIUS_M = 200.0
PHOTO_MAX_SIDE = 1280

SCHEMA = """
CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    barrio_id TEXT NOT NULL,
    cell_id TEXT NOT NULL,
    lat REAL,
    lon REAL,
    label TEXT NOT NULL,
    confidence REAL NOT NULL,
    severity TEXT,
    predicted_level TEXT NOT NULL,
    result TEXT NOT NULL,
    scenario_extra_rain_mm REAL NOT NULL,
    scenario_month_rain_mm REAL,
    source TEXT NOT NULL,
    photo TEXT NOT NULL,
    scores TEXT NOT NULL DEFAULT '{}',
    note TEXT NOT NULL DEFAULT '',
    note_updated_at TEXT
)
"""
MIGRATIONS = {
    "scores": "ALTER TABLE reports ADD COLUMN scores TEXT NOT NULL DEFAULT '{}'",
    "note": "ALTER TABLE reports ADD COLUMN note TEXT NOT NULL DEFAULT ''",
    "note_updated_at": "ALTER TABLE reports ADD COLUMN note_updated_at TEXT",
}
MAX_NOTE_LENGTH = 1000


@dataclass(frozen=True)
class Report:
    id: int
    created_at: str
    barrio_id: str
    cell_id: str
    lat: float | None
    lon: float | None
    label: str
    confidence: float
    severity: str | None
    predicted_level: str
    result: str
    scenario_extra_rain_mm: float
    scenario_month_rain_mm: float | None
    source: str
    photo: str
    scores: str = "{}"
    note: str = ""
    note_updated_at: str | None = None

    @property
    def reliable(self) -> bool:
        return self.result in RELIABLE_RESULTS

    @property
    def trust(self) -> Trust:
        return "confiable" if self.reliable else "sospechoso"

    @property
    def marks_map(self) -> bool:
        """Reliable landslide or flood reports change the landslide risk around them."""
        return self.reliable and self.label in LANDSLIDE_RELATED_LABELS

    def public(self) -> dict[str, Any]:
        data = asdict(self)
        for private in ("photo", "scores", "lat", "lon", "note", "note_updated_at"):
            data.pop(private)
        data["photo_url"] = f"/api/reports/{self.id}/photo"
        return data

    def admin(self) -> dict[str, Any]:
        data = asdict(self)
        data.pop("photo")
        data["scores"] = json.loads(self.scores or "{}")
        data["trust"] = self.trust
        data["suspicion_reason"] = SUSPICION_REASON.get(self.result)
        data["photo_url"] = f"/api/admin/reports/{self.id}/photo"
        return data


def compare(label: str, confidence: float, predicted: Level, is_event: bool) -> ReportResult:
    if not is_event:
        return "sin_evento"
    if confidence < MIN_CONFIDENCE:
        return "dudosa"
    if label not in LANDSLIDE_RELATED_LABELS:
        return "reportado"  # the landslide model says nothing about fires
    return "confirmado" if predicted in ("medio", "alto") else "no_prevista"


def raise_level(level: Level) -> Level:
    return LEVELS[min(LEVELS.index(level) + 1, len(LEVELS) - 1)]


def save_photo(image: Image.Image, directory: Path, name: str) -> Path:
    """Re-encode as JPEG without metadata (drops any GPS position the phone stored)."""
    directory.mkdir(parents=True, exist_ok=True)
    copy = image.copy()
    copy.thumbnail((PHOTO_MAX_SIDE, PHOTO_MAX_SIDE))
    buffer = io.BytesIO()
    copy.save(buffer, format="JPEG", quality=85)
    path = directory / f"{name}.jpg"
    path.write_bytes(buffer.getvalue())
    return path


class ReportStore:
    def __init__(self, db_path: Path, photo_dir: Path) -> None:
        db_path.parent.mkdir(parents=True, exist_ok=True)
        self._connection = sqlite3.connect(db_path, check_same_thread=False)
        self._connection.row_factory = sqlite3.Row
        self._connection.execute(SCHEMA)
        columns = {row[1] for row in self._connection.execute("PRAGMA table_info(reports)")}
        for column, statement in MIGRATIONS.items():
            if column not in columns:
                self._connection.execute(statement)
        self._connection.commit()
        self._lock = threading.Lock()
        self.photo_dir = photo_dir

    def add(self, image: Image.Image, **fields: Any) -> Report:
        created_at = dt.datetime.now(dt.UTC).isoformat(timespec="seconds")
        with self._lock:
            cursor = self._connection.execute(
                """INSERT INTO reports (created_at, barrio_id, cell_id, lat, lon, label, confidence,
                   severity, predicted_level, result, scenario_extra_rain_mm,
                   scenario_month_rain_mm, source, photo, scores)
                   VALUES (:created_at, :barrio_id, :cell_id, :lat, :lon, :label, :confidence,
                   :severity, :predicted_level, :result, :scenario_extra_rain_mm,
                   :scenario_month_rain_mm, :source, '', :scores)""",
                {"created_at": created_at, "scores": "{}", **fields},
            )
            report_id = int(cursor.lastrowid or 0)
            photo = save_photo(image, self.photo_dir, f"report-{report_id}")
            self._connection.execute(
                "UPDATE reports SET photo = ? WHERE id = ?", (photo.name, report_id)
            )
            self._connection.commit()
        report = self.get(report_id)
        assert report is not None
        return report

    def get(self, report_id: int) -> Report | None:
        with self._lock:
            row = self._connection.execute(
                "SELECT * FROM reports WHERE id = ?", (report_id,)
            ).fetchone()
        return Report(**dict(row)) if row else None

    def recent(
        self, since_id: int = 0, now: dt.datetime | None = None, reliable_only: bool = True
    ) -> list[Report]:
        """Reports of the last `REPORT_TTL`; only reliable ones unless asked otherwise."""
        cutoff = (now or dt.datetime.now(dt.UTC)) - REPORT_TTL
        with self._lock:
            rows = self._connection.execute(
                "SELECT * FROM reports WHERE id > ? AND created_at >= ? ORDER BY id",
                (since_id, cutoff.isoformat(timespec="seconds")),
            ).fetchall()
        reports = [Report(**dict(row)) for row in rows]
        return [r for r in reports if r.reliable] if reliable_only else reports

    def all(self, trust: Trust | None = None) -> list[Report]:
        """Every stored report, newest first, for the administrator."""
        with self._lock:
            rows = self._connection.execute("SELECT * FROM reports ORDER BY id DESC").fetchall()
        reports = [Report(**dict(row)) for row in rows]
        return [r for r in reports if trust is None or r.trust == trust]

    def set_note(self, report_id: int, note: str) -> Report | None:
        """Replace the administrator's note; an empty note clears it."""
        text = note.strip()
        updated_at = dt.datetime.now(dt.UTC).isoformat(timespec="seconds") if text else None
        with self._lock:
            cursor = self._connection.execute(
                "UPDATE reports SET note = ?, note_updated_at = ? WHERE id = ?",
                (text, updated_at, report_id),
            )
            self._connection.commit()
        return self.get(report_id) if cursor.rowcount else None

    def delete(self, report_id: int) -> bool:
        with self._lock:
            row = self._connection.execute(
                "SELECT photo FROM reports WHERE id = ?", (report_id,)
            ).fetchone()
            if row is None:
                return False
            self._connection.execute("DELETE FROM reports WHERE id = ?", (report_id,))
            self._connection.commit()
        if row["photo"]:
            (self.photo_dir / row["photo"]).unlink(missing_ok=True)
        return True

    def read_photo(self, report: Report) -> bytes | None:
        path = self.photo_dir / report.photo
        return path.read_bytes() if report.photo and path.is_file() else None
