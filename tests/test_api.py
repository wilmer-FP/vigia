import datetime as dt
import io
import json
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest
import xgboost as xgb
from fastapi.testclient import TestClient
from PIL import Image

from vigia.api.app import Settings, create_app, format_confidence
from vigia.api.forecast import (
    FORECAST_DAYS,
    PAST_DAYS,
    RainSeries,
    ShortForecast,
    parse_forecast,
    parse_short_forecast,
)
from vigia.api.reports import SCHEMA
from vigia.api.service import RiskService, trigger_features
from vigia.models.trigger import FEATURES as TRIGGER_FEATURES
from vigia.photo.classifier import Classification

TODAY = dt.date(2026, 11, 20)


def _series(daily_mm: float = 2.0) -> RainSeries:
    days = PAST_DAYS + FORECAST_DAYS
    dates = [TODAY - dt.timedelta(days=PAST_DAYS) + dt.timedelta(days=i) for i in range(days)]
    return RainSeries(dates, [daily_mm] * days, TODAY, "test", "2026-11-20T00:00:00+00:00")


class FakeForecast:
    def __init__(self, series: RainSeries) -> None:
        self.series = series

    def get(self) -> RainSeries:
        return self.series


def _cell(cell_id: str, barrio: str, level: str, x: float) -> dict[str, object]:
    return {
        "type": "Feature",
        "geometry": {
            "type": "Polygon",
            "coordinates": [
                [[x, 7.37], [x + 0.001, 7.37], [x + 0.001, 7.371], [x, 7.371], [x, 7.37]]
            ],
        },
        "properties": {
            "cell_id": cell_id,
            "barrio_id": barrio,
            "susceptibility": 0.5,
            "susceptibility_level": level,
            "slope_deg": 25.0,
            "elevation_m": 2400,
            "terrain_factors": [
                {"factor": "pendiente", "value": "25°", "contribution": 0.3},
                {"factor": "altitud", "value": "2400 m", "contribution": 0.2},
            ],
        },
    }


@pytest.fixture
def data_dir(tmp_path: Path) -> Path:
    demo = tmp_path / "demo"
    models = tmp_path / "models"
    demo.mkdir()
    models.mkdir()
    cells = [
        _cell("c-1", "santa-marta", "alto", -72.652),
        _cell("c-2", "santa-marta", "bajo", -72.651),
        _cell("c-3", "santa-marta", "bajo", -72.640),
    ]
    (demo / "cells.geojson").write_text(
        json.dumps({"type": "FeatureCollection", "features": cells})
    )
    barrios = [
        {
            "type": "Feature",
            "geometry": cells[0]["geometry"],
            "properties": {
                "barrio_id": "santa-marta",
                "name": "Santa Marta",
                "seed": [-72.6505, 7.3705],
            },
        }
    ]
    (demo / "barrios.geojson").write_text(
        json.dumps({"type": "FeatureCollection", "features": barrios})
    )

    # A small model whose output rises with the 3-day window rainfall.
    rng = np.random.default_rng(0)
    X = rng.uniform(0, 200, size=(400, len(TRIGGER_FEATURES)))
    y = (X[:, 0] > 100).astype(int)
    model = xgb.XGBClassifier(n_estimators=20, max_depth=2).fit(X, y)
    model.save_model(models / "trigger_xgb.json")
    (models / "trigger_report.json").write_text(
        json.dumps({"level_thresholds": {"medium": 0.4, "high": 0.8}})
    )
    return tmp_path


class FakeClassifier:
    def __init__(self) -> None:
        self.next = Classification("derrumbe", 0.9, "grave", {"derrumbe": 0.9})

    def classify_image(self, image: Image.Image) -> Classification:
        return self.next


ADMIN_TOKEN = "admin-token-de-prueba-123"
ADMIN = {"Authorization": f"Bearer {ADMIN_TOKEN}"}


def _make_client(
    data_dir: Path,
    token: str | None = None,
    admin_token: str | None = ADMIN_TOKEN,
    *,
    series: RainSeries | None = None,
) -> tuple[TestClient, FakeClassifier]:
    service = RiskService(data_dir, FakeForecast(series or _series()))
    classifier = FakeClassifier()
    app = create_app(
        service=service,
        data_dir=data_dir,
        classifier=classifier,
        settings=Settings(
            reports_token=token, bot_username="vigia_demo_bot", admin_token=admin_token
        ),
    )
    return TestClient(app), classifier


@pytest.fixture
def client(data_dir: Path) -> TestClient:
    return _make_client(data_dir)[0]


