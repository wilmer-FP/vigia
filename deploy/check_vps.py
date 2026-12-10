"""Fail before serving if the trained photo model or VPS runtime is missing."""

import json
import os
from pathlib import Path

root = Path(__file__).resolve().parents[1]
model = root / "data" / "models" / "photo"
encoder = model / "clip_image_encoder.onnx"
head = model / "event_head.json"
if not encoder.is_file() or encoder.stat().st_size < 1_000_000:
    raise SystemExit("Falta el encoder ONNX. Copia el modelo al VPS y monta el archivo indicado.")
if not head.is_file() or set(json.loads(head.read_text())["classes"]) != {
    "derrumbe",
    "inundacion",
    "incendio",
    "ninguno",
}:
    raise SystemExit("Falta la cabeza entrenada de cuatro clases (event_head.json).")
if len(os.environ.get("VIGIA_ADMIN_TOKEN", "")) < 16:
    raise SystemExit("Configura un VIGIA_ADMIN_TOKEN de al menos 16 caracteres.")
if len(os.environ.get("VIGIA_REPORTS_TOKEN", "")) < 16:
    raise SystemExit("Configura un VIGIA_REPORTS_TOKEN de al menos 16 caracteres.")
state = Path(os.environ.get("VIGIA_STATE_DIR", "/var/lib/vigia"))
state.mkdir(parents=True, exist_ok=True)
probe = state / ".write-test"
try:
    probe.write_text("ok")
    probe.unlink()
except OSError as error:
    raise SystemExit("El usuario 10001 debe poder escribir en runtime/.") from error
print("Preparación VPS correcta: encoder, cabeza entrenada y almacenamiento disponibles.")
