"""Terrain features sampled from Copernicus DEM tiles, one tile at a time to bound memory."""

from collections.abc import Sequence
from pathlib import Path

import numpy as np
import numpy.typing as npt
import pandas as pd
import rasterio
from scipy.ndimage import maximum_filter, minimum_filter, uniform_filter

from vigia.pipeline.terrain import METRES_PER_DEGREE_LAT, METRES_PER_DEGREE_LON_EQUATOR

FEATURES = ("elevation_m", "slope_deg", "relief_m", "curvature", "aspect_sin", "aspect_cos")
RELIEF_WINDOW_PX = 5  # about 150 m with 30 m pixels

FloatArray = npt.NDArray[np.float64]


def derived_rasters(
    elevation: FloatArray, res_deg: float, row_lats: FloatArray
) -> dict[str, FloatArray]:
    dy = res_deg * METRES_PER_DEGREE_LAT
    dx = res_deg * METRES_PER_DEGREE_LON_EQUATOR * np.cos(np.radians(row_lats))[:, np.newaxis]
    dz_north = -np.gradient(elevation, axis=0) / dy  # rows run north to south
    dz_east = np.gradient(elevation, axis=1) / dx
    slope = np.degrees(np.arctan(np.hypot(dz_east, dz_north)))
    aspect = np.arctan2(-dz_east, -dz_north)  # direction the slope faces, 0 = north
    smoothed = uniform_filter(elevation, size=3)
    return {
        "elevation_m": elevation,
        "slope_deg": slope,
        "relief_m": maximum_filter(elevation, RELIEF_WINDOW_PX)
        - minimum_filter(elevation, RELIEF_WINDOW_PX),
        "curvature": uniform_filter(elevation, size=RELIEF_WINDOW_PX) - smoothed,
        "aspect_sin": np.sin(aspect),
        "aspect_cos": np.cos(aspect),
    }


def sample_features(
    tile_paths: Sequence[Path], lons: Sequence[float], lats: Sequence[float]
) -> pd.DataFrame:
    """Terrain features at each (lon, lat); rows outside every tile come back as NaN."""
    lon_array = np.asarray(lons, dtype=float)
    lat_array = np.asarray(lats, dtype=float)
    result = pd.DataFrame(np.nan, index=range(len(lon_array)), columns=list(FEATURES))
    for path in tile_paths:
        with rasterio.open(path) as source:
            left, bottom, right, top = source.bounds
            inside = (
                (lon_array >= left)
                & (lon_array < right)
                & (lat_array > bottom)
                & (lat_array <= top)
            )
            if not inside.any():
                continue
            elevation = source.read(1).astype(np.float64)
            if source.nodata is not None:
                elevation[elevation == source.nodata] = np.nan
            transform = source.transform
            rows_idx, cols_idx = rasterio.transform.rowcol(
                transform, lon_array[inside], lat_array[inside]
            )
        rows = np.clip(np.asarray(rows_idx), 0, elevation.shape[0] - 1)
        cols = np.clip(np.asarray(cols_idx), 0, elevation.shape[1] - 1)
        row_lats = transform.f + (np.arange(elevation.shape[0]) + 0.5) * transform.e
        rasters = derived_rasters(elevation, abs(transform.a), row_lats)
        positions = np.flatnonzero(inside)
        for name, raster in rasters.items():
            result.loc[result.index[positions], name] = raster[rows, cols]
    return result
