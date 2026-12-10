# GeoAlertaBot en Render Free + Supabase

La web y la API se publican juntas en un servicio Docker de Render Free. PostgreSQL y
las fotos quedan en Supabase. El encoder ONNX original y su cabeza entrenada se ejecutan
en el computador del propietario, junto al bot de Telegram. No se abre ningún puerto
entrante ni se usa un túnel. Los modelos y la instalación local/VPS siguen disponibles.

## Recursos y configuración

- Dockerfile: `deploy/Dockerfile.render`. Un proceso Uvicorn escucha `0.0.0.0:$PORT`.
- Comprobación: `GET /api/health`. Las páginas están en `/`, `/mapa/` y `/admin/`.
- `VIGIA_REPORTS_BACKEND=supabase` selecciona persistencia durable.
- `VIGIA_PHOTO_BACKEND=local_queue` deriva las fotos al analizador local.
- `SUPABASE_GATEWAY_URL` apunta a la función `vigia-storage` del proyecto propio.
- `VIGIA_STORAGE_TOKEN`: secreto largo compartido solo por API/analizador; Supabase guarda
  su SHA-256 en `vigia_gateway_auth`. No se publica en JavaScript ni en Git.
- `VIGIA_ADMIN_TOKEN` (16+ caracteres), `VIGIA_REPORTS_TOKEN` (16+),
  `VIGIA_WEB_REPORTS_ENABLED=true`, `VIGIA_BOT_USERNAME` y `VIGIA_STATE_DIR=/tmp/vigia`.
- `OMP_NUM_THREADS=1`, `OPENBLAS_NUM_THREADS=1` limitan recursos de cálculo en Render.
- `TELEGRAM_BOT_TOKEN` permanece únicamente en `.env` del computador local.

Se usa creación directa de servicio en Render, plan **free**, sin disco ni otro servicio
de pago. Tras subir esta rama, configurar las variables privadas y desplegar. Nunca
subir `.env`, `.env.render` ni copias de seguridad con credenciales. No incorporar el
encoder ONNX a la imagen gratuita: se mantiene en Git LFS para la instalación local/VPS.

## Supabase

Las migraciones de `supabase/migrations` crean tablas con RLS y sin acceso para
`anon`/`authenticated`. El bucket `vigia-report-photos` es privado. La función
`supabase/functions/vigia-storage/index.ts` hace su propia autenticación con
`X-Vigia-Storage-Token` (SHA-256 comparado con el valor privado en la base de datos);
por eso se despliega con `verify_jwt=false`. Mantiene las claves administrativas de
Supabase dentro del entorno de la función; Render no necesita recibirlas.

Los reportes dudosos y las notas privadas conservan los controles de administración
de la API. Las fotos se sirven a través de la API, después de comprobar visibilidad,
y se vuelven a codificar sin EXIF/GPS. No se copian automáticamente reportes locales.
Al borrar un reporte, su foto deja de servirse y se encola la eliminación del objeto;
la limpieza de objetos sin referencia se reintenta cada hora desde el analizador.

## Encender el bot y el analizador en Windows CMD

Primero configurar `VIGIA_API_URL=https://TU-SERVICIO.onrender.com` en `.env`, conservando
el mismo `VIGIA_REPORTS_TOKEN` configurado en Render. `.env.render` contiene únicamente
la URL y credenciales del almacenamiento del propietario. No compartir estos archivos.

Terminal del analizador:

```bat
cd /d "C:\Users\andre\Music\vigia"
.venv\Scripts\python.exe -m vigia.photo.worker --env-file .env.render
```

Terminal del bot (solo una instancia por token):

```bat
cd /d "C:\Users\andre\Music\vigia"
.venv\Scripts\python.exe -m vigia.bot.telegram_bot
```

También se puede ejecutar `deploy\iniciar_bot_render.cmd`. Ctrl+C detiene cada proceso.
El analizador sondea Supabase cada 15 segundos cuando está libre. Solo anuncia
disponibilidad después de cargar el modelo. Los trabajos tienen una concesión exclusiva,
expiran a los cinco minutos y se retiran al finalizar o cancelar la solicitud. El
servidor espera hasta 75 segundos. Si el analizador está apagado, la API devuelve un
aviso de indisponibilidad y no confirma ni publica un reporte sin analizar.

## Límites y comprobación

La PC debe estar encendida, conectada a internet y con el analizador y bot activos para
recibir reportes nuevos por ambos canales. La web puede consultar reportes guardados
sin la PC. Render Free puede dormir por inactividad y la primera carga demorará. Las
cuotas gratuitas de Render y Supabase son limitadas; revisar consumo en sus paneles.
No es un servicio de atención de emergencias ni una garantía de disponibilidad continua.
Los escenarios de simulación son temporales y se reinician con el proceso, como antes.

Comprobar salud, mapa, sesión de administrador, reporte/foto privados y un envío real
desde la web. No ejecutar un segundo bot local o remoto con el mismo token.
Para volver al bot local, restaurar `VIGIA_API_URL=http://127.0.0.1:8000` en `.env` y
reiniciar el bot. La base SQLite y las fotos locales se conservan independientes.

Pruebas: `python -m pytest tests/test_cloud.py tests/test_api.py tests/test_bot.py tests/test_photo.py`.