def test_health_reports_cells(client: TestClient) -> None:
    assert client.get("/api/health").json() == {"status": "ok", "cells": 3}


def test_dry_forecast_keeps_every_cell_low(client: TestClient) -> None:
    body = client.get("/api/risk").json()
    assert body["trigger"]["level"] == "bajo"
    assert {f["properties"]["risk_level"] for f in body["cells"]["features"]} == {"bajo"}


def test_heavy_simulated_rain_raises_risk_where_terrain_is_susceptible(client: TestClient) -> None:
    body = client.get("/api/risk", params={"extra_rain_mm": 250}).json()
    risk = {
        f["properties"]["cell_id"]: f["properties"]["risk_level"] for f in body["cells"]["features"]
    }
    assert body["trigger"]["level"] == "alto"
    assert risk == {"c-1": "alto", "c-2": "medio", "c-3": "medio"}


def test_simulation_rejects_out_of_range_rain(client: TestClient) -> None:
    assert client.get("/api/risk", params={"extra_rain_mm": -1}).status_code == 422
    assert client.get("/api/risk", params={"month_rain_mm": 10_000}).status_code == 422


def test_explanation_names_barrio_and_reasons(client: TestClient) -> None:
    body = client.get("/api/cells/c-1/explanation", params={"extra_rain_mm": 250}).json()
    assert body["barrio"] == "Santa Marta"
    assert body["risk_level"] == "alto"
    assert "pendiente (25°)" in body["explanation"]


def test_unknown_cell_returns_404(client: TestClient) -> None:
    assert client.get("/api/cells/nope/explanation").status_code == 404


def test_extra_rain_is_spread_over_the_window() -> None:
    base = trigger_features(_series(), 0)
    more = trigger_features(_series(), 90)
    assert more["rain_window_mm"] == pytest.approx(base["rain_window_mm"] + 90)
    assert more["rain_window_max_mm"] == pytest.approx(base["rain_window_max_mm"] + 30)
    assert more["rain_prev_30d_mm"] == base["rain_prev_30d_mm"]


def test_month_rain_overrides_antecedent_rain_proportionally() -> None:
    features = trigger_features(_series(), 0, month_rain_mm=300)
    assert features["rain_prev_30d_mm"] == 300
    assert features["rain_prev_7d_mm"] == pytest.approx(70)
    assert features["rain_prev_3d_mm"] == pytest.approx(30)


def test_current_rain_and_real_24h_forecast_drive_risk_with_optional_simulation(
    data_dir: Path,
) -> None:
    report_path = data_dir / "models" / "trigger_report.json"
    report = json.loads(report_path.read_text())
    report["models"] = {
        "baseline_rain_window": {
            "test_at_medium_or_above": {"threshold": 40.6},
            "test_at_high": {"threshold": 64.7},
        }
    }
    report_path.write_text(json.dumps(report))
    weather = ShortForecast(
        current_mm=2,
        current_interval_minutes=15,
        next_24h_mm=40,
        peak_hour_mm=5,
        max_hour_probability=90,
    )
    client, _ = _make_client(data_dir, series=replace(_series(), short_forecast=weather))
    dry_client, _ = _make_client(
        data_dir, series=replace(_series(), short_forecast=replace(weather, current_mm=0))
    )
    assert dry_client.get("/api/risk").json()["trigger"]["level"] == "bajo"
    for extra, level in [(0, "medio"), (25, "alto")]:
        params = {"simulated_now_mm": extra}
        risk = client.get("/api/risk", params=params).json()
        assert risk["trigger"]["level"] == level
        assert risk["rain"]["rain_window_mm"] == extra + 6
        assert risk["weather_24h"]["next_24h_mm"] == 40
        explanation = client.get("/api/cells/c-1/explanation", params=params).json()
        assert explanation["risk_level"] == risk["cells"]["features"][0]["properties"]["risk_level"]


def test_rolling_weather_forecast_excludes_elapsed_fraction_of_current_hour() -> None:
    start = dt.datetime(2026, 11, 20, 23, 0)
    hourly_times = [(start + dt.timedelta(hours=i)).isoformat() for i in range(26)]
    weather = parse_short_forecast(
        {
            "current": {"time": "2026-11-20T23:15", "precipitation": 1, "interval": 900},
            "hourly": {
                "time": hourly_times,
                "precipitation": [99, 4] + [1] * 23 + [8],
                "precipitation_probability": [100] + [35] * 25,
            },
        }
    )
    assert weather is not None
    assert weather.next_24h_mm == 28
    assert weather.peak_hour_mm == 8
    assert weather.max_hour_probability == 35


