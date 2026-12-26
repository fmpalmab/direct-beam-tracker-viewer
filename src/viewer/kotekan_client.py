"""Async REST client for live Kotekan multi-beam tracker, DPDK metrics, and baseband trigger."""

from __future__ import annotations

import re
from typing import Any

import httpx

_PROM_LINE_RE = re.compile(
    r"^(?P<name>[a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(?P<labels>[^}]*)\})?\s+(?P<value>[-+0-9.eE]+)"
)


def parse_dpdk_prometheus_metrics(text: str) -> dict[str, Any]:
    """Extract DPDK NIC & handler drop/error counters from Kotekan ``/metrics`` output."""
    totals = {
        "rx_missed_total": 0,
        "rx_errors_total": 0,
        "rx_nombuf_total": 0,
        "rx_lost_packets_total": 0,
        "rx_lost_samples_total": 0,
        "rx_bytes_total": 0,
        "ports_up": 0,
        "ports": {},
    }
    ports: dict[str, dict[str, Any]] = {}

    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        m = _PROM_LINE_RE.match(line.strip())
        if not m:
            continue
        name = m.group("name")
        labels = m.group("labels") or ""
        try:
            val = float(m.group("value"))
        except ValueError:
            continue
        port_m = re.search(r'port="([^"]+)"', labels)
        port_id = port_m.group(1) if port_m else "0"
        pdict = ports.setdefault(
            port_id,
            {
                "port": port_id,
                "link_up": False,
                "rx_missed": 0,
                "rx_errors": 0,
                "rx_nombuf": 0,
                "rx_lost_packets": 0,
                "rx_bytes": 0,
            },
        )
        ival = round(val)
        if name == "kotekan_dpdk_nic_link_up":
            pdict["link_up"] = bool(ival > 0)
            if ival > 0:
                totals["ports_up"] += 1
        elif name == "kotekan_dpdk_nic_rx_missed_total":
            pdict["rx_missed"] = ival
            totals["rx_missed_total"] += ival
        elif name == "kotekan_dpdk_nic_rx_errors_total":
            pdict["rx_errors"] = ival
            totals["rx_errors_total"] += ival
        elif name == "kotekan_dpdk_nic_rx_nombuf_total":
            pdict["rx_nombuf"] = ival
            totals["rx_nombuf_total"] += ival
        elif name == "kotekan_dpdk_rx_lost_packets_total":
            pdict["rx_lost_packets"] = ival
            totals["rx_lost_packets_total"] += ival
        elif name == "kotekan_dpdk_rx_lost_samples_total":
            totals["rx_lost_samples_total"] += ival
        elif name == "kotekan_dpdk_nic_rx_bytes_total":
            pdict["rx_bytes"] = ival
            totals["rx_bytes_total"] += ival

    totals["ports"] = [ports[k] for k in sorted(ports)]
    return totals


class KotekanClient:
    """Resilient async client polling Kotekan's REST API without blocking on transient restarts."""

    def __init__(self, base_url: str, *, timeout_s: float = 2.5) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout_s = float(timeout_s)
        self._client = httpx.AsyncClient(base_url=self.base_url, timeout=self.timeout_s)
        self._prev_dpdk: dict[str, int] | None = None

    async def aclose(self) -> None:
        await self._client.aclose()

    async def _get_json(self, path: str) -> dict[str, Any] | None:
        try:
            r = await self._client.get(path)
            if r.status_code == 200:
                return r.json()
        except Exception:
            pass
        return None

    async def _get_text(self, path: str) -> str | None:
        try:
            r = await self._client.get(path)
            if r.status_code == 200:
                return r.text
        except Exception:
            pass
        return None

    async def fetch_live_bundle(self) -> dict[str, Any]:
        """Collect live status, tracker, dual-tier writers, trigger, and DPDK drop deltas."""
        status = await self._get_json("/status")
        if status is None:
            return {
                "online": False,
                "tracker": None,
                "record_tier1": None,
                "record_tier2": None,
                "trigger": None,
                "antenna_mask": None,
                "dpdk": None,
            }

        tracker = await self._get_json("/direct_tracker/status")
        rec1 = await self._get_json("/direct_tracker/record")
        rec2 = await self._get_json("/direct_tracker/record_filterbank")
        trigger = await self._get_json("/transient_trigger/status")
        ant_mask = await self._get_json("/antenna_mask/status")
        metrics_txt = await self._get_text("/metrics")

        dpdk: dict[str, Any] | None = None
        if metrics_txt:
            dpdk = parse_dpdk_prometheus_metrics(metrics_txt)
            cur = {
                "rx_missed_total": dpdk["rx_missed_total"],
                "rx_errors_total": dpdk["rx_errors_total"],
                "rx_nombuf_total": dpdk["rx_nombuf_total"],
                "rx_lost_packets_total": dpdk["rx_lost_packets_total"],
                "rx_bytes_total": dpdk["rx_bytes_total"],
            }
            if self._prev_dpdk is not None:
                dpdk["rx_missed_delta"] = max(0, cur["rx_missed_total"] - self._prev_dpdk["rx_missed_total"])
                dpdk["rx_errors_delta"] = max(0, cur["rx_errors_total"] - self._prev_dpdk["rx_errors_total"])
                dpdk["rx_nombuf_delta"] = max(0, cur["rx_nombuf_total"] - self._prev_dpdk["rx_nombuf_total"])
                dpdk["rx_lost_delta"] = max(0, cur["rx_lost_packets_total"] - self._prev_dpdk["rx_lost_packets_total"])
                dpdk["rx_bytes_delta"] = max(0, cur["rx_bytes_total"] - self._prev_dpdk["rx_bytes_total"])
            else:
                dpdk["rx_missed_delta"] = 0
                dpdk["rx_errors_delta"] = 0
                dpdk["rx_nombuf_delta"] = 0
                dpdk["rx_lost_delta"] = 0
                dpdk["rx_bytes_delta"] = 0
            self._prev_dpdk = cur

        return {
            "online": True,
            "running": bool(status.get("running", True)),
            "tracker": tracker,
            "record_tier1": rec1,
            "record_tier2": rec2,
            "trigger": trigger,
            "antenna_mask": ant_mask,
            "dpdk": dpdk,
        }

    async def trigger_manual_dump(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Proxy a guarded manual baseband dump request to Kotekan."""
        r = await self._client.post("/transient_trigger/manual_trigger", json=payload)
        r.raise_for_status()
        try:
            return r.json()
        except Exception:
            return {"accepted": True, "message": r.text.strip()}
