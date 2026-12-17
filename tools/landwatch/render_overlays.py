#!/usr/bin/env python3
"""Render the LandWatch PNG overlays from the county GeoTIFFs.

Inputs (local build products, Dec 10, 2026; not shipped):
  ~/workspace/cape-embeddings/landwatch/county/land_character_2025.tif
  ~/workspace/cape-embeddings/landwatch/county/change_2017_2025.tif
  ~/workspace/cape-embeddings/landwatch/county/legend.json

Outputs (committed, shipped with the layers):
  src/layers/landWatch/assets/land-character-2025.png
  src/layers/landWatch/assets/land-change-2017-2025.png

Both rasters share one grid: EPSG:32618 (UTM 18N), 4337x5557 px at
10 m/px, window x 491320-534690, y 4305680-4361250. The county files are
stored north-up (negative y scale in the GeoTIFF transform, verified
against the transform before rendering); if a future raster arrives
south-up (positive y scale) its rows are flipped so the PNG is always
north-up for Cesium's SingleTileImageryProvider.

Run with the landwatch build venv:
  ~/workspace/cape-embeddings/build-venv/bin/python tools/landwatch/render_overlays.py
"""
import json
from pathlib import Path

import numpy as np
import rasterio
from PIL import Image
from pyproj import Transformer

SRC = Path.home() / "workspace/cape-embeddings/landwatch/county"
OUT = Path(__file__).resolve().parents[2] / "src/layers/landWatch/assets"
DOWNSAMPLE = 2  # 10 m/px -> 20 m/px, 2169x2779 px


def load(path):
    with rasterio.open(path) as ds:
        data = ds.read(1)
        transform = ds.transform
        crs = ds.crs
    # North-up storage has a negative y scale; flip south-up rasters.
    if transform.e > 0:
        data = data[::-1, :]
    return data, transform, crs


def rectangle(transform, width, height, crs):
    """EPSG:4326 bounding rectangle [west, south, east, north] of the grid."""
    t = Transformer.from_crs(crs, "EPSG:4326", always_xy=True)
    corners = [
        transform * (0, 0),
        transform * (width, 0),
        transform * (0, height),
        transform * (width, height),
    ]
    lons, lats = zip(*(t.transform(x, y) for x, y in corners))
    return [min(lons), min(lats), max(lons), max(lats)]


def block_reduce(data, factor, mode):
    h, w = data.shape
    h2, w2 = h // factor, w // factor
    blocks = data[: h2 * factor, : w2 * factor].reshape(h2, factor, w2, factor)
    if mode == "nearest":
        return blocks[:, 0, :, 0]
    # mean of valid (non-nodata) samples; nodata is -1
    valid = blocks != -1
    summed = np.where(valid, blocks, 0).sum(axis=(1, 3))
    count = valid.sum(axis=(1, 3))
    return np.where(count > 0, summed / np.maximum(count, 1), -1)


def hex_rgb(value):
    value = value.lstrip("#")
    return tuple(int(value[i : i + 2], 16) for i in (0, 2, 4))


def render_character():
    legend = json.loads((SRC / "legend.json").read_text())
    data, transform, crs = load(SRC / "land_character_2025.tif")
    rect = rectangle(transform, data.shape[1], data.shape[0], crs)
    small = block_reduce(data, DOWNSAMPLE, "nearest")
    rgba = np.zeros((*small.shape, 4), dtype=np.uint8)
    for key, (_name, color) in legend.items():
        mask = small == int(key)
        rgba[mask, :3] = hex_rgb(color)
        rgba[mask, 3] = 255
    img = Image.fromarray(rgba, "RGBA")
    # Palette-quantize: only 11 colours (10 classes + transparent).
    pal = img.quantize(colors=256, method=Image.Quantize.FASTOCTREE)
    out = OUT / "land-character-2025.png"
    pal.save(out, optimize=True)
    return out, rect, img.size


def ramp(values):
    """Cosine distance -> RGBA: clear <=0.05, yellow->orange->red >=0.30."""
    rgba = np.zeros((*values.shape, 4), dtype=np.uint8)
    valid = values != -1
    v = np.where(valid, values, 0)
    t = np.clip((v - 0.05) / (0.30 - 0.05), 0, 1)
    # yellow (255,255,0) -> orange (255,127,0) -> red (255,0,0)
    green = np.where(t < 0.5, 255 - 256 * t, 254 - 254 * (t - 0.5) * 2)
    rgba[..., 0] = 255
    rgba[..., 1] = np.clip(green, 0, 255).astype(np.uint8)
    rgba[..., 2] = 0
    rgba[..., 3] = np.where(valid & (v > 0.05), 60 + 170 * t, 0).astype(np.uint8)
    return rgba


def render_change():
    data, transform, crs = load(SRC / "change_2017_2025.tif")
    rect = rectangle(transform, data.shape[1], data.shape[0], crs)
    small = block_reduce(data.astype(np.float64), DOWNSAMPLE, "mean")
    img = Image.fromarray(ramp(small.astype(np.float32)), "RGBA")
    out = OUT / "land-change-2017-2025.png"
    img.save(out, optimize=True)
    return out, rect, img.size


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    for render in (render_character, render_change):
        path, rect, size = render()
        print(f"{path.name}: {size[0]}x{size[1]} px, {path.stat().st_size} bytes")
        print(f"  rectangle [west, south, east, north] = {rect}")