def test_parse_forecast_marks_today_as_first_forecast_day() -> None:
    days = PAST_DAYS + FORECAST_DAYS
    times = [(TODAY - dt.timedelta(days=PAST_DAYS - i)).isoformat() for i in range(days)]
    payload = {"daily": {"time": times, "precipitation_sum": [1.0] * (days - 1) + [None]}}
    series = parse_forecast(payload, "open-meteo", "now")
    assert series.today == TODAY
    assert series.precipitation_mm[-1] == 0.0


def test_parse_forecast_rejects_short_payload() -> None:
    with pytest.raises(ValueError):
        parse_forecast({"daily": {"time": ["2026-11-20"], "precipitation_sum": [1.0]}}, "x", "y")


def _jpeg(exif_gps: bool = False) -> bytes:
    image = Image.new("RGB", (64, 48), (120, 90, 60))
    buffer = io.BytesIO()
    if exif_gps:
        exif = Image.Exif()
        exif[0x8825] = {1: "N", 2: (7.0, 22.0, 30.0)}  # GPSInfo
        image.save(buffer, format="JPEG", exif=exif)
    else:
        image.save(buffer, format="JPEG")
    return buffer.getvalue()


def _post_report(client: TestClient, **form: str) -> object:
    files = {"photo": ("foto.jpg", _jpeg(), "image/jpeg")}
    return client.post("/api/reports", files=files, data=form or {"barrio_id": "santa-marta"})


def _risk_by_cell(client: TestClient) -> dict[str, dict[str, object]]:
    body = client.get("/api/risk").json()
    return {f["properties"]["cell_id"]: f["properties"] for f in body["cells"]["features"]}


def test_event_on_dry_day_is_unexpected_and_updates_map(data_dir: Path) -> None:
    client, _ = _make_client(data_dir)
    response = _post_report(client)
    assert response.status_code == 201
    body = response.json()
    assert body["report"]["result"] == "no_prevista"
    assert body["report"]["cell_id"] == "c-2"  # cell nearest the barrio reference point
    assert "Alerta no prevista" in body["message"]

    cells = _risk_by_cell(client)
    assert cells["c-2"]["reported_event"] is True
    assert cells["c-2"]["risk_level"] == "alto"
    assert cells["c-1"]["raised_by_report"] is True
    assert cells["c-1"]["risk_level"] == "medio"  # model said bajo, one level up
    assert cells["c-3"]["risk_level"] == "bajo"  # more than 200 m away


def test_event_matching_simulated_scenario_is_confirmed(data_dir: Path) -> None:
    client, _ = _make_client(data_dir)
    assert (
        client.put("/api/admin/scenario", json={"extra_rain_mm": 250}, headers=ADMIN).status_code
        == 200
    )
    body = _post_report(client, lat="7.3705", lon="-72.6515").json()
    assert body["report"]["result"] == "confirmado"
    assert "escenario simulado" in body["message"]


def test_photo_without_event_does_not_touch_map(data_dir: Path) -> None:
    client, classifier = _make_client(data_dir)
    classifier.next = Classification("ninguno", 0.95, None, {})
    body = _post_report(client).json()
    assert body["report"]["result"] == "sin_evento"
    assert not any(c["reported_event"] for c in _risk_by_cell(client).values())


def test_low_confidence_event_asks_for_another_photo(data_dir: Path) -> None:
    client, classifier = _make_client(data_dir)
    classifier.next = Classification("derrumbe", 0.45, "leve", {})
    body = _post_report(client).json()
    assert body["report"]["result"] == "dudosa"
    assert "otra" in body["message"]
    assert not any(c["reported_event"] for c in _risk_by_cell(client).values())


def test_token_is_required_when_configured(data_dir: Path) -> None:
    client, _ = _make_client(data_dir, token="secreto")
    assert _post_report(client).status_code == 401
    files = {"photo": ("foto.jpg", _jpeg(), "image/jpeg")}
    ok = client.post(
        "/api/reports",
        files=files,
        data={"barrio_id": "santa-marta"},
        headers={"X-Reports-Token": "secreto"},
    )
    assert ok.status_code == 201
    assert ok.json()["report"]["source"] == "telegram"
    assert client.get("/api/config").json()["web_reports_enabled"] is False


