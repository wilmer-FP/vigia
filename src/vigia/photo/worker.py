"""Local photo worker for Render Free. Makes outbound HTTPS requests only.

Run separately from the Telegram bot: python -m vigia.photo.worker --env-file .env.render
"""

import argparse
import base64
import logging
import os
import signal
import threading
import time
from dataclasses import asdict
from pathlib import Path

from dotenv import dotenv_values
from PIL import Image

from vigia.api.cloud_store import PersistenceUnavailable, SupabaseReportStore
from vigia.config import DATA_DIR, PROJECT_ROOT
from vigia.photo.classifier import PhotoClassifier, load_image

log = logging.getLogger("vigia.photo.worker")


def process_job(store: SupabaseReportStore, classifier: PhotoClassifier, job: dict) -> bool:
    image = load_image(base64.b64decode(job["image"], validate=True))
    classification = classifier.classify_image(image)
    return bool(
        store._call(
            "worker_complete",
            job_id=job["id"],
            lease_id=job["lease_id"],
            result=asdict(classification),
        )
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", type=Path, default=PROJECT_ROOT / ".env.render")
    args = parser.parse_args()
    values = {**dotenv_values(args.env_file), **os.environ}
    store = SupabaseReportStore(
        values.get("SUPABASE_GATEWAY_URL") or "", values.get("VIGIA_STORAGE_TOKEN") or ""
    )
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    stopped = threading.Event()
    signal.signal(signal.SIGINT, lambda *_: stopped.set())
    signal.signal(signal.SIGTERM, lambda *_: stopped.set())
    log.info("Cargando el modelo original de fotos...")
    model = PhotoClassifier(DATA_DIR / "models" / "photo")
    model.classify_image(Image.new("RGB", (224, 224)))
    log.info("Analizador listo: conexión saliente con Supabase; sin abrir puertos locales.")
    failures = 0
    next_cleanup = time.monotonic() + 3600
    while not stopped.is_set():
        try:
            if time.monotonic() >= next_cleanup:
                store._call("cleanup")
                next_cleanup = time.monotonic() + 3600
            job = store._call("worker_claim")
            if job:
                if process_job(store, model, job):
                    log.info("Foto analizada correctamente.")
                else:
                    log.info("Solicitud vencida o cancelada; resultado descartado.")
            failures = 0
            stopped.wait(1 if job else 15)
        except (PersistenceUnavailable, ValueError, KeyError):
            failures += 1
            log.warning("No se pudo procesar una solicitud; reintento en unos segundos.")
            stopped.wait(min(60, 5 * failures))
    log.info("Analizador local detenido.")


if __name__ == "__main__":
    main()
