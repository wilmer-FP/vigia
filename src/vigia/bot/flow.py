"""Conversation logic, independent of Telegram so it can be tested without a bot token.

Flow: the user sends a photo, then picks a barrio (button) or shares a location; the photo
is sent to the API and its message is returned to the user.
"""

import threading
import time
from collections import defaultdict, deque
from dataclasses import dataclass, field
from typing import Any, Protocol

import httpx

PENDING_PHOTO_TTL_S = 15 * 60
REPORTS_PER_WINDOW = 3
WINDOW_S = 5 * 60

WELCOME = (
    "Hola, soy GeoAlertaBot, el canal de reportes de Vigía. "
    "Ayúdanos a vigilar las laderas de Pamplona.\n\n"
    "1. Envíame una foto de un derrumbe, inundación o incendio.\n"
    "2. Dime en qué barrio está, con los botones o compartiendo tu ubicación.\n\n"
    "Solo guardamos la foto, el lugar y la hora; no guardamos quién la envía."
)
ASK_LOCATION = (
    "¿En qué barrio está? Elige uno o comparte tu ubicación "
    "(clip > Ubicación) para marcar la cuadra exacta."
)
NO_PHOTO = "Primero envíame una foto del lugar."
TOO_MANY = "Recibimos varios reportes tuyos hace poco. Espera unos minutos, por favor."
SERVICE_DOWN = "El servicio no está disponible en este momento. Intenta de nuevo en un rato."


class ReportsApi(Protocol):
    async def barrios(self) -> list[tuple[str, str]]: ...

    async def submit(
        self,
        photo: bytes,
        barrio_id: str | None = None,
        lat: float | None = None,
        lon: float | None = None,
    ) -> dict[str, Any]: ...


class ApiError(RuntimeError):
    """The API rejected the report with a message meant for the user."""


class HttpReportsApi:
    def __init__(
        self,
        base_url: str,
        token: str | None,
        timeout_s: float = 180.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        headers = {"X-Reports-Token": token} if token else {}
        self._client = httpx.AsyncClient(
            base_url=base_url, headers=headers, timeout=timeout_s, transport=transport
        )

    async def barrios(self) -> list[tuple[str, str]]:
        response = await self._client.get("/api/barrios")
        response.raise_for_status()
        return [
            (f["properties"]["barrio_id"], f["properties"]["name"])
            for f in response.json()["features"]
        ]

    async def submit(
        self,
        photo: bytes,
        barrio_id: str | None = None,
        lat: float | None = None,
        lon: float | None = None,
    ) -> dict[str, Any]:
        data = {"barrio_id": barrio_id} if barrio_id else {"lat": str(lat), "lon": str(lon)}
        response = await self._client.post(
            "/api/reports", data=data, files={"photo": ("foto.jpg", photo, "image/jpeg")}
        )
        if response.status_code in (401, 422, 429):
            raise ApiError(response.json().get("detail", "No se pudo registrar el reporte"))
        response.raise_for_status()
        result: dict[str, Any] = response.json()
        return result

    async def close(self) -> None:
        await self._client.aclose()


class ChatRateLimiter:
    def __init__(self, limit: int = REPORTS_PER_WINDOW, window_s: float = WINDOW_S) -> None:
        self._limit = limit
        self._window = window_s
        self._hits: dict[int, deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()

    def allow(self, chat_id: int, now: float | None = None) -> bool:
        moment = time.monotonic() if now is None else now
        with self._lock:
            hits = self._hits[chat_id]
            while hits and moment - hits[0] > self._window:
                hits.popleft()
            if len(hits) >= self._limit:
                return False
            hits.append(moment)
            return True


@dataclass
class PendingPhoto:
    data: bytes
    received_at: float


@dataclass
class ReportFlow:
    api: ReportsApi
    limiter: ChatRateLimiter = field(default_factory=ChatRateLimiter)
    pending: dict[int, PendingPhoto] = field(default_factory=dict)

    def on_photo(self, chat_id: int, data: bytes, now: float | None = None) -> str:
        self.pending[chat_id] = PendingPhoto(data, time.monotonic() if now is None else now)
        return ASK_LOCATION

    def _take_photo(self, chat_id: int, now: float | None) -> bytes | None:
        photo = self.pending.pop(chat_id, None)
        moment = time.monotonic() if now is None else now
        if photo is None or moment - photo.received_at > PENDING_PHOTO_TTL_S:
            return None
        return photo.data

    async def _submit(self, chat_id: int, now: float | None, **where: Any) -> str:
        photo = self._take_photo(chat_id, now)
        if photo is None:
            return NO_PHOTO
        if not self.limiter.allow(chat_id, now):
            return TOO_MANY
        try:
            result = await self.api.submit(photo, **where)
        except ApiError as error:
            return str(error)
        except httpx.HTTPError:
            return SERVICE_DOWN
        return str(result["message"])

    async def on_barrio(self, chat_id: int, barrio_id: str, now: float | None = None) -> str:
        return await self._submit(chat_id, now, barrio_id=barrio_id)

    async def on_location(
        self, chat_id: int, lat: float, lon: float, now: float | None = None
    ) -> str:
        return await self._submit(chat_id, now, lat=lat, lon=lon)
