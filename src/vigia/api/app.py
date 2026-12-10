"""FastAPI application.

Run: uvicorn vigia.api.app:create_app --factory --reload

Optional settings, read from the environment or from a `.env` file in the project root:
- VIGIA_REPORTS_TOKEN: if set, POST /api/reports requires it in the X-Reports-Token header
  (the bot sends it); web uploads need VIGIA_WEB_REPORTS_ENABLED=true in this mode.
- VIGIA_BOT_USERNAME: the Telegram bot's username, used for the QR code on the map.
- VIGIA_ADMIN_TOKEN: enables the administrator panel (/admin/); its API requires the token
  in an `Authorization: Bearer <token>` header. Without it the admin API answers 503.
"""

import asyncio
import hmac
import io
import json
import os
import threading
import time
from collections import defaultdict, deque
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Annotated, Any, Protocol

import segno
from dotenv import load_dotenv
from fastapi import (
    APIRouter,
    Depends,
    FastAPI,
    File,
    Form,
    Header,
    HTTPException,
    Query,
    Request,
    UploadFile,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from PIL import Image
from pydantic import BaseModel, Field

from vigia.api.cloud_store import PersistenceUnavailable, configured_store
from vigia.api.forecast import ForecastProvider
from vigia.api.reports import (
    MAX_NOTE_LENGTH,
    MIN_CONFIDENCE,
    Report,
    Trust,
    compare,
)
from vigia.api.service import (
    MAX_EXTRA_RAIN_MM,
    MAX_MONTH_RAIN_MM,
    OutsideDemoAreaError,
    RiskService,
    Scenario,
    ScenarioState,
)
from vigia.config import DATA_DIR, PROJECT_ROOT
from vigia.photo.classifier import MAX_IMAGE_BYTES, Classification, InvalidImageError, load_image

PAMPLONA_RAIN_POINT = (7.371, -72.651)  # same point the trigger model was trained with
WEB_DIST = PROJECT_ROOT / "web" / "dist"
WEB_UPLOADS_PER_MINUTE = 5
ADMIN_FAILURES_PER_MINUTE = 10
MIN_ADMIN_TOKEN_LENGTH = 16

LABEL_TEXT = {"derrumbe": "Derrumbe", "inundacion": "Inundación", "incendio": "Incendio"}
DETECTED = {"derrumbe": "detectado", "inundacion": "detectada", "incendio": "detectado"}
SEVERITY_TEXT = {"leve": "baja", "grave": "alta"}

SimulatedNow = Query(0.0, ge=0.0, le=MAX_EXTRA_RAIN_MM)
ExtraRain = Query(0.0, ge=0.0, le=MAX_EXTRA_RAIN_MM, description="Lluvia extra en 3 días (mm)")
MonthRain = Query(
    None, ge=0.0, le=MAX_MONTH_RAIN_MM, description="Lluvia supuesta del mes anterior (mm)"
)


class ImageClassifier(Protocol):
    def classify_image(self, image: Image.Image) -> Classification: ...


@dataclass(frozen=True)
class Settings:
    reports_token: str | None
    bot_username: str | None
    admin_token: str | None = None
    web_reports_enabled: bool = False

    def __post_init__(self) -> None:
        if self.admin_token is not None and len(self.admin_token) < MIN_ADMIN_TOKEN_LENGTH:
            raise ValueError(
                f"VIGIA_ADMIN_TOKEN debe tener al menos {MIN_ADMIN_TOKEN_LENGTH} caracteres"
            )

    @classmethod
    def from_env(cls) -> "Settings":
        load_dotenv(PROJECT_ROOT / ".env")
        return cls(
            reports_token=os.environ.get("VIGIA_REPORTS_TOKEN") or None,
            bot_username=(os.environ.get("VIGIA_BOT_USERNAME") or "").lstrip("@") or None,
            admin_token=os.environ.get("VIGIA_ADMIN_TOKEN") or None,
            web_reports_enabled=os.environ.get("VIGIA_WEB_REPORTS_ENABLED", "").lower()
            in {"1", "true", "yes"},
        )


class ScenarioBody(BaseModel):
    extra_rain_mm: float = Field(0.0, ge=0.0, le=MAX_EXTRA_RAIN_MM)
    month_rain_mm: float | None = Field(None, ge=0.0, le=MAX_MONTH_RAIN_MM)


class NoteBody(BaseModel):
    note: str = Field("", max_length=MAX_NOTE_LENGTH)


class RateLimiter:
    def __init__(self, limit: int, window_s: float) -> None:
        self._limit = limit
        self._window = window_s
        self._hits: dict[str, deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()

    def allow(self, key: str) -> bool:
        now = time.monotonic()
        with self._lock:
            hits = self._hits[key]
            while hits and now - hits[0] > self._window:
                hits.popleft()
            if len(hits) >= self._limit:
                return False
            hits.append(now)
            return True


def format_confidence(confidence: float) -> str:
    """Never claim certainty: CLIP probabilities saturate near 1 even when the model is wrong."""
    return ">99 %" if confidence >= 0.995 else f"{round(confidence * 100)} %"


def bearer_token(authorization: str | None) -> str | None:
    if authorization is None:
        return None
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        return None
    return token.strip()


def report_message(report: Report, barrio: str, simulated: bool) -> str:
    if report.result == "sin_evento":
        return (
            "No detecté ningún derrumbe, inundación ni incendio en esta foto. Gracias por reportar."
        )
    confidence = format_confidence(report.confidence)
    if report.result == "dudosa":
        return (
            f"No estoy seguro de lo que muestra la foto (confianza {confidence}). "
            "¿Puedes enviar otra más clara?"
        )
    severity = SEVERITY_TEXT.get(report.severity or "", "")
    detail = f"gravedad {severity}, " if severity else ""
    head = (
        f"{LABEL_TEXT[report.label]} {DETECTED[report.label]} en {barrio} "
        f"({detail}confianza {confidence})."
    )
    if report.result == "reportado":
        return (
            head + " Vigía predice deslizamientos, no incendios, así que este reporte no se "
            "compara con el modelo. Ya aparece en el mapa; si hay peligro, llama al 123."
        )
    scenario = " Comparado con el escenario simulado en el mapa." if simulated else ""
    if report.result == "confirmado":
        body = f" Confirmado: el modelo ya marcaba riesgo {report.predicted_level} en esa zona."
    else:
        body = " Alerta no prevista: el modelo marcaba riesgo bajo. Este reporte ayuda a mejorarlo."
    return head + body + scenario + " El mapa ya se actualizó."


def create_app(
    service: RiskService | None = None,
    data_dir: Path = DATA_DIR,
    classifier: ImageClassifier | None = None,
    settings: Settings | None = None,
) -> FastAPI:
    app = FastAPI(title="Vigía API", version="0.5.0")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
        allow_methods=["GET", "PUT", "POST", "DELETE"],
        allow_headers=["*"],
    )
    config = settings or Settings.from_env()
    state_dir = Path(os.environ["VIGIA_STATE_DIR"]) if os.environ.get("VIGIA_STATE_DIR") else None
    risk_service = service or RiskService(
        data_dir,
        ForecastProvider(
            *PAMPLONA_RAIN_POINT,
            snapshot_path=(
                state_dir / "forecast_snapshot.json"
                if state_dir
                else data_dir / "demo" / "forecast_snapshot.json"
            ),
        ),
    )
    reports_dir = state_dir / "reports" if state_dir else data_dir / "reports"
    store = configured_store(reports_dir)

    @app.exception_handler(PersistenceUnavailable)
    async def storage_unavailable(request: Request, error: PersistenceUnavailable) -> JSONResponse:
        return JSONResponse(status_code=503, content={"detail": str(error)})

    scenario_state = ScenarioState()
    web_limiter = RateLimiter(WEB_UPLOADS_PER_MINUTE, 60.0)
    admin_failures = RateLimiter(ADMIN_FAILURES_PER_MINUTE, 60.0)
    photo_model: dict[str, ImageClassifier | None] = {"model": classifier}

    def get_classifier() -> ImageClassifier:
        if photo_model["model"] is None and os.environ.get("VIGIA_PHOTO_BACKEND") == "local_queue":
            from vigia.api.cloud_store import SupabaseReportStore
            from vigia.photo.queued import QueuedPhotoClassifier

            if not isinstance(store, SupabaseReportStore):
                raise HTTPException(status_code=503, detail="La cola de fotos necesita Supabase")
            photo_model["model"] = QueuedPhotoClassifier(store)
        if photo_model["model"] is None:
            from vigia.photo.classifier import PhotoClassifier

            model_dir = data_dir / "models" / "photo"
            if not (model_dir / "clip_image_encoder.onnx").exists():
                raise HTTPException(
                    status_code=503,
                    detail="El modelo de fotos no está instalado (vigia-export-photo-model)",
                )
            photo_model["model"] = PhotoClassifier(model_dir)
        model = photo_model["model"]
        assert model is not None
        return model

    @app.get("/api/health")
    def health() -> dict[str, Any]:
        return {"status": "ok", "cells": len(risk_service.cells["features"])}

    @app.get("/api/config")
    def get_config() -> dict[str, Any]:
        return {
            "bot_username": config.bot_username,
            "bot_url": f"https://t.me/{config.bot_username}" if config.bot_username else None,
            "web_reports_enabled": config.reports_token is None or config.web_reports_enabled,
            "min_confidence": MIN_CONFIDENCE,
        }

    @app.get("/api/barrios")
    def barrios() -> dict[str, Any]:
        return risk_service.barrios

    @app.get("/api/scenario")
    def get_scenario() -> dict[str, Any]:
        return asdict(scenario_state.get())

    @app.get("/api/risk")
    def risk(
        extra_rain_mm: float = ExtraRain,
        month_rain_mm: float | None = MonthRain,
        simulated_now_mm: float = SimulatedNow,
    ) -> dict[str, Any]:
        try:
            return risk_service.risk(
                extra_rain_mm, month_rain_mm, store.recent(), simulated_now_mm=simulated_now_mm
            )
        except RuntimeError as error:
            raise HTTPException(status_code=503, detail=str(error)) from error

    @app.get("/api/cells/{cell_id}/explanation")
    def explanation(
        cell_id: str,
        extra_rain_mm: float = ExtraRain,
        month_rain_mm: float | None = MonthRain,
        simulated_now_mm: float = SimulatedNow,
    ) -> dict[str, Any]:
        try:
            return risk_service.explain(
                cell_id,
                extra_rain_mm,
                month_rain_mm,
                store.recent(),
                simulated_now_mm=simulated_now_mm,
            )
        except KeyError as error:
            raise HTTPException(status_code=404, detail=f"Unknown cell {cell_id}") from error
        except RuntimeError as error:
            raise HTTPException(status_code=503, detail=str(error)) from error

    upload_lock = asyncio.Lock()

    async def reserve_upload():
        # On the free instance, bound decoded image memory and queue pressure.
        if os.environ.get("VIGIA_PHOTO_BACKEND") != "local_queue":
            yield
            return
        if upload_lock.locked():
            raise HTTPException(status_code=429, detail="Analizando otra foto; espera un momento")
        async with upload_lock:
            yield

    @app.post("/api/reports", status_code=201, dependencies=[Depends(reserve_upload)])
    async def create_report(
        request: Request,
        photo: Annotated[UploadFile, File()],
        barrio_id: Annotated[str | None, Form()] = None,
        lat: Annotated[float | None, Form(ge=-90, le=90)] = None,
        lon: Annotated[float | None, Form(ge=-180, le=180)] = None,
        x_reports_token: Annotated[str | None, Header()] = None,
    ) -> dict[str, Any]:
        if config.reports_token is not None and x_reports_token is not None:
            if not hmac.compare_digest(x_reports_token, config.reports_token):
                raise HTTPException(status_code=401, detail="Token de reportes inválido")
            source = "telegram"
        else:
            if config.reports_token is not None and not config.web_reports_enabled:
                raise HTTPException(status_code=401, detail="Token de reportes inválido")
            client = request.client.host if request.client else "unknown"
            if not web_limiter.allow(client):
                raise HTTPException(status_code=429, detail="Demasiados reportes; espera un minuto")
            source = "web"

        data = await photo.read(MAX_IMAGE_BYTES + 1)
        try:
            image = load_image(data)
            barrio, cell_id = risk_service.locate(barrio_id, lat, lon)
        except (InvalidImageError, OutsideDemoAreaError) as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

        classification = await asyncio.to_thread(get_classifier().classify_image, image)
        scenario = scenario_state.get()
        try:
            predicted = risk_service.predicted_level(cell_id, scenario)
        except RuntimeError as error:
            raise HTTPException(status_code=503, detail=str(error)) from error
        result = compare(
            classification.label, classification.confidence, predicted, classification.is_event
        )
        report = store.add(
            image,
            barrio_id=barrio,
            cell_id=cell_id,
            lat=lat,
            lon=lon,
            label=classification.label,
            confidence=classification.confidence,
            severity=classification.severity,
            predicted_level=predicted,
            result=result,
            scenario_extra_rain_mm=scenario.extra_rain_mm,
            scenario_month_rain_mm=scenario.month_rain_mm,
            source=source,
            scores=json.dumps(classification.scores),
        )
        simulated = scenario.extra_rain_mm > 0 or scenario.month_rain_mm is not None
        return {
            "report": report.public(),
            "barrio": risk_service.barrio_names[barrio],
            "message": report_message(report, risk_service.barrio_names[barrio], simulated),
            "scores": classification.scores,
        }

    def barrio_name(report: Report) -> str:
        return str(risk_service.barrio_names.get(report.barrio_id, report.barrio_id))

    def photo_response(report: Report | None) -> Response:
        data = store.read_photo(report) if report is not None and report.photo else None
        if data is None:
            raise HTTPException(status_code=404, detail="Reporte no encontrado")
        return Response(data, media_type="image/jpeg", headers={"Cache-Control": "no-store"})

    @app.get("/api/reports")
    def list_reports(since_id: int = Query(0, ge=0)) -> dict[str, Any]:
        """Public list: reliable reports of the last 72 hours only."""
        reports = store.recent(since_id)
        return {
            "reports": [{**r.public(), "barrio": barrio_name(r)} for r in reports],
            "latest_id": max([since_id, *[r.id for r in reports]]),
        }

    @app.get("/api/reports/{report_id}/photo")
    def report_photo(report_id: int) -> Response:
        report = store.get(report_id)
        return photo_response(report if report is not None and report.reliable else None)

    def require_admin(
        request: Request, authorization: Annotated[str | None, Header()] = None
    ) -> None:
        if config.admin_token is None:
            raise HTTPException(
                status_code=503, detail="El panel de administración no está configurado"
            )
        client = request.client.host if request.client else "unknown"
        token = bearer_token(authorization)
        if token is not None and hmac.compare_digest(token.encode(), config.admin_token.encode()):
            return
        if not admin_failures.allow(client):
            raise HTTPException(status_code=429, detail="Demasiados intentos; espera un minuto")
        raise HTTPException(
            status_code=401,
            detail="Token de administrador inválido",
            headers={"WWW-Authenticate": "Bearer"},
        )

    admin = APIRouter(prefix="/api/admin", dependencies=[Depends(require_admin)])

    @admin.put("/scenario")
    def put_scenario(body: ScenarioBody) -> dict[str, Any]:
        """The scenario new reports are compared with; the public map follows it."""
        return asdict(scenario_state.set(Scenario(body.extra_rain_mm, body.month_rain_mm)))

    @admin.get("/session", status_code=204)
    def admin_session() -> Response:
        return Response(status_code=204)

    @admin.get("/reports")
    def admin_reports(trust: Trust | None = None) -> dict[str, Any]:
        reports = store.all()
        counts = {
            "total": len(reports),
            "confiable": sum(r.reliable for r in reports),
            "sospechoso": sum(not r.reliable for r in reports),
        }
        return {
            "reports": [
                {**r.admin(), "barrio": barrio_name(r)}
                for r in reports
                if trust is None or r.trust == trust
            ],
            "counts": counts,
        }

    @admin.get("/reports/{report_id}/photo")
    def admin_report_photo(report_id: int) -> Response:
        return photo_response(store.get(report_id))

    @admin.put("/reports/{report_id}/note")
    def admin_report_note(report_id: int, body: NoteBody) -> dict[str, Any]:
        """Private note of the administrator; never shown on the public map."""
        report = store.set_note(report_id, body.note)
        if report is None:
            raise HTTPException(status_code=404, detail="Reporte no encontrado")
        return {**report.admin(), "barrio": barrio_name(report)}

    @admin.delete("/reports/{report_id}", status_code=204)
    def admin_delete_report(report_id: int) -> Response:
        """Deletes any report and its photo; a reliable one also stops changing the map."""
        if not store.delete(report_id):
            raise HTTPException(status_code=404, detail="Reporte no encontrado")
        return Response(status_code=204)

    app.include_router(admin)

    @app.get("/api/bot-qr.svg")
    def bot_qr() -> Response:
        if not config.bot_username:
            raise HTTPException(status_code=404, detail="VIGIA_BOT_USERNAME no está configurado")
        qr = segno.make(f"https://t.me/{config.bot_username}", error="m")
        buffer = io.BytesIO()
        # A standalone SVG (served to <img>) needs its xmlns; svg_inline() omits it.
        qr.save(buffer, kind="svg", scale=6, dark="#13211C", xmldecl=False)
        return Response(buffer.getvalue(), media_type="image/svg+xml")

    if WEB_DIST.exists():
        app.mount("/", StaticFiles(directory=WEB_DIST, html=True), name="web")
    return app