def test_rejects_non_images_and_locations_outside_demo(client: TestClient) -> None:
    bad = client.post(
        "/api/reports",
        files={"photo": ("x.jpg", b"not an image", "image/jpeg")},
        data={"barrio_id": "santa-marta"},
    )
    assert bad.status_code == 422
    assert _post_report(client, lat="4.6", lon="-74.08").status_code == 422
    assert _post_report(client, barrio_id="no-existe").status_code == 422


def test_web_uploads_are_rate_limited(client: TestClient) -> None:
    codes = [_post_report(client).status_code for _ in range(6)]
    assert codes[:5] == [201] * 5
    assert codes[5] == 429


def test_report_list_and_photo_without_metadata(client: TestClient) -> None:
    files = {"photo": ("foto.jpg", _jpeg(exif_gps=True), "image/jpeg")}
    created = client.post("/api/reports", files=files, data={"barrio_id": "santa-marta"}).json()
    listing = client.get("/api/reports", params={"since_id": 0}).json()
    assert listing["latest_id"] == created["report"]["id"]
    assert listing["reports"][0]["barrio"] == "Santa Marta"
    assert (
        client.get("/api/reports", params={"since_id": listing["latest_id"]}).json()["reports"]
        == []
    )

    photo = client.get(created["report"]["photo_url"])
    assert photo.headers["content-type"] == "image/jpeg"
    assert not Image.open(io.BytesIO(photo.content)).getexif()


def test_explanation_mentions_nearby_report(data_dir: Path) -> None:
    client, _ = _make_client(data_dir)
    _post_report(client)
    body = client.get("/api/cells/c-1/explanation").json()
    assert body["raised_by_report"] is True
    assert "reportado a menos de 200 m" in body["explanation"]


def test_bot_qr_code(client: TestClient) -> None:
    response = client.get("/api/bot-qr.svg")
    assert response.status_code == 200
    assert response.text.startswith("<svg")
    assert 'xmlns="http://www.w3.org/2000/svg"' in response.text  # required for <img src>


def test_confidence_never_shows_certainty() -> None:
    assert format_confidence(0.9998) == ">99 %"
    assert format_confidence(0.84) == "84 %"


def _report_as(client: TestClient, classifier: FakeClassifier, result: Classification) -> int:
    classifier.next = result
    return int(_post_report(client).json()["report"]["id"])


def test_suspicious_reports_are_hidden_from_the_public_api(data_dir: Path) -> None:
    client, classifier = _make_client(data_dir)
    no_event = _report_as(client, classifier, Classification("ninguno", 0.9, None, {}))
    doubtful = _report_as(client, classifier, Classification("derrumbe", 0.4, "leve", {}))
    reliable = _report_as(client, classifier, Classification("derrumbe", 0.9, "grave", {}))

    listed = [r["id"] for r in client.get("/api/reports").json()["reports"]]
    assert listed == [reliable]
    assert client.get(f"/api/reports/{no_event}/photo").status_code == 404
    assert client.get(f"/api/reports/{doubtful}/photo").status_code == 404
    assert client.get(f"/api/reports/{reliable}/photo").status_code == 200
    public = client.get("/api/reports").json()["reports"][0]
    assert "lat" not in public and "scores" not in public


def test_flood_message_agrees_in_gender(data_dir: Path) -> None:
    client, classifier = _make_client(data_dir)
    classifier.next = Classification("inundacion", 0.9, "leve", {})
    assert "Inundación detectada en Santa Marta" in _post_report(client).json()["message"]


def test_fire_report_is_public_but_does_not_change_landslide_risk(data_dir: Path) -> None:
    client, classifier = _make_client(data_dir)
    classifier.next = Classification("incendio", 0.92, "grave", {})
    body = _post_report(client).json()
    assert body["report"]["result"] == "reportado"
    assert "no incendios" in body["message"]
    assert [r["label"] for r in client.get("/api/reports").json()["reports"]] == ["incendio"]
    cells = _risk_by_cell(client)
    assert not any(c["reported_event"] or c["raised_by_report"] for c in cells.values())


def test_admin_api_is_disabled_without_a_configured_token(data_dir: Path) -> None:
    client, _ = _make_client(data_dir, admin_token=None)
    assert client.get("/api/admin/reports", headers=ADMIN).status_code == 503


def test_admin_token_must_be_long_enough() -> None:
    with pytest.raises(ValueError):
        Settings(reports_token=None, bot_username=None, admin_token="corto")


