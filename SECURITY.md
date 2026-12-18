# Política de seguridad

## Versiones con soporte

Solo la última versión publicada recibe correcciones de seguridad.

## Reportar una vulnerabilidad

No abras un issue público. Usa el reporte privado de GitHub: pestaña **Security**, botón **Report a vulnerability** ([enlace directo](https://github.com/wilmer-FP/vigia/security/advisories/new)).

Incluye qué parte está afectada (API, panel de administración, bot, despliegue), cómo reproducirlo y su posible impacto. Intentaremos responder en un plazo de 7 días.

## Datos sensibles del proyecto

- **Tokens:** `TELEGRAM_BOT_TOKEN`, `VIGIA_ADMIN_TOKEN` y `VIGIA_REPORTS_TOKEN` van solo en `.env`, que nunca se sube al repositorio. Si alguno se expone, revócalo y genera uno nuevo de inmediato.
- **Reportes ciudadanos:** las fotos se guardan sin metadatos y la API pública no expone las coordenadas exactas. Los reportes y sus fotos no deben subirse al repositorio.
