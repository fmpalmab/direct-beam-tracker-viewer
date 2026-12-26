"""Lightweight spherical astronomy for CHARTS live Alt-Az all-sky projection.

Pure NumPy implementation (no heavy Astropy runtime requirement in the viewer) accurate to
< 0.05 deg for GMST/LST, RA/Dec -> Alt/Az, Solar position, and Galactic plane track.
"""

from __future__ import annotations

import math
import time
from typing import Any

import numpy as np


def julian_date_from_unix(unix_s: float) -> float:
    return unix_s / 86400.0 + 2440587.5


def lst_deg_at(unix_s: float, lon_deg: float) -> float:
    """Apparent Greenwich + local sidereal time in degrees [0, 360)."""
    jd = julian_date_from_unix(unix_s)
    d = jd - 2451545.0
    gmst = (280.46061837 + 360.98564736629 * d) % 360.0
    return (gmst + lon_deg) % 360.0


def radec_to_altaz(
    ra_deg: float,
    dec_deg: float,
    *,
    lst_deg: float,
    lat_deg: float,
) -> tuple[float, float]:
    """Convert equatorial (RA, Dec) in degrees to horizontal (Alt, Az) in degrees (Az N=0, E=90)."""
    ha = math.radians((lst_deg - ra_deg) % 360.0)
    dec = math.radians(dec_deg)
    lat = math.radians(lat_deg)

    sin_alt = math.sin(dec) * math.sin(lat) + math.cos(dec) * math.cos(lat) * math.cos(ha)
    sin_alt = max(-1.0, min(1.0, sin_alt))
    alt = math.asin(sin_alt)

    cos_alt = max(1e-12, math.cos(alt))
    sin_az = -math.cos(dec) * math.sin(ha) / cos_alt
    cos_az = (math.sin(dec) - math.sin(alt) * math.sin(lat)) / (cos_alt * max(1e-12, math.cos(lat)))
    az = math.degrees(math.atan2(sin_az, cos_az)) % 360.0
    return math.degrees(alt), az


def sun_radec_deg(unix_s: float) -> tuple[float, float]:
    """Low-precision Solar RA/Dec accurate to ~0.01 deg (USNO Astronomical Almanac)."""
    d = julian_date_from_unix(unix_s) - 2451545.0
    g = math.radians((357.529 + 0.98560028 * d) % 360.0)
    q = (280.459 + 0.98564736 * d) % 360.0
    lam = math.radians((q + 1.915 * math.sin(g) + 0.020 * math.sin(2.0 * g)) % 360.0)
    eps = math.radians(23.439 - 0.00000036 * d)
    ra = math.degrees(math.atan2(math.cos(eps) * math.sin(lam), math.cos(lam))) % 360.0
    dec = math.degrees(math.asin(max(-1.0, min(1.0, math.sin(eps) * math.sin(lam)))))
    return ra, dec


def galactic_plane_altaz(
    *,
    lst_deg: float,
    lat_deg: float,
    n_points: int = 72,
) -> list[dict[str, float]]:
    """Compute Galactic plane (b = 0 deg, l = 0..360 deg) Alt/Az curve for sky map overlay."""
    # J2000 Galactic North Pole (RA=192.85948 deg, Dec=+27.12825 deg, l_NCP=122.93192 deg)
    ra_gp = math.radians(192.85948)
    dec_gp = math.radians(27.12825)
    l_ncp = math.radians(122.93192)

    pts: list[dict[str, float]] = []
    for l_deg in np.linspace(0.0, 360.0, n_points, endpoint=False):
        l_rad = math.radians(float(l_deg))
        # b = 0 -> sin(b)=0, cos(b)=1
        sin_dec = math.cos(dec_gp) * math.cos(l_ncp - l_rad)
        dec = math.degrees(math.asin(max(-1.0, min(1.0, sin_dec))))
        y = math.sin(l_ncp - l_rad)
        x = -math.sin(dec_gp) * math.cos(l_ncp - l_rad)
        ra = (math.degrees(ra_gp + math.atan2(y, x))) % 360.0
        alt, az = radec_to_altaz(ra, dec, lst_deg=lst_deg, lat_deg=lat_deg)
        pts.append({"l_deg": round(float(l_deg), 1), "alt_deg": round(alt, 2), "az_deg": round(az, 2)})
    return pts


def compute_sky_snapshot(
    beams: list[dict[str, Any]],
    *,
    lat_deg: float,
    lon_deg: float,
    unix_s: float | None = None,
) -> dict[str, Any]:
    """Attach live Alt/Az coordinates to all active beams plus Sun & Galactic plane."""
    now_s = time.time() if unix_s is None else float(unix_s)
    lst = lst_deg_at(now_s, lon_deg)
    sun_ra, sun_dec = sun_radec_deg(now_s)
    sun_alt, sun_az = radec_to_altaz(sun_ra, sun_dec, lst_deg=lst, lat_deg=lat_deg)

    enriched: list[dict[str, Any]] = []
    for b in beams:
        item = dict(b)
        ra = item.get("ra_deg")
        dec = item.get("dec_deg")
        if ra is not None and dec is not None:
            alt, az = radec_to_altaz(float(ra), float(dec), lst_deg=lst, lat_deg=lat_deg)
            item["alt_deg"] = round(alt, 2)
            item["az_deg"] = round(az, 2)
        elif "az_deg" not in item:
            item["az_deg"] = float((int(item.get("beam_id", 0)) * 45) % 360)
        enriched.append(item)

    return {
        "unix_s": now_s,
        "lst_deg": round(lst, 3),
        "lst_hours": round(lst / 15.0, 4),
        "sun": {
            "ra_deg": round(sun_ra, 3),
            "dec_deg": round(sun_dec, 3),
            "alt_deg": round(sun_alt, 2),
            "az_deg": round(sun_az, 2),
        },
        "galactic_plane": galactic_plane_altaz(lst_deg=lst, lat_deg=lat_deg),
        "beams": enriched,
    }