def test_admin_api_rejects_missing_or_wrong_tokens(client: TestClient) -> None:
    assert client.get("/api/admin/reports").status_code == 401
    wrong = {"Authorization": "Bearer otro-token-cualquiera-xyz"}
    assert client.get("/api/admin/reports", headers=wrong).status_code == 401
    basic = {"Authorization": f"Basic {ADMIN_TOKEN}"}
    assert client.get("/api/admin/reports", headers=basic).status_code == 401
    assert client.get("/api/admin/session", headers=ADMIN).status_code == 204


def test_repeated_wrong_admin_tokens_are_rate_limited(client: TestClient) -> None:
    wrong = {"Authorization": "Bearer otro-token-cualquiera-xyz"}
    codes = [client.get("/api/admin/session", headers=wrong).status_code for _ in range(11)]
    assert codes[:10] == [401] * 10
    assert codes[10] == 429


def test_admin_sees_every_report_with_trust_and_scores(data_dir: Path) -> None:
    client, classifier = _make_client(data_dir)
    suspicious = _report_as(
        client, classifier, Classification("ninguno", 0.8, None, {"ninguno": 0.8})
    )
    reliable = _report_as(client, classifier, Classification("derrumbe", 0.9, "grave", {}))

    body = client.get("/api/admin/reports", headers=ADMIN).json()
    assert body["counts"] == {"total": 2, "confiable": 1, "sospechoso": 1}
    by_id = {r["id"]: r for r in body["reports"]}
    assert by_id[suspicious]["trust"] == "sospechoso"
    assert by_id[suspicious]["suspicion_reason"]
    assert by_id[suspicious]["scores"] == {"ninguno": 0.8}
    assert by_id[reliable]["trust"] == "confiable"
    only = client.get("/api/admin/reports", params={"trust": "sospechoso"}, headers=ADMIN)
    assert [r["id"] for r in only.json()["reports"]] == [suspicious]

    photo = client.get(by_id[suspicious]["photo_url"], headers=ADMIN)
    assert photo.status_code == 200
    assert client.get(by_id[suspicious]["photo_url"]).status_code == 401


def test_only_the_admin_can_delete_any_report(data_dir: Path) -> None:
    client, classifier = _make_client(data_dir)
    suspicious = _report_as(client, classifier, Classification("ninguno", 0.8, None, {}))
    reliable = _report_as(client, classifier, Classification("derrumbe", 0.9, "grave", {}))
    photos = data_dir / "reports" / "photos"
    assert (photos / f"report-{suspicious}.jpg").exists()
    assert _risk_by_cell(client)["c-2"]["reported_event"] is True

    assert client.delete(f"/api/admin/reports/{suspicious}").status_code == 401
    assert client.delete(f"/api/reports/{suspicious}").status_code in (404, 405)
    assert client.delete(f"/api/admin/reports/{suspicious}", headers=ADMIN).status_code == 204
    assert client.delete(f"/api/admin/reports/{suspicious}", headers=ADMIN).status_code == 404
    assert not (photos / f"report-{suspicious}.jpg").exists()
    assert client.get(f"/api/admin/reports/{suspicious}/photo", headers=ADMIN).status_code == 404

    assert client.delete(f"/api/admin/reports/{reliable}", headers=ADMIN).status_code == 204
    assert client.get("/api/admin/reports", headers=ADMIN).json()["reports"] == []
    assert client.get("/api/reports").json()["reports"] == []
    assert client.get(f"/api/reports/{reliable}/photo").status_code == 404
    assert not (photos / f"report-{reliable}.jpg").exists()
    assert _risk_by_cell(client)["c-2"]["reported_event"] is False  # the map forgets it


def test_admin_notes_are_private_and_can_be_cleared(data_dir: Path) -> None:
    client, classifier = _make_client(data_dir)
    reliable = _report_as(client, classifier, Classification("derrumbe", 0.9, "grave", {}))
    url = f"/api/admin/reports/{reliable}/note"

    assert client.put(url, json={"note": "Visto en campo"}).status_code == 401
    saved = client.put(url, json={"note": "  Visto en campo por la UNGRD  "}, headers=ADMIN)
    assert saved.status_code == 200
    assert saved.json()["note"] == "Visto en campo por la UNGRD"
    assert saved.json()["note_updated_at"] is not None

    listed = client.get("/api/admin/reports", headers=ADMIN).json()["reports"][0]
    assert listed["note"] == "Visto en campo por la UNGRD"
    public = client.get("/api/reports").json()["reports"][0]
    assert "note" not in public and "note_updated_at" not in public

    cleared = client.put(url, json={"note": "   "}, headers=ADMIN).json()
    assert cleared["note"] == "" and cleared["note_updated_at"] is None

    too_long = client.put(url, json={"note": "x" * 1001}, headers=ADMIN)
    assert too_long.status_code == 422
    missing = client.put("/api/admin/reports/999/note", json={"note": "x"}, headers=ADMIN)
    assert missing.status_code == 404


