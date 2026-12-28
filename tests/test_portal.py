"""Comprehensive backend, API, ledger vetting, and multi-beam (8 & 64 beam) tests for the portal."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from viewer.config import ViewerConfig, parse_cpu_list
from viewer.kotekan_client import parse_dpdk_prometheus_metrics
from viewer.server import create_app
from viewer.sky import compute_sky_snapshot

_TEST_SCHEMA = """
PRAGMA journal_mode=WAL;
CREATE TABLE runs (
    run_id TEXT PRIMARY KEY, date_utc TEXT, started_utc TEXT, target TEXT, role TEXT,
    node_id TEXT, subbands_json TEXT, product TEXT, beam_ids_json TEXT, duration_s REAL,
    n_files INTEGER, results_dir TEXT, archive_path TEXT, status TEXT, notes TEXT, updated_utc TEXT
);
CREATE TABLE pulsar_folds (
    run_id TEXT PRIMARY KEY, date_utc TEXT, obs_utc TEXT, pulsar TEXT, role TEXT, is_canary INTEGER,
    node_id TEXT, product TEXT, duration_s REAL, best_sn REAL, pred_sn REAL, dm_catalog REAL,
    best_dm REAL, dm_err REAL, best_period_s REAL, pred_period_s REAL, delta_nu_over_nu REAL,
    toa_mjd REAL, toa_err_us REAL, residual_ms REAL, pulse_width_ms REAL, scattering_tau_ms REAL,
    scattering_alpha REAL, baseline_flatness_sigma REAL, pre_pulse_dip_sigma REAL,
    canary_status TEXT, canary_beta REAL, canary_sn_per_sqrt_min REAL,
    fold_npz_path TEXT, summary_png_path TEXT
);
CREATE TABLE candidates (
    cand_id TEXT PRIMARY KEY, run_id TEXT, date_utc TEXT, target TEXT, role TEXT, node_id TEXT,
    tier TEXT, t_peak_unix REAL, t_peak_utc TEXT, dm REAL, snr REAL, snr_dm0 REAL, dm0_ratio REAL,
    dm_sharpness REAL, veto_snr REAL, veto_ratio REAL, width_ms REAL, max_subband_frac REAL,
    n_pos_subbands INTEGER, min_loo_snr REAL, subband_snrs_json TEXT, fluence_jy_ms REAL,
    sefd_jy REAL, cutout_npz_path TEXT, summary_png_path TEXT, baseband_dump_id TEXT,
    vetting_label TEXT DEFAULT 'unvetted', vetting_notes TEXT DEFAULT '', vetted_utc TEXT, vetted_by TEXT
);
CREATE TABLE baseband_dumps (
    event_id TEXT PRIMARY KEY, date_utc TEXT, toa_unix_ns INTEGER, toa_utc TEXT, trigger_type TEXT,
    node_id TEXT, subbands_json TEXT, beam_id INTEGER, veto_beam_id INTEGER, target TEXT,
    ra_deg REAL, dec_deg REAL, dm REAL, snr REAL, snr_dm0 REAL, dm0_ratio REAL, veto_snr REAL,
    veto_ratio REAL, width_ms REAL, sweep_s REAL, fpga_seq_start INTEGER, fpga_seq_end INTEGER,
    dump_dir TEXT, archive_path TEXT, total_bytes INTEGER, status TEXT, verifier_snr REAL,
    verifier_status TEXT, manifest_json TEXT
);
CREATE TABLE canary_checks (
    check_id TEXT PRIMARY KEY, utc TEXT, date_utc TEXT, node_id TEXT, target TEXT, status TEXT,
    coherent INTEGER, n_points INTEGER, final_t_s REAL, final_sn REAL, growth_exponent REAL,
    late_to_early_slope REAL, sn_per_sqrt_min REAL, fold_npz_path TEXT
);
CREATE TABLE calibrations (
    cal_id TEXT PRIMARY KEY, utc TEXT, date_utc TEXT, cal_type TEXT, status TEXT,
    n_antennas INTEGER, med_sefd_jy REAL, gains_path TEXT, sefd_path TEXT, metrics_json TEXT
);
CREATE TABLE system_health (
    ts_utc TEXT PRIMARY KEY, date_utc TEXT, node_id TEXT, shm_free_gib REAL, nvme_free_gib REAL,
    remote_a02_free_gib REAL, remote_a01_free_gib REAL, remote_b00_free_gib REAL,
    dpdk_rx_missed_delta INTEGER, dpdk_rx_errors_delta INTEGER, dpdk_rx_nombuf_delta INTEGER,
    active_antennas INTEGER, active_beams INTEGER, inflight_jobs INTEGER, post_queue_depth INTEGER,
    trigger_alerts_total INTEGER, ring_buffer_gib REAL, gpu_vram_mib REAL
);
CREATE TABLE science_alerts (
    alert_id TEXT PRIMARY KEY, utc TEXT, date_utc TEXT, pulsar TEXT, alert_type TEXT, severity TEXT,
    metric_name TEXT, metric_value REAL, baseline_value REAL, sigma_dev REAL, summary TEXT,
    details_json TEXT, acknowledged INTEGER DEFAULT 0
);
CREATE TABLE vetting_audit (
    audit_id INTEGER PRIMARY KEY AUTOINCREMENT, cand_id TEXT, label TEXT, notes TEXT,
    operator TEXT, vetted_utc TEXT
);
"""


def _seed_campaign_env(tmp_path: Path, n_beams: int = 8) -> ViewerConfig:
    root = tmp_path / "campaign"
    (root / "ledger").mkdir(parents=True)
    (root / "reports").mkdir(parents=True)
    (root / "results").mkdir(parents=True)

    # Seed candidate cutout .npz
    cut_path = root / "results" / "cand1.npz"
    np.savez(
        cut_path,
        dyn_spec=np.random.default_rng(1).normal(0, 1, (64, 128)).astype(np.float32),
        freqs_mhz=np.linspace(300.0, 489.15, 64),
        times_rel_s=np.linspace(-0.064, 0.064, 128),
        dm=np.array(457.3),
        snr=np.array(7.56),
    )
    fold_path = root / "results" / "vela_fold.npz"
    np.savez(
        fold_path,
        coherent_profile=np.sin(np.linspace(0, 6.28, 128)).astype(np.float32),
        coherent_waterfall=np.ones((16, 128), dtype=np.float32),
        sub_centre_mhz=np.linspace(310.0, 480.0, 16),
        trial_dms=np.linspace(66.0, 70.0, 17),
        coherent_snr_vs_dm=np.linspace(10.0, 90.0, 17).astype(np.float32),
    )

    db_path = root / "ledger" / "campaign.db"
    conn = sqlite3.connect(str(db_path))
    conn.executescript(_TEST_SCHEMA)
    conn.execute(
        "INSERT INTO runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ("r1", "2026-12-26", "2026-12-26T17:23:30Z", "FRB20171019A", "frb_repeater", "node0", "[0,1]",
         "fine_filterbank", "[2,7]", 1802.24, 352, str(root / "results"), "", "ok", "", "2026-12-26T18:02:00Z"),
    )
    conn.execute(
        "INSERT INTO candidates VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ("cand_frb_1", "r1", "2026-12-26", "FRB20171019A", "frb_repeater", "node0", "tier2_sp",
         1798306634.35, "2026-12-26T17:37:14.350000Z", 457.3, 7.556, 0.257, 7.556, 1.087, 3.12, 0.413,
         25.6, 0.496, 4, 4.177, "[7.11,1.16,1.95,4.62]", 18.4, 240.0, str(cut_path), None, None,
         "unvetted", "", None, None),
    )
    conn.execute(
        "INSERT INTO pulsar_folds VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ("f_vela_1", "2026-12-26", "2026-12-26T07:49:00Z", "J0835-4510", "pulsar_timing", 0, "node0",
         "fine_filterbank", 1800.0, 92.4, 91.0, 67.97, 67.98, 0.04, 0.089328, 0.089328, 0.0,
         61399.32, 12.0, 0.05, 2.4, 1.8, 3.9, 1.1, -0.3, None, None, None, str(fold_path), None),
    )
    conn.execute(
        "INSERT INTO canary_checks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ("can_1", "2026-12-26T15:35:00Z", "2026-12-26", "node0", "J1644-4559", "COHERENT", 1,
         24, 307.2, 24.0, 0.48, 0.92, 10.6, ""),
    )
    conn.execute(
        "INSERT INTO science_alerts VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ("al_1", "2026-12-26T07:50:00Z", "2026-12-26", "J0835-4510", "glitch_spin_jump", "warning",
         "delta_nu_over_nu", 2.1e-6, 0.0, 12.0, "Synthetic test glitch alert", "{}", 0),
    )
    conn.commit()
    conn.close()

    beams = [
        {
            "beam_id": i,
            "role": "veto" if i == n_beams - 1 else ("canary" if i == n_beams - 2 else "science"),
            "target": "off_source_veto" if i == n_beams - 1 else f"SRC_{i}",
            "ra_deg": float((i * 17.5) % 360.0),
            "dec_deg": float(-50.0 + (i % 10) * 6.0),
            "alt_deg": 45.0,
            "recording_job": f"job_{i}" if i < 2 else None,
        }
        for i in range(n_beams)
    ]
    (root / "state.json").write_text(
        json.dumps({
            "status": "multibeam_streaming",
            "node_id": "node0",
            "subbands": [0, 1],
            "max_beams": n_beams,
            "active_beams": beams,
            "last_cal_sun_utc": "2026-12-26T16:47:38Z",
            "last_canary_coherence": {"target": "J1644-4559", "status": "COHERENT"},
        }),
        encoding="utf-8",
    )
    (root / "targets.json").write_text(
        json.dumps([{"key": "FRB_ATEL_TEST", "ra_deg": 180.0, "dec_deg": -30.0, "dm": 410.0}]),
        encoding="utf-8",
    )
    (root / "reports" / "digest_2026-12-26.html").write_text(
        "<html><body><h1>CHARTS Daily Digest 2026-12-26</h1></body></html>",
        encoding="utf-8",
    )

    return ViewerConfig(
        kotekan_url="http://127.0.0.1:59999",  # unreachable -> verifies graceful offline fallback
        campaign_root=root,
        ledger_db=db_path,
        state_json=root / "state.json",
        targets_json=root / "targets.json",
        results_root=root / "results",
        reports_dir=root / "reports",
        enable_remote_storage_probe=False,
    )


def test_parse_cpu_list_and_dpdk_prometheus() -> None:
    assert parse_cpu_list("10-12,26,28-29") == (10, 11, 12, 26, 28, 29)
    prom = """
