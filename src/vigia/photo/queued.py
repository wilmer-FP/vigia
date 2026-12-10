"""Run the unchanged photo model on an outbound-only local worker for free hosting."""

import base64
import io
import math
import time
import uuid
from contextlib import suppress
from typing import Any

from PIL import Image

from vigia.api.cloud_store import PersistenceUnavailable, SupabaseReportStore
from vigia.api.reports import PHOTO_MAX_SIDE
from vigia.photo.classifier import Classification
from vigia.photo.prompts import LABELS


def decode_classification(value: dict[str, Any]) -> Classification:
    label = value["label"]
    confidence = float(value["confidence"])
    severity = value.get("severity")
    scores = {k: float(v) for k, v in value["scores"].items()}
    if (
        label not in LABELS
        or severity not in (None, "leve", "grave")
        or not math.isfinite(confidence)
        or not 0 <= confidence <= 1
        or set(scores) != set(LABELS)
        or any(not math.isfinite(v) or not 0 <= v <= 1 for v in scores.values())
    ):
        raise ValueError("Resultado del analizador inválido")
    return Classification(label, confidence, severity, scores)


class QueuedPhotoClassifier:
    def __init__(self, store: SupabaseReportStore, timeout_s: float = 75.0):
        self.store = store
        self.timeout_s = timeout_s

    def classify_image(self, image: Image.Image) -> Classification:
        copy = image.convert("RGB")
        copy.info.clear()
        copy.thumbnail((PHOTO_MAX_SIDE, PHOTO_MAX_SIDE))
        buffer = io.BytesIO()
        # Lossless transport preserves the classifier's original input pixels.
        copy.save(buffer, format="PNG")
        job_id = str(uuid.uuid4())
        try:
            self.store._call(
                "job_create",
                job_id=job_id,
                image=base64.b64encode(buffer.getvalue()).decode("ascii"),
            )
            deadline = time.monotonic() + self.timeout_s
            while time.monotonic() < deadline:
                result = self.store._call("job_result", job_id=job_id)
                if result is not None:
                    try:
                        return decode_classification(result)
                    except (KeyError, TypeError, ValueError) as error:
                        raise PersistenceUnavailable(
                            "El analizador devolvió un resultado inválido"
                        ) from error
                time.sleep(2)
            raise PersistenceUnavailable("El analizador local tardó demasiado; intenta de nuevo")
        finally:
            # Expired jobs are removed by the worker if cancellation fails.
            with suppress(PersistenceUnavailable):
                self.store._call("job_cancel", job_id=job_id)
