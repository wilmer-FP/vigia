"""Fail closed when Render Free is not wired to durable storage and local analysis."""
import os
from pathlib import Path
if os.environ.get("VIGIA_REPORTS_BACKEND") != "supabase":
    raise SystemExit("Render necesita VIGIA_REPORTS_BACKEND=supabase")
if os.environ.get("VIGIA_PHOTO_BACKEND") != "local_queue":
    raise SystemExit("Render Free necesita VIGIA_PHOTO_BACKEND=local_queue")
if not os.environ.get("SUPABASE_GATEWAY_URL", "").startswith("https://"):
    raise SystemExit("Falta SUPABASE_GATEWAY_URL HTTPS")
for name, size in (("VIGIA_STORAGE_TOKEN",32),("VIGIA_ADMIN_TOKEN",16),("VIGIA_REPORTS_TOKEN",16)):
    if len(os.environ.get(name,"")) < size:
        raise SystemExit(f"Falta configurar {name}")
Path(os.environ.get("VIGIA_STATE_DIR", "/tmp/vigia")).mkdir(parents=True,exist_ok=True)
print("Render Free: almacenamiento durable y analizador local configurados.")