# HELP kotekan_dpdk_nic_link_up
kotekan_dpdk_nic_link_up{stage_name="/dpdk",port="0"} 1.000000 1798309724
kotekan_dpdk_nic_link_up{stage_name="/dpdk",port="1"} 1.000000 1798309724
kotekan_dpdk_nic_rx_missed_total{stage_name="/dpdk",port="0"} 100.0 1798309724
kotekan_dpdk_nic_rx_missed_total{stage_name="/dpdk",port="1"} 250.0 1798309724
kotekan_dpdk_nic_rx_errors_total{stage_name="/dpdk",port="0"} 0.0 1798309724
kotekan_dpdk_nic_rx_nombuf_total{stage_name="/dpdk",port="1"} 0.0 1798309724
"""
    parsed = parse_dpdk_prometheus_metrics(prom)
    assert parsed["ports_up"] == 2
    assert parsed["rx_missed_total"] == 350
    assert parsed["rx_errors_total"] == 0
    assert len(parsed["ports"]) == 2


@pytest.mark.parametrize("n_beams", [8, 64])
def test_sky_projection_scales_8_and_64_beams(n_beams: int) -> None:
    beams = [
        {"beam_id": i, "role": "science", "target": f"B{i}", "ra_deg": (i * 5.0) % 360.0, "dec_deg": -33.0}
        for i in range(n_beams)
    ]
    snap = compute_sky_snapshot(beams, lat_deg=-33.42, lon_deg=-70.86, unix_s=1798309000.0)
    assert len(snap["beams"]) == n_beams
    assert len(snap["galactic_plane"]) == 72
    assert "alt_deg" in snap["sun"] and "az_deg" in snap["sun"]
    for b in snap["beams"]:
        assert -90.0 <= b["alt_deg"] <= 90.0
        assert 0.0 <= b["az_deg"] < 360.0


def test_portal_api_vetting_persistence_pulsars_scorecard_and_64_beams(tmp_path: Path) -> None:
    cfg = _seed_campaign_env(tmp_path, n_beams=64)
    app = create_app(cfg, enable_poller=False)
    with TestClient(app) as client:
        # 1. HTML index & Health
        r_idx = client.get("/")
        assert r_idx.status_code == 200
        assert "CHARTS Observatory Portal" in r_idx.text

        r_h = client.get("/api/health")
        assert r_h.status_code == 200
        assert r_h.json()["ledger_exists"] is True

        # 2. Live telemetry gracefully degrades when Kotekan is offline and returns all 64 beams
        r_live = client.get("/api/live")
        assert r_live.status_code == 200
        live = r_live.json()
        assert live["kotekan_online"] is False
        assert live["max_beams"] == 64
        assert len(live["sky"]["beams"]) == 64

        # 3. Targets inspect & reload
        r_tg = client.post("/api/targets/reload")
        assert r_tg.status_code == 200
        assert r_tg.json()["count"] == 1

        # 4. Candidate list, detail with cutout + bowtie, and persistent vetting write-back
        r_cands = client.get("/api/candidates", params={"target": "FRB20171019A"})
        assert r_cands.status_code == 200
        assert r_cands.json()["count"] == 1

        r_det = client.get("/api/candidates/cand_frb_1")
        assert r_det.status_code == 200
        det = r_det.json()
        assert len(det["cutout"]["dyn_spec"]) > 0
        assert len(det["cutout"]["bowtie"]) == 25

        r_vet = client.post(
            "/api/candidates/cand_frb_1/vet",
            json={"label": "rfi", "notes": "Narrowband streaks + high veto ratio", "operator": "fpalma"},
        )
        assert r_vet.status_code == 200
        assert r_vet.json()["candidate"]["vetting_label"] == "rfi"

        # Verify persisted in campaign.db AND vetting.jsonl!
        r_det2 = client.get("/api/candidates/cand_frb_1")
        assert r_det2.json()["candidate"]["vetting_label"] == "rfi"
        vet_jsonl = cfg.ledger_db.parent / "vetting.jsonl"
        assert vet_jsonl.is_file()
        assert "Narrowband streaks" in vet_jsonl.read_text(encoding="utf-8")

        # 5. Pulsar timing, glitch alerts & fold diagnostics
        r_psrs = client.get("/api/pulsars")
        assert r_psrs.status_code == 200
        assert r_psrs.json()["pulsars"][0]["pulsar"] == "J0835-4510"

        r_hist = client.get("/api/pulsars/J0835-4510/history")
        assert r_hist.status_code == 200
        assert len(r_hist.json()["transits"]) == 1
        assert len(r_hist.json()["alerts"]) == 1

        r_fold = client.get("/api/pulsars/fold/f_vela_1")
        assert r_fold.status_code == 200
        assert len(r_fold.json()["diagnostics"]["profile"]) == 128

        # 6. Scorecard & archived daily digest
        r_sc = client.get("/api/scorecard", params={"date_utc": "2026-12-26"})
        assert r_sc.status_code == 200
        sc = r_sc.json()
        assert len(sc["daily_exposure"]) == 1
        assert len(sc["canary_history"]) == 1
        assert len(sc["digests"]) == 1

        r_dig = client.get("/api/digests/2026-12-26")
        assert r_dig.status_code == 200
        assert "CHARTS Daily Digest 2026-12-26" in r_dig.text


def test_viewer_oom_bounds_cutout_size_bowtie_and_semaphore(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from viewer import cutouts as cutouts_mod

    # 1) Huge .npz above MAX_NPZ_BYTES is safely rejected (returns None) without loading into RAM
    big_npz = tmp_path / "huge.npz"
    np.savez(big_npz, dyn_spec=np.zeros((8, 16), dtype=np.float32))
    monkeypatch.setattr(cutouts_mod, "MAX_NPZ_BYTES", 10)
    assert cutouts_mod.load_candidate_cutout(big_npz) is None
    assert cutouts_mod.load_fold_diagnostics(big_npz) is None
    monkeypatch.setattr(cutouts_mod, "MAX_NPZ_BYTES", 128 * 1024 * 1024)

    # 2) Large dynamic spectrum (> MAX_BOWTIE_CHANNELS x MAX_BOWTIE_TIME_BINS) downsamples cleanly
    wide_npz = tmp_path / "wide.npz"
    n_ch, n_t = 512, 2048
    np.savez(
        wide_npz,
        dyn_spec=np.random.default_rng(0).normal(0.0, 1.0, (n_ch, n_t)).astype(np.float32),
        freqs_mhz=np.linspace(300.0, 480.0, n_ch),
        times_rel_s=np.linspace(-0.5, 0.5, n_t),
        dm=np.float64(68.0),
    )
    res = cutouts_mod.load_candidate_cutout(wide_npz)
    assert res is not None
    assert len(res["bowtie"]) == 25
    assert len(res["bowtie"][0]) <= 129

    # 3) Server exposes concurrency semaphore and poller enforces MAX_WS_CLIENTS
    cfg = _seed_campaign_env(tmp_path, n_beams=8)
    app = create_app(cfg, enable_poller=False)
    assert hasattr(app.state, "npz_sem")
    assert app.state.poller.MAX_WS_CLIENTS == 64
    assert app.state.poller.can_accept_ws() is True
