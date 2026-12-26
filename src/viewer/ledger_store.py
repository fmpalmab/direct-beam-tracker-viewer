"""SQLite WAL ledger reader/writer, state/targets loader, and storage probe for the viewer."""

from __future__ import annotations

import datetime as dt
import json
import shutil
import sqlite3
import subprocess
import time
from pathlib import Path
from typing import Any

from viewer.config import ViewerConfig

VALID_VETTING_LABELS = ("unvetted", "real", "rfi", "ambiguous", "followup")


def _utc_now_iso() -> str:
    return dt.datetime.now(dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _disk_stats(path: Path, label: str) -> dict[str, Any]:
    try:
        u = shutil.disk_usage(path)
        total = u.total / float(1024**3)
        used = u.used / float(1024**3)
        free = u.free / float(1024**3)
        pct = (100.0 * used / total) if total > 0 else 0.0
        return {
            "mount": label,
            "total_gib": round(total, 1),
            "used_gib": round(used, 1),
            "free_gib": round(free, 1),
            "used_pct": round(pct, 1),
            "ok": True,
        }
    except OSError:
        return {"mount": label, "total_gib": 0.0, "used_gib": 0.0, "free_gib": 0.0, "used_pct": 0.0, "ok": False}


class LedgerStore:
    """Clean read/write interface to ``campaign.db``, ``state.json``, ``targets.json``, and digests."""

    def __init__(self, cfg: ViewerConfig) -> None:
        self.cfg = cfg
        self._remote_storage_cache: list[dict[str, Any]] = []
        self._remote_storage_ts: float = 0.0

    def _connect(self, *, readonly: bool = True) -> sqlite3.Connection | None:
        if not self.cfg.ledger_db.is_file():
            return None
        uri = f"file:{self.cfg.ledger_db}?mode={'ro' if readonly else 'rw'}"
        conn = sqlite3.connect(uri, uri=True, timeout=10.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout=5000;")
        return conn

    def read_state_json(self) -> dict[str, Any]:
        if not self.cfg.state_json.is_file():
            return {}
        try:
            return json.loads(self.cfg.state_json.read_text(encoding="utf-8"))
        except Exception:
            return {}

    def read_targets_json(self) -> dict[str, Any]:
        p = self.cfg.targets_json
        if not p.is_file():
            return {"path": str(p), "exists": False, "targets": []}
        try:
            raw = json.loads(p.read_text(encoding="utf-8"))
            targets = raw if isinstance(raw, list) else raw.get("targets", [])
            return {
                "path": str(p),
                "exists": True,
                "mtime_utc": dt.datetime.fromtimestamp(p.stat().st_mtime, tz=dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "count": len(targets),
                "targets": targets,
            }
        except Exception as exc:
            return {"path": str(p), "exists": True, "error": str(exc), "targets": []}

    def storage_bars(self) -> list[dict[str, Any]]:
        bars = [
            _disk_stats(self.cfg.shm_root, "/dev/shm"),
            _disk_stats(self.cfg.campaign_root if self.cfg.campaign_root.exists() else Path("/"), "NVMe /data"),
        ]
        # Cached remote archive mount probe (every 120 s max, non-blocking fallback)
        if self.cfg.enable_remote_storage_probe and (time.monotonic() - self._remote_storage_ts) > 120.0:
            self._refresh_remote_storage()
        bars.extend(self._remote_storage_cache)
        return bars

    def _refresh_remote_storage(self) -> None:
        self._remote_storage_ts = time.monotonic()
        if not self.cfg.remote_host:
            return
        cmd = [
            "ssh",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=2",
            "-o",
            "StrictHostKeyChecking=no",
        ]
        if self.cfg.ssh_key and Path(self.cfg.ssh_key).is_file():
            cmd.extend(["-i", self.cfg.ssh_key])
        mounts_arg = " ".join(self.cfg.remote_mounts)
        cmd.extend([self.cfg.remote_host, f"df -B1 {mounts_arg} 2>/dev/null"])
        try:
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=4.0)
            if res.returncode != 0:
                return
            out: list[dict[str, Any]] = []
            for line in res.stdout.splitlines()[1:]:
                parts = line.split()
                if len(parts) < 6:
                    continue
                total = int(parts[1]) / float(1024**3)
                used = int(parts[2]) / float(1024**3)
                free = int(parts[3]) / float(1024**3)
                mount = parts[5]
                pct = (100.0 * used / total) if total > 0 else 0.0
                out.append({
                    "mount": mount,
                    "total_gib": round(total, 1),
                    "used_gib": round(used, 1),
                    "free_gib": round(free, 1),
                    "used_pct": round(pct, 1),
                    "ok": True,
                })
            if out:
                self._remote_storage_cache = out
        except Exception:
            pass

    # ------------------------------------------------------------------
    # Candidates & Interactive Vetting
    # ------------------------------------------------------------------

    def list_candidates(
        self,
        *,
        date_utc: str | None = None,
        target: str | None = None,
        label: str | None = None,
        tier: str | None = None,
        min_snr: float | None = None,
        limit: int = 300,
    ) -> list[dict[str, Any]]:
        conn = self._connect(readonly=True)
        if conn is None:
            return []
        try:
            clauses: list[str] = []
            params: list[Any] = []
            if date_utc:
                clauses.append("date_utc = ?")
                params.append(date_utc)
            if target:
                clauses.append("target = ?")
                params.append(target)
            if label:
                clauses.append("vetting_label = ?")
                params.append(label)
            if tier:
                clauses.append("tier = ?")
                params.append(tier)
            if min_snr is not None:
                clauses.append("snr >= ?")
                params.append(float(min_snr))
            where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
            params.append(int(limit))
            rows = conn.execute(
                f"SELECT * FROM candidates {where} ORDER BY t_peak_unix DESC LIMIT ?", params
            ).fetchall()
            out = []
            for r in rows:
                d = dict(r)
                try:
                    d["subband_snrs"] = json.loads(d.get("subband_snrs_json") or "[]")
                except Exception:
                    d["subband_snrs"] = []
                out.append(d)
            return out
        finally:
            conn.close()

    def get_candidate(self, cand_id: str) -> dict[str, Any] | None:
        conn = self._connect(readonly=True)
        if conn is None:
            return None
        try:
            row = conn.execute("SELECT * FROM candidates WHERE cand_id = ?", (cand_id,)).fetchone()
            if row is None:
                return None
            d = dict(row)
            try:
                d["subband_snrs"] = json.loads(d.get("subband_snrs_json") or "[]")
            except Exception:
                d["subband_snrs"] = []
            if d.get("baseband_dump_id"):
                bb = conn.execute(
                    "SELECT * FROM baseband_dumps WHERE event_id = ?", (d["baseband_dump_id"],)
                ).fetchone()
                d["baseband_dump"] = dict(bb) if bb else None
            else:
                d["baseband_dump"] = None
            return d
        finally:
            conn.close()

    def set_candidate_vetting(
        self,
        cand_id: str,
        label: str,
        *,
        notes: str = "",
        operator: str = "operator",
    ) -> dict[str, Any]:
        lbl = str(label).strip().lower()
        if lbl not in VALID_VETTING_LABELS:
            raise ValueError(f"Invalid label {label!r}; expected one of {VALID_VETTING_LABELS}")
        conn = self._connect(readonly=False)
        if conn is None:
            raise FileNotFoundError(f"Ledger DB not found at {self.cfg.ledger_db}")
        now_iso = _utc_now_iso()
        try:
            cur = conn.execute(
                """
                UPDATE candidates
                SET vetting_label = ?, vetting_notes = ?, vetted_utc = ?, vetted_by = ?
                WHERE cand_id = ?
                """,
                (lbl, str(notes), now_iso, str(operator), cand_id),
            )
            if cur.rowcount == 0:
                raise KeyError(f"Candidate {cand_id!r} not found")
            conn.execute(
                """
                INSERT INTO vetting_audit (cand_id, label, notes, operator, vetted_utc)
                VALUES (?, ?, ?, ?, ?)
                """,
                (cand_id, lbl, str(notes), str(operator), now_iso),
            )
            conn.commit()
            row = conn.execute("SELECT * FROM candidates WHERE cand_id = ?", (cand_id,)).fetchone()
        finally:
            conn.close()

        # Mirror to append-only vetting.jsonl alongside campaign.db
        vet_jsonl = self.cfg.ledger_db.parent / "vetting.jsonl"
        vet_jsonl.parent.mkdir(parents=True, exist_ok=True)
        with vet_jsonl.open("a", encoding="utf-8") as fh:
            fh.write(
                json.dumps({
                    "cand_id": cand_id,
                    "label": lbl,
                    "notes": str(notes),
                    "operator": str(operator),
                    "vetted_utc": now_iso,
                })
                + "\n"
            )
        return dict(row) if row is not None else {"cand_id": cand_id, "vetting_label": lbl}

    def list_baseband_dumps(self, *, limit: int = 100) -> list[dict[str, Any]]:
        conn = self._connect(readonly=True)
        if conn is None:
            return []
        try:
            rows = conn.execute(
                "SELECT * FROM baseband_dumps ORDER BY toa_unix_ns DESC LIMIT ?", (int(limit),)
            ).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()

    # ------------------------------------------------------------------
    # Pulsar Timing, ISM & Glitch Monitor
    # ------------------------------------------------------------------

    def list_pulsars(self) -> list[dict[str, Any]]:
        conn = self._connect(readonly=True)
        if conn is None:
            return []
        try:
            rows = conn.execute(
                """
                SELECT pulsar,
                       COUNT(*) AS n_transits,
                       MAX(obs_utc) AS last_obs_utc,
                       MAX(best_sn) AS max_sn,
                       ROUND(AVG(best_sn), 2) AS mean_sn,
                       (SELECT best_sn FROM pulsar_folds f2 WHERE f2.pulsar = pulsar_folds.pulsar ORDER BY obs_utc DESC LIMIT 1) AS latest_sn,
                       (SELECT best_dm FROM pulsar_folds f2 WHERE f2.pulsar = pulsar_folds.pulsar ORDER BY obs_utc DESC LIMIT 1) AS latest_dm,
                       (SELECT residual_ms FROM pulsar_folds f2 WHERE f2.pulsar = pulsar_folds.pulsar ORDER BY obs_utc DESC LIMIT 1) AS latest_residual_ms,
                       (SELECT scattering_tau_ms FROM pulsar_folds f2 WHERE f2.pulsar = pulsar_folds.pulsar ORDER BY obs_utc DESC LIMIT 1) AS latest_tau_ms,
                       (SELECT pre_pulse_dip_sigma FROM pulsar_folds f2 WHERE f2.pulsar = pulsar_folds.pulsar ORDER BY obs_utc DESC LIMIT 1) AS latest_pre_dip,
                       (SELECT COUNT(*) FROM science_alerts a WHERE a.pulsar = pulsar_folds.pulsar AND a.acknowledged = 0) AS active_alerts
                FROM pulsar_folds
                GROUP BY pulsar
                ORDER BY max_sn DESC
                """
            ).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()

    def pulsar_history(self, pulsar: str, *, limit: int = 120) -> dict[str, Any]:
        conn = self._connect(readonly=True)
        if conn is None:
            return {"pulsar": pulsar, "transits": [], "alerts": []}
        try:
            transits = [
                dict(r)
                for r in conn.execute(
                    "SELECT * FROM pulsar_folds WHERE pulsar = ? ORDER BY obs_utc ASC LIMIT ?",
                    (pulsar, int(limit)),
                ).fetchall()
            ]
            alerts = [
                dict(r)
                for r in conn.execute(
                    "SELECT * FROM science_alerts WHERE pulsar = ? ORDER BY utc DESC LIMIT 50",
                    (pulsar,),
                ).fetchall()
            ]
            return {"pulsar": pulsar, "transits": transits, "alerts": alerts}
        finally:
            conn.close()

    def get_fold_row(self, run_id: str) -> dict[str, Any] | None:
        conn = self._connect(readonly=True)
        if conn is None:
            return None
        try:
            row = conn.execute("SELECT * FROM pulsar_folds WHERE run_id = ?", (run_id,)).fetchone()
            return dict(row) if row is not None else None
        finally:
            conn.close()

    # ------------------------------------------------------------------
    # Exposure & System Coherence Scorecard + Digests
    # ------------------------------------------------------------------

    def scorecard(self, *, date_utc: str | None = None) -> dict[str, Any]:
        day = date_utc or dt.datetime.now(dt.UTC).strftime("%Y-%m-%d")
        conn = self._connect(readonly=True)
        if conn is None:
            return {
                "date_utc": day,
                "daily_exposure": [],
                "cumulative_exposure": [],
                "canary_history": [],
                "health_history": [],
                "calibrations": [],
                "science_alerts": [],
                "digests": self.list_digests(),
            }
        try:
            daily_exp = [
                dict(r)
                for r in conn.execute(
                    """
                    SELECT target, role, COUNT(*) AS n_segments,
                           ROUND(SUM(duration_s) / 3600.0, 3) AS hours_on_sky,
                           MAX(started_utc) AS last_obs_utc
                    FROM runs WHERE date_utc = ? AND status != 'failed'
                    GROUP BY target, role ORDER BY hours_on_sky DESC
                    """,
                    (day,),
                ).fetchall()
            ]
            cum_exp = [
                dict(r)
                for r in conn.execute(
                    """
                    SELECT target, role, COUNT(*) AS n_segments,
                           COUNT(DISTINCT date_utc) AS n_days,
                           ROUND(SUM(duration_s) / 3600.0, 3) AS hours_on_sky,
                           MAX(started_utc) AS last_obs_utc
                    FROM runs WHERE status != 'failed'
                    GROUP BY target, role ORDER BY hours_on_sky DESC
                    """
                ).fetchall()
            ]
            canaries = [
                dict(r)
                for r in conn.execute(
                    "SELECT * FROM canary_checks ORDER BY utc ASC LIMIT 200"
                ).fetchall()
            ]
            health = [
                dict(r)
                for r in conn.execute(
                    "SELECT * FROM system_health ORDER BY ts_utc ASC LIMIT 300"
                ).fetchall()
            ]
            cals = [
                dict(r)
                for r in conn.execute(
                    "SELECT * FROM calibrations ORDER BY utc DESC LIMIT 30"
                ).fetchall()
            ]
            alerts = [
                dict(r)
                for r in conn.execute(
                    "SELECT * FROM science_alerts ORDER BY utc DESC LIMIT 50"
                ).fetchall()
            ]
            return {
                "date_utc": day,
                "daily_exposure": daily_exp,
                "cumulative_exposure": cum_exp,
                "canary_history": canaries,
                "health_history": health,
                "calibrations": cals,
                "science_alerts": alerts,
                "digests": self.list_digests(),
            }
        finally:
            conn.close()

    def list_digests(self) -> list[dict[str, str]]:
        if not self.cfg.reports_dir.is_dir():
            return []
        out: list[dict[str, str]] = []
        for p in sorted(self.cfg.reports_dir.glob("digest_*.html"), reverse=True):
            day = p.stem.removeprefix("digest_")
            out.append({"date_utc": day, "filename": p.name, "url": f"/api/digests/{day}"})
        return out
