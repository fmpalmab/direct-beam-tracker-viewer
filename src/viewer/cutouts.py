"""Lightweight NumPy readers for candidate cutout ``.npz`` and pulsar ``*_fold.npz`` files.

Never duplicates ``charts-utils`` scientific algorithms — simply loads pre-computed arrays and
downsamples 2D dynamic spectra / waterfalls for fast Canvas2D rendering in the browser.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np

# Hard safety caps so malformed/huge .npz files can never spike viewer RSS inside MemoryMax=1G.
MAX_NPZ_BYTES = 128 * 1024 * 1024  # 128 MiB on disk
MAX_BOWTIE_CHANNELS = 256
MAX_BOWTIE_TIME_BINS = 1024


def _downsample_2d(arr: np.ndarray, max_rows: int = 96, max_cols: int = 256) -> list[list[float]]:
    a = np.asarray(arr, dtype=np.float32)
    if a.ndim != 2 or a.size == 0:
        return []
    r, c = a.shape
    r_step = max(1, int(np.ceil(r / max_rows)))
    c_step = max(1, int(np.ceil(c / max_cols)))
    # Block-mean downsampling to preserve S/N visually
    r_use = (r // r_step) * r_step
    c_use = (c // c_step) * c_step
    if r_use > 0 and c_use > 0:
        sub = a[:r_use, :c_use].reshape(r_use // r_step, r_step, c_use // c_step, c_step)
        out = np.nanmean(sub, axis=(1, 3))
    else:
        out = a[::r_step, ::c_step]
    out = np.nan_to_num(out, nan=0.0, posinf=0.0, neginf=0.0)
    return [[round(float(v), 3) for v in row] for row in out]


def load_candidate_cutout(cutout_path: str | Path | None) -> dict[str, Any] | None:
    """Load dedispersed dynamic spectrum, pulse profile, DM curve, and optional veto series."""
    if not cutout_path:
        return None
    p = Path(cutout_path)
    if not p.is_file():
        return None
    try:
        if p.stat().st_size > MAX_NPZ_BYTES:
            return None
        with np.load(p, allow_pickle=False) as d:
            dyn = np.asarray(d["dyn_spec"], dtype=np.float32) if "dyn_spec" in d.files else None
            freqs = np.asarray(d["freqs_mhz"], dtype=np.float64) if "freqs_mhz" in d.files else np.array([])
            times = np.asarray(d["times_rel_s"], dtype=np.float64) if "times_rel_s" in d.files else np.array([])

            profile: list[float] = []
            if dyn is not None and dyn.ndim == 2 and dyn.shape[0] > 0:
                prof_arr = np.nanmean(dyn, axis=0)
                med = float(np.nanmedian(prof_arr))
                mad = float(1.4826 * np.nanmedian(np.abs(prof_arr - med))) or 1.0
                prof_z = np.nan_to_num((prof_arr - med) / mad, nan=0.0)
                profile = [round(float(v), 3) for v in prof_z]

            # Build DM-vs-time bowtie directly from the dedispersed cutout by re-dispersing small delta-DM steps
            bowtie: list[list[float]] = []
            bowtie_dms: list[float] = []
            if dyn is not None and dyn.ndim == 2 and freqs.size == dyn.shape[0] and times.size == dyn.shape[1] and times.size >= 16:
                dt_s = float(np.median(np.diff(times)))
                if dt_s > 0 and freqs.size >= 4:
                    f_ref = float(np.max(freqs))
                    base_dm = float(d["dm"]) if "dm" in d.files else 0.0
                    delta_dms = np.linspace(-6.0, 6.0, 25)
                    ch_stride = max(1, int(np.ceil(dyn.shape[0] / MAX_BOWTIE_CHANNELS)))
                    t_stride = max(1, int(np.ceil(dyn.shape[1] / MAX_BOWTIE_TIME_BINS)))
                    bowtie_dyn = np.nan_to_num(dyn[::ch_stride, ::t_stride], nan=0.0)
                    bowtie_freqs = freqs[::ch_stride]
                    dt_b = dt_s * t_stride
                    n_t = bowtie_dyn.shape[1]
                    k_dm = 4148.808
                    inv_df = 1.0 / (bowtie_freqs**2) - 1.0 / (f_ref**2)
                    for ddm in delta_dms:
                        shifts = np.rint((k_dm * float(ddm) * inv_df) / dt_b).astype(np.int64)
                        acc = np.zeros(n_t, dtype=np.float64)
                        for ci in range(bowtie_dyn.shape[0]):
                            acc += np.roll(bowtie_dyn[ci], -int(shifts[ci]))
                        acc /= np.sqrt(float(bowtie_dyn.shape[0]))
                        bowtie.append([round(float(v), 2) for v in acc[:: max(1, n_t // 128)]])
                        bowtie_dms.append(round(base_dm + float(ddm), 2))

            veto_series: list[float] = []
            if "veto_ts" in d.files:
                veto_series = [round(float(v), 3) for v in np.asarray(d["veto_ts"], dtype=np.float32).ravel()]
            elif "veto_dyn_spec" in d.files:
                vd = np.asarray(d["veto_dyn_spec"], dtype=np.float32)
                veto_series = [round(float(v), 3) for v in np.nanmean(vd, axis=0)]

            dm0_series: list[float] = []
            if "dm0_ts" in d.files:
                dm0_series = [round(float(v), 3) for v in np.asarray(d["dm0_ts"], dtype=np.float32).ravel()]

            return {
                "path": str(p),
                "dyn_spec": _downsample_2d(dyn, max_rows=96, max_cols=220) if dyn is not None else [],
                "freq_min_mhz": round(float(np.min(freqs)), 2) if freqs.size else 300.0,
                "freq_max_mhz": round(float(np.max(freqs)), 2) if freqs.size else 489.15,
                "times_ms": [round(float(t * 1e3), 2) for t in times],
                "time_min_ms": round(float(np.min(times) * 1e3), 2) if times.size else -100.0,
                "time_max_ms": round(float(np.max(times) * 1e3), 2) if times.size else 100.0,
                "profile": profile,
                "veto_series": veto_series,
                "dm0_series": dm0_series,
                "bowtie": bowtie,
                "bowtie_dms": bowtie_dms,
            }
    except Exception:
        return None


def load_fold_diagnostics(fold_npz_path: str | Path | None) -> dict[str, Any] | None:
    """Load folded pulse profile, frequency waterfall, and DM curve from ``*_fold.npz``."""
    if not fold_npz_path:
        return None
    p = Path(fold_npz_path)
    if not p.is_file():
        return None
    try:
        if p.stat().st_size > MAX_NPZ_BYTES:
            return None
        with np.load(p, allow_pickle=False) as d:
            prof = np.asarray(d["coherent_profile"], dtype=np.float32) if "coherent_profile" in d.files else np.array([])
            wf = np.asarray(d["coherent_waterfall"], dtype=np.float32) if "coherent_waterfall" in d.files else None
            twf = np.asarray(d["coherent_time_waterfall"], dtype=np.float32) if "coherent_time_waterfall" in d.files else None
            dms = np.asarray(d["trial_dms"], dtype=np.float64) if "trial_dms" in d.files else np.array([])
            dm_sn = np.asarray(d["coherent_snr_vs_dm"], dtype=np.float32) if "coherent_snr_vs_dm" in d.files else np.array([])
            freqs = np.asarray(d["sub_centre_mhz"], dtype=np.float64) if "sub_centre_mhz" in d.files else np.array([])
            return {
                "path": str(p),
                "profile": [round(float(v), 4) for v in np.nan_to_num(prof, nan=0.0)],
                "waterfall": _downsample_2d(wf, max_rows=64, max_cols=128) if wf is not None else [],
                "time_waterfall": _downsample_2d(twf, max_rows=48, max_cols=128) if twf is not None else [],
                "freq_min_mhz": round(float(np.min(freqs)), 2) if freqs.size else 300.0,
                "freq_max_mhz": round(float(np.max(freqs)), 2) if freqs.size else 489.15,
                "trial_dms": [round(float(x), 3) for x in dms],
                "snr_vs_dm": [round(float(x), 3) for x in np.nan_to_num(dm_sn, nan=0.0)],
            }
    except Exception:
        return None