def test_existing_report_database_gains_the_scores_column(data_dir: Path) -> None:
    import sqlite3

    db = data_dir / "reports" / "reports.sqlite3"
    db.parent.mkdir(parents=True)
    old_schema = SCHEMA.replace(",\n    scores TEXT NOT NULL DEFAULT '{}'", "")
    assert "scores" not in old_schema
    with sqlite3.connect(db) as connection:
        connection.execute(old_schema)
    client, _ = _make_client(data_dir)
    assert _post_report(client).status_code == 201


def test_existing_report_database_gains_the_note_columns(data_dir: Path) -> None:
    import sqlite3

    db = data_dir / "reports" / "reports.sqlite3"
    db.parent.mkdir(parents=True)
    note_columns = ",\n    note TEXT NOT NULL DEFAULT '',\n    note_updated_at TEXT"
    old_schema = SCHEMA.replace(note_columns, "")
    assert "note" not in old_schema
    with sqlite3.connect(db) as connection:
        connection.execute(old_schema)
    client, _ = _make_client(data_dir)
    assert _post_report(client).status_code == 201
    report_id = client.get("/api/admin/reports", headers=ADMIN).json()["reports"][0]["id"]
    saved = client.put(f"/api/admin/reports/{report_id}/note", json={"note": "ok"}, headers=ADMIN)
    assert saved.json()["note"] == "ok"


def test_only_the_admin_changes_the_shared_scenario(client: TestClient) -> None:
    assert client.put("/api/scenario", json={"extra_rain_mm": 250}).status_code == 405
    assert client.put("/api/admin/scenario", json={"extra_rain_mm": 250}).status_code == 401
    updated = client.put("/api/admin/scenario", json={"extra_rain_mm": 250}, headers=ADMIN)
    assert updated.json()["extra_rain_mm"] == 250
    assert client.get("/api/scenario").json()["extra_rain_mm"] == 250


def test_web_and_telegram_share_classifier_with_explicit_opt_in(data_dir: Path) -> None:
    classifier = FakeClassifier()
    app = create_app(
        service=RiskService(data_dir, FakeForecast(_series())),
        data_dir=data_dir,
        classifier=classifier,
        settings=Settings(reports_token="secreto", bot_username="demo", web_reports_enabled=True),
    )
    client = TestClient(app)
    assert client.get("/api/config").json()["web_reports_enabled"] is True
    web = _post_report(client)
    assert web.status_code == 201
    assert web.json()["report"]["source"] == "web"
    telegram = client.post(
        "/api/reports",
        files={"photo": ("foto.jpg", _jpeg(), "image/jpeg")},
        data={"barrio_id": "santa-marta"},
        headers={"X-Reports-Token": "secreto"},
    )
    assert telegram.status_code == 201
    assert telegram.json()["message"] == web.json()["message"]
    assert telegram.json()["report"]["source"] == "telegram"
    # A supplied but invalid bot token must never fall back to public web access.
    assert (
        client.post(
            "/api/reports",
            files={"photo": ("foto.jpg", _jpeg(), "image/jpeg")},
            data={"barrio_id": "santa-marta"},
            headers={"X-Reports-Token": "incorrecto"},
        ).status_code
        == 401
    )
    # Bot requests do not consume the public IP quota; web requests still do.
    assert [_post_report(client).status_code for _ in range(5)] == [201, 201, 201, 201, 429]


def test_runtime_reports_use_persistent_directory(
    data_dir: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    state = tmp_path / "state"
    monkeypatch.setenv("VIGIA_STATE_DIR", str(state))
    client, _ = _make_client(data_dir)
    assert _post_report(client).status_code == 201
    assert (state / "reports" / "reports.sqlite3").is_file()
    assert list((state / "reports" / "photos").glob("*.jpg"))
    assert not (data_dir / "reports").exists()


def test_web_opt_in_env_does_not_change_secure_default(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("VIGIA_WEB_REPORTS_ENABLED", "false")
    assert Settings.from_env().web_reports_enabled is False
    monkeypatch.setenv("VIGIA_WEB_REPORTS_ENABLED", "true")
    assert Settings.from_env().web_reports_enabled is True
