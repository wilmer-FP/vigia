import json
import tomllib
from pathlib import Path

from vigia.api.app import package_version

ROOT = Path(__file__).resolve().parents[1]


def _pyproject_version() -> str:
    pyproject = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    return str(pyproject["project"]["version"])


def test_api_and_web_share_the_project_version() -> None:
    web = json.loads((ROOT / "web" / "package.json").read_text(encoding="utf-8"))
    assert web["version"] == _pyproject_version()


def test_the_api_reports_the_installed_version() -> None:
    assert package_version() not in ("", "0.0.0")
