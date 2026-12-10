"""Risk per grid cell: susceptibility (fixed) combined with the rainfall trigger.

Recent citizen reports adjust the map (option B): the reported cell is marked as an event
and cells within `NEIGHBOUR_RADIUS_M` go up one level, for `REPORT_TTL`.
"""

import json
import threading
from collections.abc import Sequence
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Protocol

import numpy as np
import pandas as pd
import xgboost as xgb
from shapely.geometry import Point, shape

from vigia.api.forecast import RainSeries
from vigia.api.reports import NEIGHBOUR_RADIUS_M, Report, raise_level
from vigia.geo import to_metric
from vigia.models.risk import LEVELS, Level, combine, level_from_thresholds
from vigia.models.trigger import FEATURES as TRIGGER_FEATURES
from vigia.models.trigger import WINDOW_DAYS, rain_features

FEMININE = {"bajo": "baja", "medio": "media", "alto": "alta"}
MAX_EXTRA_RAIN_MM = 300.0
MAX_MONTH_RAIN_MM = 600.0
MAX_LOCATION_DISTANCE_M = 150.0
ANTECEDENT_DAYS = {"rain_prev_3d_mm": 3, "rain_prev_7d_mm": 7, "rain_prev_15d_mm": 15}
TRIGGER_LABELS = {
    "rain_window_mm": "lluvia de los próximos 3 días",
    "rain_window_max_mm": "día más lluvioso de la ventana",
    "rain_prev_3d_mm": "lluvia de los 3 días anteriores",
    "rain_prev_7d_mm": "lluvia de la semana anterior",
    "rain_prev_15d_mm": "lluvia de los 15 días anteriores",
    "rain_prev_30d_mm": "lluvia del mes anterior",
    "month_sin": "temporada del año",
    "month_cos": "temporada del año",
}


class RainProvider(Protocol):
    def get(self) -> RainSeries: ...


@dataclass(frozen=True)
class Scenario:
    extra_rain_mm: float = 0.0
    month_rain_mm: float | None = None


