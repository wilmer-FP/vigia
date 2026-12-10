# GeoAlertaBot en un VPS

La web compilada (Inicio, mapa, administración y chat) se sirve desde FastAPI. Caddy
publica un único dominio con HTTPS; el puerto 8000 no se publica en el servidor.
Telegram es un contenedor opcional que utiliza la misma API. No se necesita otro
modelo conversacional ni una clave de OpenAI: el chat usa el clasificador de fotos
entrenado y las respuestas de `/api/reports`, igual que Telegram.

## Preparar el servidor

Guía para Linux con Docker Engine y el plugin Compose instalados desde la
[documentación oficial](https://docs.docker.com/engine/install/ubuntu/).
Usar un VPS x86_64; como punto de partida de pruebas, 2 vCPU y 4 GB de RAM, ajustando
según carga real. El encoder ocupa unos 350 MB en disco y la inferencia consume RAM adicional.
Un administrador del servidor debe disponer de SSH y permitir 80/TCP y 443/TCP,
además del puerto SSH que utilice. Mantener 8000 cerrado al exterior.

Apuntar el registro DNS A del dominio al VPS. Si existe AAAA, también debe apuntar
correctamente. HTTPS es necesario para compartir ubicación desde navegadores fuera
de localhost. [Caddy obtiene y renueva el certificado](https://caddyserver.com/docs/automatic-https)
cuando el dominio y los puertos son accesibles.

```bash
git clone https://github.com/wilmer-FP/vigia.git
cd vigia
# Usar la rama o versión que incluya estos archivos si aún no está en main.
cp deploy/vps.env.example .env
chmod 600 .env
mkdir -p runtime
sudo chown 10001:10001 runtime
```

Editar `.env` y configurar dominio, correo de certificados y tokens largos distintos.
Generar cada token con `openssl rand -hex 32`; pegar cada resultado únicamente en `.env`.
No ejecutar `docker compose config` para compartir su salida: puede mostrar secretos.
Para validar sin mostrarlos, usar `docker compose config --quiet`.

## Copiar el modelo entrenado

El encoder ONNX no está versionado y no se descarga durante el arranque. Copiar el
mismo que usa Telegram desde el equipo local al VPS. Ejemplo en PowerShell local:

```powershell
scp "C:\Users\andre\Music\vigia\data\models\photo\clip_image_encoder.onnx" usuario@IP_DEL_VPS:/ruta/vigia/data/models/photo/clip_image_encoder.onnx
```

Los archivos pequeños `event_head.json`, `meta.json` y `text_embeddings.npz` sí
vienen del repositorio y deben pertenecer al mismo modelo. No sustituirlos por pesos
de otro modelo. Si no dispones del ONNX, seguir primero la sección del README para
exportar el modelo fotográfico en un entorno de preparación.
El arranque comprueba la presencia del encoder, las cuatro clases entrenadas, los
tokens y los permisos de escritura. El encoder se monta de solo lectura.

## Iniciar web y API

```bash
docker compose config --quiet
docker compose build api
docker compose run --rm --no-deps api python deploy/check_vps.py
docker compose up -d api caddy
docker compose ps
docker compose logs --tail=80 api caddy
curl -fsS https://TU_DOMINIO/api/health
```

Abrir `https://TU_DOMINIO/`, `/mapa/` y `/admin/`. Probar en el chat una foto real de
prueba y un barrio; debe devolver el análisis y ofrecer «Ver en el mapa» únicamente
cuando el reporte sea confiable. Probar también imagen inválida, resultado dudoso,
cierre/reapertura y ubicación denegada. La primera inferencia carga el encoder y
puede tardar más; `/api/health` comprueba la API y las celdas, no ejecuta inferencia.
El primer pronóstico necesita acceso a Open-Meteo; después queda una copia en `runtime/`.

Se usa **un proceso de API**: el escenario de simulación y los límites de solicitudes
están en memoria. No aumentar workers ni réplicas sin mover ese estado a un servicio
compartido. El escenario de simulación vuelve al pronóstico real al reiniciar.
El límite público es 5 reportes/minuto por IP. Las peticiones del bot con token válido
se identifican como Telegram; las peticiones web sin token se identifican como web.
Un token incorrecto sigue siendo rechazado. Caddy conserva la IP del visitante; la API
solo es accesible en la red de Compose, por eso confía en los encabezados del proxy.
Si se añade Cloudflare u otro proxy, revisar antes la cadena de IPs confiables.

## Telegram opcional

Completar `TELEGRAM_BOT_TOKEN` y `VIGIA_BOT_USERNAME` en `.env`. Detener la instancia
local del mismo bot antes de iniciarlo en el VPS para no duplicar el polling.

```bash
docker compose --profile telegram up -d
docker compose logs --tail=60 telegram
```

No colocar tokens en variables `VITE_*`, archivos JS ni mensajes del chat. El
frontend nunca recibe el token de Telegram, de reportes ni de administración.
`VIGIA_WEB_REPORTS_ENABLED=true` habilita explícitamente el canal público junto al bot;
fuera de Compose el comportamiento anterior se conserva por defecto.

## Datos, copias y actualizaciones

`runtime/reports/` contiene SQLite y las fotos; `runtime/forecast_snapshot.json`, el
último pronóstico. Los certificados de Caddy viven en volúmenes nombrados. El historial
de conversación y las vistas previas solo viven en la pestaña del usuario: cerrar el
panel lo conserva, recargar la página lo reinicia. La foto pendiente caduca en 15 minutos.
Los reportes confirmados se conservan en el servidor aunque se reinicie el chat.

Para una copia consistente de SQLite y fotos, detener las escrituras brevemente:

```bash
mkdir -p backups
docker compose --profile telegram stop telegram api
sudo tar -czf "backups/runtime-$(date +%Y%m%d-%H%M%S).tgz" runtime
docker compose up -d api
# Solo si utilizas Telegram:
docker compose --profile telegram up -d telegram
```

Copiar el respaldo fuera del VPS. Guardar `.env` por separado de forma privada.
Para restaurar: parar API y bot, recuperar `runtime/` del respaldo en la raíz del
proyecto, devolver su propietario a `10001:10001` y arrancar. No borrar `runtime/` ni
los volúmenes de Caddy al actualizar.

```bash
git pull --ff-only
docker compose build api
docker compose up -d api caddy
# Si utilizas Telegram, recrearlo también con la nueva imagen:
docker compose --profile telegram up -d telegram
```

La configuración está preparada para desplegar; la verificación de Docker, DNS,
certificados y consumo real debe completarse en el VPS. No se configura un proveedor
ni se publica el equipo local automáticamente.
