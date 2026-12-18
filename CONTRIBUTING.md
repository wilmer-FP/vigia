# Cómo contribuir

## Preparar el entorno

```bash
git clone https://github.com/wilmer-FP/vigia.git
cd vigia
git lfs install && git lfs pull        # descarga el codificador de imágenes (unos 350 MB)
python -m venv .venv                   # en Windows: .venv\Scripts\activate
source .venv/bin/activate
pip install -e ".[dev]"
cd web && npm ci && cd ..
cp .env.example .env                   # nunca subas .env
```

## Flujo de trabajo

1. Crea una rama desde `main` con un prefijo que diga qué es: `feat/chat-voz`, `fix/mapa-movil`, `docs/readme`, `chore/dependencias`.
2. Haz commits pequeños con [Conventional Commits](https://www.conventionalcommits.org/es/v1.0.0/): `tipo(ámbito): descripción`. Tipos habituales: `feat`, `fix`, `docs`, `test`, `refactor`, `ci`, `build`, `chore`.
3. Si el cambio se nota para el usuario, anótalo en `CHANGELOG.md`, en la sección "Sin publicar".
4. Abre un pull request hacia `main`. La integración continua debe pasar antes de fusionar.
5. Fusiona con "Squash and merge" y borra la rama.

## Comprobaciones locales

Son las mismas que ejecuta la integración continua:

```bash
ruff check src tests
ruff format --check src tests
mypy src
pytest -q

cd web
npm run lint
npm test
npm run build
```

## Versiones

Vigía usa [versionado semántico](https://semver.org/lang/es/) con etiquetas `vX.Y.Z`:

- **Parche (0.6.1):** correcciones sin cambios de comportamiento esperado.
- **Menor (0.7.0):** funciones nuevas. Mientras la versión empiece por 0, también cambios que rompen la API o el formato de los datos.
- **Mayor (1.0.0):** se reserva para la primera versión estable.

Para publicar una versión:

1. En un pull request, mueve las entradas de "Sin publicar" de `CHANGELOG.md` a una sección nueva con la versión y la fecha.
2. En el mismo pull request, actualiza la versión en `pyproject.toml` y en `web/package.json`.
3. Después de fusionar, publica la versión de una de estas dos formas:
   - **Desde GitHub:** pestaña **Actions** → **Release** → **Run workflow**, con la versión (por ejemplo `0.7.0`) y `main` como commit. Crea la etiqueta y el release.
   - **Desde la terminal:**

     ```bash
     git switch main && git pull
     git tag -a v0.7.0 -m "Vigía v0.7.0"
     git push origin v0.7.0
     ```

4. El release lleva las notas de esa versión en `CHANGELOG.md`. El flujo falla si la versión no coincide con `pyproject.toml` en ese commit.

## Datos y privacidad

- No subas `.env`, tokens, la base de datos de reportes ni fotos enviadas por ciudadanos.
- Las fotos de entrenamiento descargadas quedan en `data/raw/`, que Git ignora. Solo se suben los pesos, las etiquetas y la atribución.
- Los archivos grandes de modelos van con Git LFS (ver `.gitattributes`).
