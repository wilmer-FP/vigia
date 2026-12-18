# Vigía

[![CI](https://github.com/wilmer-FP/vigia/actions/workflows/ci.yml/badge.svg)](https://github.com/wilmer-FP/vigia/actions/workflows/ci.yml)
[![Versión](https://img.shields.io/github/v/release/wilmer-FP/vigia)](https://github.com/wilmer-FP/vigia/releases)
[![Licencia: MIT](https://img.shields.io/badge/licencia-MIT-blue)](LICENSE)

Sistema de evaluación del riesgo de deslizamientos en barrios de ladera de Pamplona, Norte de Santander, Colombia. El análisis se realiza sobre una cuadrícula de 100 metros y se complementa con reportes fotográficos enviados por los ciudadanos a través de Telegram.

**Estado:** etapa 5 de 6 (vista ciudadana, panel de administración e incendios).  
**Pendiente:** ensayo de la demostración.

## Etapa 1: construcción del conjunto de datos

El comando `vigia-build-dataset` reúne información de fuentes abiertas para preparar los datos que utilizan los modelos.

| Archivo generado (`data/processed/`) | Contenido | Fuente |
|---|---|---|
| `segments.geojson` | División de la vía en tramos de aproximadamente 1 km, con municipio, pendiente, estadísticas de elevación y cantidad de deslizamientos registrados en un radio de 500 m. | OSRM (OpenStreetMap), Copernicus DEM GLO-30, inventario del SGC y límites de DesInventar. |
| `sgc_inventory.geojson` | Puntos de deslizamientos registrados alrededor del corredor. | Servicio Geológico Colombiano. |
| `desinventar_norte_de_santander.csv` | Registros históricos de desastres del departamento, con fechas e identificación de los municipios que pertenecen al corredor. | DesInventar Colombia. |
| `rainfall_daily.csv` | Precipitación diaria por celda de lluvia y municipio del corredor. | API histórica de Open-Meteo. |
| `dataset_report.json` | Resumen de cantidades y cobertura de los datos recopilados. | — |

### Cómo ejecutar

```bash
python -m venv .venv && source .venv/bin/activate
pip install -e ".[dev]"
vigia-build-dataset                  # Ejecución completa, aproximadamente 4 minutos
vigia-build-dataset --skip-rainfall  # Omite el paso más lento
```

### Verificaciones

```bash
pytest
ruff check src tests && ruff format --check src tests
mypy src
```

## Etapa 2: modelos de riesgo

No existe una fuente abierta que reúna tanto la ubicación como la fecha de los deslizamientos históricos de la región. Por eso, el modelo se divide en dos componentes principales:

- **Susceptibilidad (dónde):** se utiliza XGBoost con características del terreno como elevación, pendiente, relieve local, curvatura y orientación. Estos datos se obtienen del modelo digital de elevación Copernicus DEM. Se utilizan como casos positivos los 391 puntos del inventario del SGC ubicados en Norte de Santander y como casos negativos 3910 puntos aleatorios que se encuentran a una distancia mínima de 500 metros de los anteriores. La evaluación se realiza mediante validación cruzada espacial de 5 particiones, utilizando bloques de 0,25°.
- **Activación por lluvia (cuándo):** se utiliza XGBoost con información de precipitación. Se tienen en cuenta los últimos 3 días y los acumulados de los 3, 7, 15 y 30 días anteriores, además del mes. El conjunto contiene registros diarios por municipio para 39 municipios. Se marca como positivo cuando DesInventar registra un deslizamiento durante las siguientes 72 horas. El entrenamiento utiliza los años 1981-2005, la validación 2006-2009 y las pruebas 2010-2017.
- **Riesgo:** los dos resultados se combinan mediante una matriz de reglas fija, implementada en `vigia.models.risk`. Si el pronóstico no registra lluvia, todas las celdas permanecen en nivel "bajo".

### Comandos para entrenar y generar los datos

```bash
vigia-train-susceptibility
vigia-build-trigger-data      # Se puede reanudar; los límites de Open-Meteo pueden requerir varias ejecuciones
vigia-train-trigger
vigia-build-area-grid --name pamplona --bbox -72.668 7.355 -72.628 7.398
```

### Resultados obtenidos

**Modelo de susceptibilidad**, evaluado mediante validación cruzada espacial. La proporción de casos positivos es de 0.0909.

| Modelo | ROC-AUC | PR-AUC |
|---|---|---|
| baseline_slope | 0.567 ± 0.0534 | 0.1066 ± 0.0218 |
| logistic | 0.5943 ± 0.0912 | 0.119 ± 0.0319 |
| xgboost | 0.6643 ± 0.0532 | 0.1541 ± 0.0343 |

**Modelo de activación por lluvia**, evaluado con los años 2010-2017. El conjunto de prueba contiene 392 registros positivos de un total de 113892 filas, distribuidas en 39 municipios.

| Modelo | ROC-AUC | PR-AUC | Porcentaje de días marcados como "alto" | Recall en nivel "alto" |
|---|---|---|---|---|
| baseline_rain_window | 0.7368 | 0.0092 | 0.0325 | 0.1327 |
| logistic | 0.7409 | 0.0087 | 0.0391 | 0.1378 |
| xgboost | 0.7392 | 0.0101 | 0.0399 | 0.1735 |

El modelo de susceptibilidad obtiene mejores resultados que utilizar únicamente la pendiente del terreno.

En cambio, el modelo de activación por lluvia apenas mejora la regla basada en la precipitación de los últimos 3 días. Esto indica que gran parte de la información que utiliza el modelo está concentrada en esa variable.

La precisión es baja porque los deslizamientos registrados son eventos poco frecuentes. Por esta razón, el resultado debe interpretarse como un nivel de riesgo relativo y no como la predicción de que ocurrirá un deslizamiento en un lugar y momento específicos.

## Etapa 3: API y mapa

La demostración se concentra en cuatro barrios de ladera de Pamplona: Santa Marta, El Progreso, Brighton y Santa Cruz.

El comando `vigia-build-demo-area` identifica las zonas con mayor susceptibilidad dentro de la cuadrícula y cercanas al centro urbano. Después, asigna cada zona al punto de referencia del barrio más cercano. Estos puntos corresponden a colegios que llevan el nombre del barrio o a nodos de barrios registrados en OpenStreetMap.

Los límites utilizados son aproximados. Santa Marta aparece clasificado con amenaza alta por movimientos en masa en el diagnóstico del PBOT de Pamplona de 2015. Además, una tesis de la UIS registra antecedentes de deslizamientos en Santa Marta y El Progreso.

### Escenario de lluvia

El escenario tiene dos valores, que el administrador ajusta desde su panel (ver la etapa 5):

- **Lluvia adicional para los próximos 3 días:** se suma al pronóstico de Open-Meteo.
- **Lluvia acumulada durante el último mes:** representa qué tan húmedo está el suelo. Si no se modifica, se utiliza el valor observado.

El mapa ciudadano permite activar ese escenario desde Simular lluvia y lo identifica con un aviso.

El modelo de activación por lluvia es bastante sensible a las precipitaciones del mes anterior. Por ejemplo, durante la temporada seca, incluso 250 mm de lluvia en 3 días pueden mantener el riesgo en nivel "bajo". Sin embargo, después de un mes lluvioso, 60 mm pueden ser suficientes para alcanzar el nivel "alto".

Al seleccionar una celda del mapa se puede consultar por qué tiene ese nivel de riesgo, utilizando las contribuciones SHAP de ambos modelos.

El mapa ciudadano muestra la precipitación actual, el acumulado y el pico horario de las próximas 24 horas. Por defecto, el mapa usa el tiempo real. La lluvia actual y el pronóstico de 24 horas cuentan como señal directa de acumulación, además del modelo XGBoost y la susceptibilidad del terreno. La señal de corto plazo usa los umbrales del acumulado de tres días (40,6 mm para medio y 64,7 mm para alto) como referencia orientativa cuando ese volumen ya se concentra en una ventana más corta. La simulación personal ensaya un aguacero en el momento y el escenario de administración se puede consultar desde el mapa.

### Cómo ejecutar la demostración

```bash
vigia-build-demo-area                    # Genera data/demo/*.geojson (ya incluidos)
cd web && npm install && npm run build && cd ..
uvicorn vigia.api.app:create_app --factory --port 8000
# Inicio:                http://localhost:8000
# Mapa ciudadano:        http://localhost:8000/mapa/
# Panel administrador:   http://localhost:8000/admin/
```

Durante el desarrollo se puede ejecutar `npm run dev` dentro de `web/`. Este comando utiliza un proxy para enviar las solicitudes `/api` al puerto 8000.

### Rutas de la API

| Ruta | Función |
|---|---|
| `GET /api/health` | Consulta el estado del servicio. |
| `GET /api/barrios` | Devuelve los límites de los barrios. |
| `GET /api/scenario` | Devuelve el escenario de lluvia activo. |
| `GET /api/risk?extra_rain_mm=&month_rain_mm=` | Devuelve el nivel de riesgo de cada celda, la lluvia utilizada y el conteo de niveles por barrio. |
| `GET /api/cells/{id}/explanation?extra_rain_mm=&month_rain_mm=` | Explica por qué una celda tiene determinado nivel de riesgo. |

Si no hay conexión a internet, la API utiliza el último pronóstico descargado y guardado en `data/demo/forecast_snapshot.json`. Sin embargo, el mapa base sí necesita conexión a internet.

## Etapa 4: reportes ciudadanos

Un ciudadano, o incluso un jurado durante la feria, puede enviar una fotografía al bot de Telegram y seleccionar el barrio donde se encuentra el problema. También puede compartir directamente su ubicación.

La API analiza la fotografía, compara el resultado con el nivel de riesgo del escenario activo y almacena el reporte. En aproximadamente 3 segundos, el mapa muestra un nuevo punto, una notificación y la actualización del riesgo.

### Comparación entre los reportes y el modelo

Los reportes se comparan con el escenario activo, de modo que la demostración siga teniendo sentido durante la temporada seca.

| Resultado del análisis de la fotografía | Riesgo del modelo en esa ubicación | Resultado | ¿Es público? |
|---|---|---|---|
| Derrumbe o inundación con confianza igual o superior al 60 % | Medio o alto | Confirmado | Sí |
| Derrumbe o inundación con confianza igual o superior al 60 % | Bajo | Alerta no prevista | Sí |
| Incendio con confianza igual o superior al 60 % | No aplica | Evento reportado | Sí |
| Evento con confianza inferior al 60 % | Cualquier nivel | Dudosa (solicita otra fotografía) | No, es sospechoso |
| No se detecta ningún evento | Cualquier nivel | Sin evento | No, es sospechoso |

Los incendios no se comparan con el modelo porque Vigía predice deslizamientos, no incendios.

### Cómo se actualiza el mapa

Se utiliza una regla fija, no un modelo aprendido.

Durante las 72 horas posteriores a un derrumbe o una inundación confiables, la celda donde se reportó queda marcada como afectada. Además, las celdas que se encuentren a menos de 200 metros aumentan un nivel de riesgo.

Los incendios confiables aparecen en el mapa como reportes, pero no modifican el riesgo de deslizamiento. Los reportes sospechosos nunca modifican el mapa.

### Privacidad de los reportes

Las fotografías se vuelven a codificar en formato JPEG y se eliminan sus metadatos. Esto también elimina la información GPS que el teléfono pudiera haber guardado en la imagen.

El bot no envía ni almacena información sobre la identidad de quien realiza el reporte. La API pública tampoco expone las coordenadas exactas enviadas: el mapa ubica cada reporte en el centro de su cuadra.

### Clasificador de fotografías

- **Codificador:** CLIP (`openai/clip-vit-base-patch32`), con una revisión específica del modelo fijada para mantener la misma versión. Funciona con CPU mediante ONNX Runtime; PyTorch solo es necesario para volver a exportar el modelo.
- **Clasificación:** una regresión logística de 4 clases (derrumbe, inundación, incendio y ninguno) sobre las representaciones de CLIP. La regularización se elige con validación cruzada de 5 particiones sobre los datos de entrenamiento, y las clases se ponderan porque las inundaciones son mucho más numerosas.
- **Gravedad:** se estima con CLIP zero-shot (descripciones en inglés), porque no hay datos etiquetados de gravedad.
- Si falta el archivo `event_head.json`, el clasificador vuelve a funcionar en modo zero-shot.

**Datos de entrenamiento (1.158 fotografías):**

| Fuente | Derrumbe | Inundación | Incendio | Ninguno |
|---|---|---|---|---|
| AlleyFloodNet completo, división de entrenamiento | — | 468 | — | 380 |
| Wikimedia Commons, revisadas una por una | 55 | 58 | 99 | 98 |

Las fotografías de Commons se descargan con `vigia-fetch-commons-photos`, que solo conserva licencias que permiten modificar y reutilizar (dominio público, CC0, CC BY y CC BY-SA) y descarta títulos de imágenes satelitales y mapas. Después se revisaron todas a mano: las categorías de Commons tienen mucho ruido (de 269 candidatas a incendio, solo 99 mostraban fuego o humo; el resto eran mapas, imágenes satelitales, gráficas o zonas ya quemadas). La selección revisada está en `data/photo_training/curation.json` y la atribución de cada fotografía en `data/photo_training/attribution.json`.

Las categorías de entrenamiento no coinciden con las de los conjuntos de evaluación, y los títulos de evaluación se excluyen al descargar.

### Resultados de las pruebas del clasificador

Comparación entre el clasificador anterior (CLIP zero-shot más el clasificador de inundaciones entrenado con 160 fotografías) y el actual, sobre los mismos conjuntos de prueba:

| Conjunto de prueba | Anterior | Actual |
|---|---|---|
| AlleyFloodNet, división de prueba completa (262 fotografías) | accuracy 0.863; 25,6 % de las fotografías normales marcadas como evento | accuracy 0.981; 1,6 % de las fotografías normales marcadas como evento |
| Commons "dev", 73 fotografías (se usaron para ajustar las descripciones, así que es optimista) | accuracy 0.877; 39/39 eventos detectados; 8/34 fotografías normales marcadas como evento | accuracy 0.945; 35/39 eventos detectados; 0/34 fotografías normales marcadas como evento |
| Commons "holdout", 59 fotografías revisadas a mano y nunca usadas para ajustar nada | accuracy 0.593; 34/34 eventos detectados; 23/25 fotografías normales marcadas como evento | accuracy 0.898; 31/34 eventos detectados; 1/25 fotografías normales marcadas como evento |

El cambio más importante es la reducción de falsas alarmas: el clasificador anterior confundía casi todos los paisajes de montaña colombianos con derrumbes. A cambio, ahora se escapan algunos eventos reales.

Por clase, en el holdout: derrumbe 15/17, inundación 8/8, incendio 6/9 y ninguno 24/25. En el conjunto dev, los 9 incendios se detectaron. Los conjuntos de Commons son pequeños, así que estas cifras tienen un margen de error amplio. Los reportes detallados están en `data/models/photo/event_head_report.json`, `data/models/photo_eval_dev.json` y `data/models/photo_eval_holdout.json`.

### Cómo ejecutar el bot de Telegram

Primero hay que crear el bot desde Telegram:

1. Buscar **@BotFather** en Telegram.
2. Enviar el comando `/newbot` y seguir las instrucciones.
3. Guardar el token generado y mantenerlo privado.
4. Copiar `.env.example` como `.env` y configurar `TELEGRAM_BOT_TOKEN` y `VIGIA_BOT_USERNAME`.
5. Iniciar la API y, en otra terminal, ejecutar el bot.

```bash
uvicorn vigia.api.app:create_app --factory --port 8000
vigia-bot
```

El mapa muestra un código QR que permite acceder al bot.

La página también incluye el chat de GeoAlertaBot para enviar fotos y elegir barrio o ubicación. Para permitir el canal web junto al token del bot, configurar explícitamente `VIGIA_WEB_REPORTS_ENABLED=true`; el token permanece en el servidor.

### Archivos del modelo de fotografías

La carpeta `data/models/photo/` contiene las representaciones de los textos utilizados por CLIP, el clasificador de 4 clases (`event_head.json`) y sus reportes.

El codificador de imágenes ONNX (aproximadamente 352 MB) está incluido mediante **Git LFS**, junto a los pesos y reportes de los modelos en `data/models/`. Instalar Git LFS antes de clonar y descargar los pesos reales:

```bash
git lfs install
git lfs pull
git lfs ls-files
```

El archivo ONNX debe pesar aproximadamente 352 MB, no unos pocos bytes de un puntero LFS.
Para regenerarlo y volver a entrenar el clasificador:

```bash
pip install -e ".[photo-export]"
vigia-export-photo-model
vigia-fetch-commons-photos --out data/raw/photo_train --per-label 150 \
  --exclude-manifest data/raw/photo_eval/manifest.json \
  --exclude-manifest data/raw/photo_eval_holdout/manifest.json
vigia-train-photo-head --alleyfloodnet path/to/AlleyFloodNet --commons data/raw/photo_train
vigia-eval-photo --images data/raw/photo_eval_holdout --labels data/photo_training/holdout_labels.csv
```

Commons limita la cantidad de solicitudes por dirección IP. Si responde con error 429, la descarga espera y reintenta, y con `--max-seconds` se puede ejecutar por partes.

### Rutas de la API para los reportes

| Ruta | Función |
|---|---|
| `POST /api/reports` | Recibe una fotografía junto con `barrio_id` o las coordenadas `lat` y `lon`. |
| `GET /api/reports?since_id=` | Consulta los reportes confiables de las últimas 72 horas. |
| `GET /api/reports/{id}/photo` | Devuelve la fotografía de un reporte confiable, sin metadatos. Los sospechosos responden 404. |
| `GET /api/config`, `GET /api/bot-qr.svg` | Devuelve la configuración del bot y el código QR para mostrarlo en el mapa. |

## Etapa 5: vista ciudadana y panel de administración

### Inicio (`/`)

Portada con el estado actual (nivel de la lluvia como detonante, lluvia prevista y reportes de las últimas 72 horas), accesos por tipo de evento, un mapa reducido, las alertas recientes, la situación de cada barrio y los pasos para reportar. Cada tarjeta de evento abre el mapa filtrado (`/mapa/?evento=derrumbe`, `inundacion` o `incendio`).

### Mapa ciudadano (`/mapa/`)

Mapa de riesgo con filtros por tipo de evento, capas (reportes, riesgo y límites de barrios), leyenda, lluvia real de Open-Meteo con su nivel de activación, reportes confiables recientes, la explicación de cada cuadra y las opciones para reportar (bot de Telegram y formulario web). Solo muestra funciones que existen en el backend.

### Panel de administración (`/admin/`)

Tiene tres secciones: **Resumen** (indicadores del periodo elegido, mapa con lo que ve el público, actividad reciente, reportes por tipo, tendencia diaria y nivel del modelo), **Reportes** y **Escenario de lluvia**. Todos los datos salen de la API existente; los gráficos se calculan en el navegador con la lista de reportes.

Permite consultar todos los reportes guardados, ver sus fotografías, su clasificación y la probabilidad de cada clase, distinguir los confiables de los sospechosos (con el motivo), añadir una nota privada a cualquier reporte, eliminar cualquier reporte y ajustar el escenario de lluvia de la demostración. Al eliminar un reporte confiable, desaparece del mapa público (las páginas abiertas lo quitan en menos de 30 segundos) y, si era un derrumbe o una inundación, deja de subir el riesgo de las cuadras cercanas.

Para activarlo se define un token en `.env`, de al menos 16 caracteres:

```bash
VIGIA_ADMIN_TOKEN=un-token-largo-y-aleatorio
```

En el panel se ingresa ese token. Se guarda solo durante la sesión del navegador.

### Permisos, validados en el backend

| Acción | Ciudadano | Administrador |
|---|---|---|
| Ver el mapa, los reportes confiables y sus fotografías | Sí | Sí |
| Ver reportes sospechosos o sus fotografías | No (404) | Sí |
| Eliminar un reporte | No | Sí, confiable o sospechoso |
| Ver o editar la nota de un reporte | No (la API pública no la incluye) | Sí |
| Cambiar el escenario de lluvia | No | Sí |

Las rutas de administración exigen la cabecera `Authorization: Bearer <token>`. Sin `VIGIA_ADMIN_TOKEN` responden 503, y después de 10 intentos fallidos por minuto desde la misma dirección responden 429.

| Ruta de administración | Función |
|---|---|
| `GET /api/admin/session` | Verifica el token. |
| `GET /api/admin/reports?trust=` | Todos los reportes guardados, con su confiabilidad, probabilidades por clase y coordenadas. |
| `GET /api/admin/reports/{id}/photo` | Fotografía de cualquier reporte. |
| `PUT /api/admin/reports/{id}/note` | Guarda la nota privada del reporte (`{"note": "..."}`, hasta 1000 caracteres; vacía la borra). |
| `DELETE /api/admin/reports/{id}` | Elimina cualquier reporte, con su fotografía y su nota. |
| `PUT /api/admin/scenario` | Cambia el escenario de lluvia que muestra el mapa público y con el que se comparan los reportes. |

## Limitaciones de los datos

Es importante tener en cuenta algunas limitaciones de las fuentes utilizadas y de los resultados obtenidos:

- **El inventario del SGC no contiene fechas.** Permite identificar dónde se han registrado deslizamientos, pero no cuándo ocurrieron.
- **DesInventar tiene fechas, pero no coordenadas.** Los registros solo se pueden ubicar a nivel de municipio y la cobertura histórica del corredor llega hasta 2017.
- **Los datos de lluvia son de reanálisis y no de estaciones meteorológicas.** El archivo histórico de Open-Meteo tiene una resolución aproximada de 0,1°. Por eso, los acumulados locales pueden diferir de los registrados por las estaciones del IDEAM.
- **La ruta depende del servidor público de demostración de OSRM.** Este utiliza el recorrido más rápido y puede cambiar si se actualiza la información de OpenStreetMap.
- **Copernicus DEM es un modelo digital de superficie.** En zonas urbanizadas, los edificios pueden generar pendientes que realmente no corresponden al terreno. Por eso, las celdas urbanas pueden tener más ruido que las ubicadas en las laderas.
- **El inventario del SGC depende de las zonas que han sido estudiadas.** No representa necesariamente todos los lugares donde ocurren deslizamientos. De igual manera, DesInventar depende de los eventos que fueron reportados.
- **El modelo de susceptibilidad se entrenó con información del departamento.** Después se aplica a celdas de 100 metros en Pamplona, pero todavía no ha sido validado con registros locales de deslizamientos del municipio.
- **Las fotografías de entrenamiento no son de Pamplona.** Vienen de otros países y de bases públicas; el clasificador todavía no se ha probado con fotografías tomadas en los barrios de la demostración.
- **Los conjuntos de prueba de fotografías son pequeños** (73 y 59 fotografías), así que los porcentajes por clase pueden variar varios puntos con otras fotografías.

## Fuentes de datos y licencias

- **Geometría de las vías:** © OpenStreetMap contributors (ODbL). Rutas calculadas con OSRM.
- **Elevación:** Copernicus DEM GLO-30, © DLR e.V. 2010-2014 y © Airbus Defence and Space GmbH 2014-2018. Datos proporcionados bajo COPERNICUS por la Unión Europea y la Agencia Espacial Europea (ESA).
- **Inventario de deslizamientos:** Servicio Geológico Colombiano.
- **Registros históricos de desastres:** DesInventar Sendai, Colombia.
- **Precipitación:** Open-Meteo (CC BY 4.0).
- **Modelo de fotografías:** CLIP de OpenAI (licencia MIT).
- **Clasificador de fotografías:** entrenado con AlleyFloodNet (Lee, O. y Joo, H., *AlleyFloodNet: A Ground-Level Image Dataset for Rapid Flood Detection in Economically and Flood-Vulnerable Areas*, Electronics 2025, 14(10), 2082, doi:10.3390/electronics14102082) y con 310 fotografías de Wikimedia Commons bajo dominio público, CC0, CC BY o CC BY-SA, cuyos autores y licencias se listan en `data/photo_training/attribution.json`. En el repositorio solo se incluyen los pesos aprendidos; las fotografías no se redistribuyen.
- **Fotografías de evaluación:** Wikimedia Commons (no incluidas en este repositorio; las etiquetas están en `data/photo_training/`).
- **Puntos de referencia de los barrios:** OpenStreetMap Nominatim.
- **Contexto de amenazas:** diagnóstico del PBOT de Pamplona (2015) y una tesis geotécnica de la UIS sobre los barrios de Pamplona.

## Chat web y despliegue en VPS

Inicio y el mapa incluyen «Hablar con GeoAlertaBot»: foto, barrio o ubicación y la
misma respuesta del clasificador que usa Telegram. El texto libre no se envía a un
modelo conversacional: el chat guía al usuario a enviar una foto. El análisis se
realiza en `/api/reports`, con límites de tamaño, validación y control de solicitudes.

Para permitir reportes web junto al token del bot, configurar explícitamente
`VIGIA_WEB_REPORTS_ENABLED=true` y reiniciar la API. El token permanece en el servidor.
El historial del chat solo se conserva mientras la página está abierta.

La guía [deploy/VPS.md](deploy/VPS.md) incluye Docker Compose, HTTPS, instalación del
encoder ONNX, almacenamiento persistente, Telegram opcional, respaldos y actualizaciones.

### Centro de alertas

Inicio y mapa incluyen controles de sonido y avisos emergentes en Alertas, contador de
notificaciones sin leer e historial local de hasta 100 avisos durante 72 horas. La
preferencia de sonido queda guardada hasta que el usuario la cambie; el navegador puede
requerir un primer toque tras recargar para habilitar el audio. La página debe permanecer
abierta para recibir avisos; no se usa push del sistema operativo. Los avisos pendientes pueden
recuperarse al volver a abrir, si los reportes siguen en la ventana de 72 horas.

Pruebas de notificaciones: `cd web` y `node --experimental-strip-types --test tests/notifications.test.ts`.

## Versiones y contribución

- Cambios de cada versión: [CHANGELOG.md](CHANGELOG.md). Versiones publicadas: [Releases](https://github.com/wilmer-FP/vigia/releases).
- Cómo preparar el entorno, nombrar ramas y commits, y publicar una versión: [CONTRIBUTING.md](CONTRIBUTING.md).
- Cómo reportar una vulnerabilidad: [SECURITY.md](SECURITY.md).

## Licencia

El código se distribuye bajo la licencia [MIT](LICENSE).

Los datos y modelos de terceros mantienen sus propias licencias, que se encuentran especificadas en el apartado de fuentes de datos.
