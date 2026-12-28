"""Background live telemetry poller & WebSocket broadcaster for the observatory portal."""

from __future__ import annotations

import asyncio
import datetime as dt
import time
from typing import Any

from fastapi import WebSocket

from viewer.config import ViewerConfig
from viewer.kotekan_client import KotekanClient
from viewer.ledger_store import LedgerStore
from viewer.sky import compute_sky_snapshot


def _age_hours(iso_utc: str | None) -> float | None:
    if not iso_utc:
        return None
    try:
        t = dt.datetime.fromisoformat(str(iso_utc).replace("Z", "+00:00"))
        return round((dt.datetime.now(dt.UTC) - t).total_seconds() / 3600.0, 2)
    except Exception:
        return None


class ObservatoryPoller:
    """Single low-cadence poller aggregating Kotekan REST, campaign state, sky, and storage."""

    def __init__(self, cfg: ViewerConfig, kotekan: KotekanClient, store: LedgerStore) -> None:
        self.cfg = cfg
        self.kotekan = kotekan
        self.store = store
        self._clients: set[WebSocket] = set()
        self._task: asyncio.Task[None] | None = None
        self._stop = asyncio.Event()
        self.latest_snapshot: dict[str, Any] = {}

    async def start(self) -> None:
        self._stop.clear()
        self.latest_snapshot = await self.poll_once()
        self._task = asyncio.create_task(self._loop(), name="observatory-poller")

    async def stop(self) -> None:
        self._stop.set()
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    MAX_WS_CLIENTS = 64

    def can_accept_ws(self) -> bool:
        return len(self._clients) < self.MAX_WS_CLIENTS

    def register_ws(self, ws: WebSocket) -> None:
        self._clients.add(ws)

    def unregister_ws(self, ws: WebSocket) -> None:
        self._clients.discard(ws)

    async def poll_once(self) -> dict[str, Any]:
        live = await self.kotekan.fetch_live_bundle()
        state = self.store.read_state_json()
        storage = self.store.storage_bars()

        # Merge beam metadata from state.json + live Kotekan tracker/trigger targets
        state_beams = {int(b["beam_id"]): b for b in state.get("active_beams", []) if isinstance(b, dict) and "beam_id" in b}
        trigger = live.get("trigger") or {}
        trig_beams = {int(b["beam_id"]): b for b in trigger.get("beam_targets", []) if isinstance(b, dict) and "beam_id" in b}
        tracker = live.get("tracker") or {}
        tracker_beams = tracker.get("beams") or []

        max_beams = int(state.get("max_beams") or tracker.get("max_beams") or max(len(state_beams), len(trig_beams), 8))
        merged_beams: list[dict[str, Any]] = []
        all_ids = sorted(set(state_beams.keys()) | set(trig_beams.keys()) | set(range(len(tracker_beams))))
        if not all_ids:
            all_ids = list(range(max_beams))
        for bid in all_ids:
            sb = state_beams.get(bid, {})
            tb = trig_beams.get(bid, {})
            trb = tracker_beams[bid] if bid < len(tracker_beams) and isinstance(tracker_beams[bid], dict) else {}
            ra = sb.get("ra_deg", tb.get("ra_deg", trb.get("ra_deg")))
            dec = sb.get("dec_deg", tb.get("dec_deg", trb.get("dec_deg")))
            merged_beams.append({
                "beam_id": bid,
                "role": sb.get("role") or tb.get("role") or ("veto" if bid == max_beams - 1 else "science"),
                "target": sb.get("target") or tb.get("target_name") or f"beam_{bid}",
                "ra_deg": ra,
                "dec_deg": dec,
                "alt_deg": sb.get("alt_deg"),
                "recording_job": sb.get("recording_job"),
                "target_dm": tb.get("target_dm", 0.0),
                "enabled": tb.get("enabled", True),
            })

        sky = compute_sky_snapshot(
            merged_beams,
            lat_deg=self.cfg.site_lat_deg,
            lon_deg=self.cfg.site_lon_deg,
            unix_s=time.time(),
        )

        active_antennas = tracker.get("active_physical_antennas") or tracker.get("active_antennas") or []
        n_active_ants = len(active_antennas) if isinstance(active_antennas, list) else int(tracker.get("num_active_antennas") or 0)

        rec1 = live.get("record_tier1") or {}
        rec2 = live.get("record_tier2") or {}

        snap = {
            "ts_utc": dt.datetime.now(dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "kotekan_online": bool(live.get("online", False)),
            "node_id": trigger.get("node_id") or state.get("node_id") or "node0",
            "subbands": trigger.get("subbands") or state.get("subbands") or [0, 1],
            "max_beams": max_beams,
            "min_elevation_deg": self.cfg.min_elevation_deg,
            "campaign_status": state.get("status", "unknown"),
            "postprocess_status": state.get("postprocess_status", "idle"),
            "postprocess_target": state.get("postprocess_target"),
            "raw_archive_policy": state.get("raw_archive_policy", "detections_only"),
            "active_antennas_count": n_active_ants,
            "active_antennas": active_antennas,
            "calibration": {
                "last_cal_sun_utc": state.get("last_cal_sun_utc"),
                "cal_sun_age_h": _age_hours(state.get("last_cal_sun_utc")),
                "last_sefd_refresh_utc": state.get("last_sefd_refresh_utc"),
                "sefd_age_h": _age_hours(state.get("last_sefd_refresh_utc")),
                "sefd_refresh_needed": bool(state.get("sefd_refresh_needed", False)),
                "next_cal_utc": state.get("next_cal_utc"),
            },
            "canary": state.get("last_canary_coherence"),
            "sky": sky,
            "dpdk": live.get("dpdk"),
            "tier1_jobs": rec1.get("active_jobs", []) if isinstance(rec1, dict) else [],
            "tier2_jobs": rec2.get("active_jobs", []) if isinstance(rec2, dict) else [],
            "trigger": trigger,
            "storage": storage,
        }
        return snap

    async def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                snap = await self.poll_once()
                self.latest_snapshot = snap
                if self._clients:
                    dead: list[WebSocket] = []
                    for ws in list(self._clients):
                        try:
                            await ws.send_json(snap)
                        except Exception:
                            dead.append(ws)
                    for ws in dead:
                        self._clients.discard(ws)
            except Exception:
                pass
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=self.cfg.poll_interval_s)
            except TimeoutError:
                pass
