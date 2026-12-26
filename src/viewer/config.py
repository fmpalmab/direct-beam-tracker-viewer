"""Configuration and CPU-isolation helpers for the CHARTS Observatory & Vetting Portal."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path


def parse_cpu_list(spec: str) -> tuple[int, ...]:
    """Parse a Linux CPU list like ``'10-15,26-31'`` into sorted unique CPU IDs."""
    cpus: set[int] = set()
    for part in str(spec or "").split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            lo_s, hi_s = part.split("-", 1)
            lo, hi = int(lo_s), int(hi_s)
            for c in range(min(lo, hi), max(lo, hi) + 1):
                if c >= 0:
                    cpus.add(c)
        else:
            c = int(part)
            if c >= 0:
                cpus.add(c)
    return tuple(sorted(cpus))


def pin_process_off_dpdk(cpus: tuple[int, ...]) -> tuple[int, ...]:
    """Pin the viewer process strictly to non-DPDK CPUs (best-effort on Linux)."""
    if not cpus or not hasattr(os, "sched_setaffinity"):
        return ()
    try:
        avail = os.sched_getaffinity(0)
        valid = sorted(set(cpus) & set(avail))
        if valid:
            os.sched_setaffinity(0, set(valid))
            return tuple(valid)
    except OSError:
        pass
    return ()


@dataclass(frozen=True)
class ViewerConfig:
    """Runtime settings for the unified CHARTS multi-beam observatory portal."""

    host: str = "0.0.0.0"
    port: int = 8088
    kotekan_url: str = "http://127.0.0.1:12048"
    campaign_root: Path = Path("/data/charts_campaign")
    ledger_db: Path = Path("/data/charts_campaign/ledger/campaign.db")
    state_json: Path = Path("/data/charts_campaign/state.json")
    targets_json: Path = Path("/data/charts_campaign/targets.json")
    results_root: Path = Path("/data/charts_campaign/results")
    reports_dir: Path = Path("/data/charts_campaign/reports")
    shm_root: Path = Path("/dev/shm")
    poll_interval_s: float = 1.5
    http_timeout_s: float = 2.5
    site_lat_deg: float = -33.4212167
    site_lon_deg: float = -70.8637972
    min_elevation_deg: float = 25.0
    remote_host: str = field(default_factory=lambda: os.environ.get("CHARTS_REMOTE_HOST", "fpalma@10.17.16.10"))
    ssh_key: str = field(default_factory=lambda: os.environ.get("CHARTS_SSH_KEY", "/home/fpalma/.ssh/id_ed25519_msx00"))
    remote_mounts: tuple[str, ...] = ("/mnt/A02", "/mnt/A01", "/mnt/B00")
    # Default pinned strictly off DPDK (3-5), Kotekan (6-9), and real-time trigger (10-13) + SMT siblings
    cpu_affinity: tuple[int, ...] = (14, 15, 30, 31)
    enable_remote_storage_probe: bool = True

    @classmethod
    def from_env(cls) -> ViewerConfig:
        root = Path(os.environ.get("CHARTS_CAMPAIGN_ROOT", "/data/charts_campaign"))
        cpu_spec = os.environ.get("VIEWER_CPU_AFFINITY", "14-15,30-31")
        return cls(
            host=os.environ.get("VIEWER_HOST", "0.0.0.0"),
            port=int(os.environ.get("VIEWER_PORT", "8088")),
            kotekan_url=os.environ.get("VIEWER_KOTEKAN_URL", "http://127.0.0.1:12048").rstrip("/"),
            campaign_root=root,
            ledger_db=Path(os.environ.get("VIEWER_LEDGER_DB", str(root / "ledger" / "campaign.db"))),
            state_json=Path(os.environ.get("VIEWER_STATE_JSON", str(root / "state.json"))),
            targets_json=Path(os.environ.get("VIEWER_TARGETS_JSON", str(root / "targets.json"))),
            results_root=Path(os.environ.get("VIEWER_RESULTS_ROOT", str(root / "results"))),
            reports_dir=Path(os.environ.get("VIEWER_REPORTS_DIR", str(root / "reports"))),
            poll_interval_s=max(0.5, float(os.environ.get("VIEWER_POLL_INTERVAL_S", "1.5"))),
            cpu_affinity=parse_cpu_list(cpu_spec),
            enable_remote_storage_probe=os.environ.get("VIEWER_REMOTE_STORAGE_PROBE", "1").lower()
            not in ("0", "false", "no"),
        )
