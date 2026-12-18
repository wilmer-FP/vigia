# Registro de cambios

Todos los cambios relevantes de Vigía se registran en este archivo.

El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y el proyecto usa [versionado semántico](https://semver.org/lang/es/). Mientras la versión empiece por 0, una versión menor (0.x.0) puede cambiar la API o el formato de los datos.

## [Sin publicar]

## [0.6.0] - 2026-12-17

### Añadido

- Identidad visual de GeoAlertaBot: logo, favicon, iconos y pines por evento, banner, ilustraciones del proceso de reporte, modo claro y oscuro en todas las páginas, y un panel lateral de alertas con feed de fotos ([#1](https://github.com/wilmer-FP/vigia/pull/1)).
- Riesgo por cuadra con la lluvia actual y el pronóstico de las próximas 24 horas, simulación temporal de aguacero, ubicación del usuario con aviso en cuadras de riesgo medio o alto, ubicación simulada para pruebas y vista previa de cada reporte al pasar el puntero ([#2](https://github.com/wilmer-FP/vigia/pull/2)).
- Chat web de GeoAlertaBot con el mismo flujo y clasificador que Telegram; centro de alertas con sonido, avisos emergentes y un historial local de 72 horas; ajustes para celular ([#3](https://github.com/wilmer-FP/vigia/pull/3)).
- Despliegue en VPS: Dockerfile, Docker Compose, Caddy con HTTPS, almacenamiento persistente y comprobación previa de modelos y tokens ([#3](https://github.com/wilmer-FP/vigia/pull/3)).
- Integración continua en GitHub Actions para la API y la web, publicación de versiones desde etiquetas, plantillas de issues y pull requests, Dependabot, guía de contribución y política de seguridad.

### Cambiado

- El codificador de imágenes ONNX y los modelos se guardan con Git LFS; después de clonar hay que ejecutar `git lfs pull` ([#3](https://github.com/wilmer-FP/vigia/pull/3)).
- Se quitan los formularios duplicados de envío de fotos: la web usa el chat ([#3](https://github.com/wilmer-FP/vigia/pull/3)).
- La versión de la API se toma de `pyproject.toml` en lugar de estar escrita en el código.

### Corregido

- La preferencia de sonido de las alertas se conserva al recargar la página ([#4](https://github.com/wilmer-FP/vigia/pull/4)).
- `mypy` fallaba con versiones recientes de `pandas-stubs` y una prueba dependía de que la web estuviera compilada.

## [0.5.0] - 2026-12-10

### Añadido

- Categoría de incendios en el clasificador de fotos, con un clasificador de 4 clases entrenado con AlleyFloodNet completo y 310 fotos de Wikimedia Commons revisadas a mano.
- Panel de administración en `/admin/`, protegido con `VIGIA_ADMIN_TOKEN`: lista de reportes con foto, clasificación y probabilidades, notas privadas, eliminación de reportes y control del escenario de lluvia.
- Vista ciudadana del mapa con filtros por evento, capas y leyenda, y una página de inicio con el estado actual, alertas recientes y la situación por barrio. El mapa completo pasa a `/mapa/`.

### Cambiado

- Los reportes sospechosos (sin evento o con confianza baja) no aparecen en la API pública ni cambian el mapa.
- Solo el administrador puede cambiar el escenario de lluvia, con `PUT /api/admin/scenario`; `PUT /api/scenario` ya no existe.
- Los incendios aparecen en el mapa como reportes, pero no cambian el riesgo de deslizamiento.
- La API pública deja de exponer las coordenadas exactas de los reportes.

### Corregido

- El clasificador anterior confundía casi todos los paisajes de montaña con derrumbes; en el conjunto de prueba independiente las fotos normales marcadas como evento bajan de 23/25 a 1/25.

## [0.4.0] - 2026-12-10

Primera versión pública. Reúne las etapas 1 a 4 del proyecto.

### Añadido

- Conjunto de datos de deslizamientos de Norte de Santander a partir del inventario del Servicio Geológico Colombiano, DesInventar, Copernicus DEM y Open-Meteo.
- Modelo de susceptibilidad del terreno y modelo detonante por lluvia, ambos con XGBoost, combinados en tres niveles de riesgo.
- API con FastAPI y mapa web por cuadras de 100 m en Santa Marta, El Progreso, Brighton y Santa Cruz.
- Bot de Telegram GeoAlertaBot para reportes ciudadanos con foto, clasificados con CLIP y comparados con el riesgo del mapa.

[Sin publicar]: https://github.com/wilmer-FP/vigia/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/wilmer-FP/vigia/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/wilmer-FP/vigia/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/wilmer-FP/vigia/releases/tag/v0.4.0