class ScenarioState:
    """The scenario shown on the map, shared so reports are compared with what people see."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._scenario = Scenario()

    def get(self) -> Scenario:
        with self._lock:
            return self._scenario

    def set(self, scenario: Scenario) -> Scenario:
        if not 0 <= scenario.extra_rain_mm <= MAX_EXTRA_RAIN_MM:
            raise ValueError("extra_rain_mm out of range")
        if (
            scenario.month_rain_mm is not None
            and not 0 <= scenario.month_rain_mm <= MAX_MONTH_RAIN_MM
        ):
            raise ValueError("month_rain_mm out of range")
        with self._lock:
            self._scenario = scenario
        return scenario


class OutsideDemoAreaError(ValueError):
    pass


@dataclass(frozen=True)
class Trigger:
    features: dict[str, float]
    index: float
    level: Level
    factors: list[dict[str, Any]]
    rainfall_level: Level | None
    rainfall_drives_level: bool


def trigger_features(
    series: RainSeries,
    extra_rain_mm: float,
    month_rain_mm: float | None = None,
    simulated_now_mm: float = 0.0,
) -> dict[str, float]:
    """Features for today.

    `extra_rain_mm` is added to the forecast, spread evenly over the 3-day window.
    `month_rain_mm`, when given, replaces the observed rainfall of the previous 30 days,
    spread evenly over those days (so the previous 7 days get 7/30 of it, and so on).
    """
    if not 0 <= extra_rain_mm <= MAX_EXTRA_RAIN_MM:
        raise ValueError(f"extra_rain_mm must be between 0 and {MAX_EXTRA_RAIN_MM}")
    if month_rain_mm is not None and not 0 <= month_rain_mm <= MAX_MONTH_RAIN_MM:
        raise ValueError(f"month_rain_mm must be between 0 and {MAX_MONTH_RAIN_MM}")
    if not 0 <= simulated_now_mm <= MAX_EXTRA_RAIN_MM:
        raise ValueError(f"simulated_now_mm must be between 0 and {MAX_EXTRA_RAIN_MM}")
    precipitation = series.precipitation_mm.copy()
    if simulated_now_mm:
        precipitation[series.dates.index(series.today)] += simulated_now_mm
    daily = pd.DataFrame({"date": pd.to_datetime(series.dates), "precipitation_mm": precipitation})
    table = rain_features(daily).set_index("date")
    row = table.loc[pd.Timestamp(series.today), list(TRIGGER_FEATURES)].to_numpy(dtype=float)
    features = dict(zip(TRIGGER_FEATURES, (float(v) for v in row), strict=True))
    if any(np.isnan(v) for v in features.values()):
        raise ValueError("Not enough rainfall history to compute today's features")
    features["rain_window_mm"] += extra_rain_mm
    features["rain_window_max_mm"] += extra_rain_mm / WINDOW_DAYS
    if month_rain_mm is not None:
        features["rain_prev_30d_mm"] = month_rain_mm
        for name, days in ANTECEDENT_DAYS.items():
            features[name] = month_rain_mm * days / 30
    return features


class RiskService:
    def __init__(self, data_dir: Path, forecast: RainProvider) -> None:
        demo_dir = data_dir / "demo"
        self.cells: dict[str, Any] = json.loads(
            (demo_dir / "cells.geojson").read_text(encoding="utf-8")
        )
        self.barrios: dict[str, Any] = json.loads(
            (demo_dir / "barrios.geojson").read_text(encoding="utf-8")
        )
        self._cells_by_id = {f["properties"]["cell_id"]: f for f in self.cells["features"]}
        self._centroids = {
            cell_id: to_metric(shape(f["geometry"]).centroid)
            for cell_id, f in self._cells_by_id.items()
        }
        self._neighbours = {
            cell_id: [
                other
                for other, point in self._centroids.items()
                if other != cell_id and centroid.distance(point) <= NEIGHBOUR_RADIUS_M
            ]
            for cell_id, centroid in self._centroids.items()
        }
        self.barrio_names = {
            b["properties"]["barrio_id"]: b["properties"]["name"] for b in self.barrios["features"]
        }
        self._barrio_reference_cell = {
            barrio_id: self._nearest_cell(Point(*barrio["properties"]["seed"]), barrio_id)
            for barrio_id, barrio in (
                (b["properties"]["barrio_id"], b) for b in self.barrios["features"]
            )
        }
        report = json.loads((data_dir / "models" / "trigger_report.json").read_text())
        self.thresholds = report["level_thresholds"]
        baseline = report.get("models", {}).get("baseline_rain_window")
        self.rainfall_thresholds: tuple[float, float] | None = (
            (
                baseline["test_at_medium_or_above"]["threshold"],
                baseline["test_at_high"]["threshold"],
            )
            if baseline
            else None
        )
        model = xgb.XGBClassifier()
        model.load_model(data_dir / "models" / "trigger_xgb.json")
        self._booster = model.get_booster()
        self._forecast = forecast

    def _nearest_cell(self, point_lonlat: Point, barrio_id: str | None = None) -> str:
        target = to_metric(point_lonlat)
        candidates = [
            cell_id
            for cell_id, f in self._cells_by_id.items()
            if barrio_id is None or f["properties"]["barrio_id"] == barrio_id
        ]
        if not candidates:
            raise KeyError(barrio_id)
        return str(min(candidates, key=lambda c: self._centroids[c].distance(target)))

    def locate(
        self, barrio_id: str | None, lat: float | None, lon: float | None
    ) -> tuple[str, str]:
        """(barrio_id, cell_id) for a report given a barrio or a position."""
        if lat is not None and lon is not None:
            cell_id = self._nearest_cell(Point(lon, lat))
            distance = self._centroids[cell_id].distance(to_metric(Point(lon, lat)))
            if distance > MAX_LOCATION_DISTANCE_M:
                raise OutsideDemoAreaError("La ubicación está fuera de los barrios de la demo")
            return self._cells_by_id[cell_id]["properties"]["barrio_id"], cell_id
        if barrio_id is not None and barrio_id in self._barrio_reference_cell:
            return barrio_id, self._barrio_reference_cell[barrio_id]
        raise OutsideDemoAreaError("Barrio desconocido")

    def trigger(
        self,
        extra_rain_mm: float = 0.0,
        month_rain_mm: float | None = None,
        simulated_now_mm: float = 0.0,
    ) -> tuple[Trigger, RainSeries]:
        series = self._forecast.get()
        features = trigger_features(series, extra_rain_mm, month_rain_mm, simulated_now_mm)
        matrix = xgb.DMatrix(np.array([[features[n] for n in TRIGGER_FEATURES]]))
        index = float(self._booster.predict(matrix)[0])
        contributions = self._booster.predict(matrix, pred_contribs=True)[0][:-1]
        merged: dict[str, float] = {}
        for name, value in zip(TRIGGER_FEATURES, contributions, strict=True):
            merged[TRIGGER_LABELS[name]] = merged.get(TRIGGER_LABELS[name], 0.0) + float(value)
        factors = [
            {"factor": label, "contribution": round(value, 3)}
            for label, value in sorted(merged.items(), key=lambda i: abs(i[1]), reverse=True)[:3]
        ]
        level = level_from_thresholds(index, self.thresholds["medium"], self.thresholds["high"])
        short = series.short_forecast
        recent_and_next = (short.current_mm or 0.0) + (short.next_24h_mm or 0.0) if short else 0.0
        rainfall_input = recent_and_next + simulated_now_mm
        if extra_rain_mm or month_rain_mm is not None:
            rainfall_input = max(rainfall_input, features["rain_window_mm"])
        rainfall_level = (
            level_from_thresholds(rainfall_input, *self.rainfall_thresholds)
            if self.rainfall_thresholds
            else None
        )
        rainfall_drives_level = rainfall_level is not None and LEVELS.index(
            rainfall_level
        ) > LEVELS.index(level)
        if rainfall_drives_level and rainfall_level is not None:
            level = rainfall_level
        return Trigger(
            features, round(index, 4), level, factors, rainfall_level, rainfall_drives_level
        ), series

    def predicted_level(self, cell_id: str, scenario: Scenario) -> Level:
        """Model risk for a cell, before any report adjustment."""
        trigger, _ = self.trigger(scenario.extra_rain_mm, scenario.month_rain_mm)
        return combine(
            self._cells_by_id[cell_id]["properties"]["susceptibility_level"], trigger.level
        )

    def report_effects(self, reports: Sequence[Report]) -> tuple[set[str], set[str]]:
        """Cells marked as events and cells raised one level by a nearby event."""
        events = {r.cell_id for r in reports if r.marks_map and r.cell_id in self._cells_by_id}
        raised = {n for cell_id in events for n in self._neighbours[cell_id]} - events
        return events, raised

    def risk(
        self,
        extra_rain_mm: float = 0.0,
        month_rain_mm: float | None = None,
        reports: Sequence[Report] = (),
        *,
        simulated_now_mm: float = 0.0,
    ) -> dict[str, Any]:
        trigger, series = self.trigger(extra_rain_mm, month_rain_mm, simulated_now_mm)
        events, raised = self.report_effects(reports)
        features = []
        summary: dict[str, dict[str, int]] = {}
        for cell in self.cells["features"]:
            props = cell["properties"]
            model_level = combine(props["susceptibility_level"], trigger.level)
            cell_id = props["cell_id"]
            if cell_id in events:
                risk: Level = "alto"
            elif cell_id in raised:
                risk = raise_level(model_level)
            else:
                risk = model_level
            counts = summary.setdefault(props["barrio_id"], {"bajo": 0, "medio": 0, "alto": 0})
            counts[risk] += 1
            features.append(
                {
                    "type": "Feature",
                    "geometry": cell["geometry"],
                    "properties": {
                        "cell_id": cell_id,
                        "barrio_id": props["barrio_id"],
                        "susceptibility_level": props["susceptibility_level"],
                        "model_level": model_level,
                        "risk_level": risk,
                        "reported_event": cell_id in events,
                        "raised_by_report": cell_id in raised,
                    },
                }
            )
        return {
            "today": series.today.isoformat(),
            "rain_source": series.source,
            "rain_fetched_at": series.fetched_at,
            "weather_24h": asdict(series.short_forecast) if series.short_forecast else None,
            "simulated_now_mm": simulated_now_mm,
            "extra_rain_mm": extra_rain_mm,
            "month_rain_mm": month_rain_mm,
            "rain": {k: round(v, 1) for k, v in trigger.features.items() if k.endswith("_mm")},
            "trigger": {
                "index": trigger.index,
                "level": trigger.level,
                "factors": trigger.factors,
                "rainfall_level": trigger.rainfall_level,
                "rainfall_drives_level": trigger.rainfall_drives_level,
            },
            "summary": summary,
            "cells": {"type": "FeatureCollection", "features": features},
        }

    def explain(
        self,
        cell_id: str,
        extra_rain_mm: float = 0.0,
        month_rain_mm: float | None = None,
        reports: Sequence[Report] = (),
        *,
        simulated_now_mm: float = 0.0,
    ) -> dict[str, Any]:
        cell = self._cells_by_id.get(cell_id)
        if cell is None:
            raise KeyError(cell_id)
        props = cell["properties"]
        trigger, _ = self.trigger(extra_rain_mm, month_rain_mm, simulated_now_mm)
        model_level = combine(props["susceptibility_level"], trigger.level)
        events, raised = self.report_effects(reports)
        terrain = props["terrain_factors"]
        terrain_text = " y ".join(
            f"{f['factor']} ({f['value']})" if f["value"] else f["factor"] for f in terrain[:2]
        )
        rain = trigger.features
        if cell_id in events:
            risk: Level = "alto"
            report_text = " Hay un evento reportado por la comunidad en esta cuadra."
        elif cell_id in raised:
            risk = raise_level(model_level)
            report_text = (
                f" El modelo dice {model_level}, pero sube a {risk} por un evento "
                "reportado a menos de 200 m."
            )
        else:
            risk = model_level
            report_text = ""
        rainfall_note = (
            " La lluvia supera el umbral de acumulación de referencia."
            if trigger.rainfall_drives_level
            else ""
        )
        sentence = (
            f"Riesgo {risk}. Lluvia: nivel {trigger.level}, con {rain['rain_window_mm']:.0f} mm "
            f"en los próximos 3 días y {rain['rain_prev_30d_mm']:.0f} mm el mes anterior. "
            f"Terreno: susceptibilidad {FEMININE[props['susceptibility_level']]}, "
            f"sobre todo por {terrain_text}.{rainfall_note}{report_text}"
        )
        return {
            "cell_id": cell_id,
            "barrio": self.barrio_names[props["barrio_id"]],
            "risk_level": risk,
            "model_level": model_level,
            "susceptibility_level": props["susceptibility_level"],
            "trigger_level": trigger.level,
            "reported_event": cell_id in events,
            "raised_by_report": cell_id in raised,
            "slope_deg": props["slope_deg"],
            "elevation_m": props["elevation_m"],
            "terrain_factors": terrain,
            "rain_factors": trigger.factors,
            "explanation": sentence,
        }
