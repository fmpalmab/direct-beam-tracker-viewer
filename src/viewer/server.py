"""FastAPI server and CLI entrypoint for the CHARTS Unified Observatory & Vetting Portal."""

from __future__ import annotations

import asyncio

import argparse
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from viewer.config import ViewerConfig, parse_cpu_list, pin_process_off_dpdk
from viewer.cutouts import load_candidate_cutout, load_fold_diagnostics
from viewer.kotekan_client import KotekanClient
from viewer.ledger_store import VALID_VETTING_LABELS, LedgerStore
from viewer.poller import ObservatoryPoller

STATIC_DIR = Path(__file__).resolve().parent / "static"


class VettingRequest(BaseModel):
    label: str = Field(..., description="One of unvetted, real, rfi, ambiguous, followup")
    notes: str = Field(default="", max_length=2000)
    operator: str = Field(default="operator", max_length=64)


class ManualDumpRequest(BaseModel):
    beam_id: int = Field(default=0, ge=0, le=63)
    dm: float | None = Field(default=None, ge=0.0, le=2000.0)
    duration_s: float | None = Field(default=None, ge=0.1, le=30.0)
    target_name: str | None = Field(default=None, max_length=64)
    reason: str = Field(default="viewer_manual_test", max_length=128)


def create_app(cfg: ViewerConfig | None = None, *, enable_poller: bool = True) -> FastAPI:
    config = cfg or ViewerConfig.from_env()
    kotekan = KotekanClient(config.kotekan_url, timeout_s=config.http_timeout_s)
    store = LedgerStore(config)
    poller = ObservatoryPoller(config, kotekan, store)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if enable_poller:
            await poller.start()
        try:
            yield
        finally:
            if enable_poller:
                await poller.stop()
            await kotekan.aclose()

    app = FastAPI(
        title="CHARTS Observatory & Candidate Vetting Portal",
        version="2.0.0",
        lifespan=lifespan,
    )
    app.state.config = config
    app.state.kotekan = kotekan
    app.state.store = store
    app.state.poller = poller
    # Bound concurrent .npz / bowtie decodes so simultaneous browser tabs cannot spike RSS
    npz_sem = asyncio.Semaphore(2)
    app.state.npz_sem = npz_sem

    if STATIC_DIR.is_dir():
        app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

    @app.get("/", response_class=HTMLResponse)
    async def index() -> HTMLResponse:
        idx = STATIC_DIR / "index.html"
        if not idx.is_file():
            return HTMLResponse("<h1>CHARTS Portal UI missing</h1>", status_code=500)
        return HTMLResponse(idx.read_text(encoding="utf-8"))

    @app.get("/api/health")
    async def health() -> dict[str, Any]:
        snap = poller.latest_snapshot
        return {
            "status": "ok",
            "version": "2.0.0",
            "kotekan_online": bool(snap.get("kotekan_online", False)),
            "ledger_exists": config.ledger_db.is_file(),
            "node_id": snap.get("node_id", "node0"),
            "subbands": snap.get("subbands", [0, 1]),
        }

    @app.get("/api/live")
    async def live_telemetry() -> dict[str, Any]:
        if poller.latest_snapshot:
            return poller.latest_snapshot
        return await poller.poll_once()

    @app.get("/api/targets")
    async def get_targets() -> dict[str, Any]:
        return store.read_targets_json()

    @app.post("/api/targets/reload")
    async def reload_targets() -> dict[str, Any]:
        data = store.read_targets_json()
        data["reloaded"] = True
        return data

    @app.post("/api/actions/manual-dump")
    async def manual_dump(req: ManualDumpRequest) -> dict[str, Any]:
        payload: dict[str, Any] = {"beam_id": req.beam_id, "reason": req.reason}
        if req.dm is not None:
            payload["dm"] = req.dm
        if req.duration_s is not None:
            payload["duration_s"] = req.duration_s
        if req.target_name:
            payload["target_name"] = req.target_name
        try:
            return await kotekan.trigger_manual_dump(payload)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Kotekan manual trigger failed: {exc}") from exc

    @app.get("/api/candidates")
    async def list_candidates(
        date_utc: str | None = Query(default=None),
        target: str | None = Query(default=None),
        label: str | None = Query(default=None),
        tier: str | None = Query(default=None),
        min_snr: float | None = Query(default=None),
        limit: int = Query(default=250, ge=1, le=2000),
    ) -> dict[str, Any]:
        rows = store.list_candidates(
            date_utc=date_utc, target=target, label=label, tier=tier, min_snr=min_snr, limit=limit
        )
        return {"count": len(rows), "candidates": rows}

    @app.get("/api/candidates/{cand_id}")
    async def candidate_detail(cand_id: str) -> dict[str, Any]:
        cand = store.get_candidate(cand_id)
        if cand is None:
            raise HTTPException(status_code=404, detail="Candidate not found")
        async with npz_sem:
            cutout = await asyncio.to_thread(load_candidate_cutout, cand.get("cutout_npz_path"))
        return {"candidate": cand, "cutout": cutout}

    @app.post("/api/candidates/{cand_id}/vet")
    async def vet_candidate(cand_id: str, req: VettingRequest) -> dict[str, Any]:
        if req.label.strip().lower() not in VALID_VETTING_LABELS:
            raise HTTPException(status_code=400, detail=f"Invalid label {req.label!r}")
        try:
            updated = store.set_candidate_vetting(
                cand_id, req.label, notes=req.notes, operator=req.operator
            )
            return {"status": "ok", "candidate": updated}
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except FileNotFoundError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @app.get("/api/baseband-dumps")
    async def list_baseband_dumps(limit: int = Query(default=100, ge=1, le=500)) -> dict[str, Any]:
        dumps = store.list_baseband_dumps(limit=limit)
        return {"count": len(dumps), "dumps": dumps}

    @app.get("/api/pulsars")
    async def list_pulsars() -> dict[str, Any]:
        return {"pulsars": store.list_pulsars()}

    @app.get("/api/pulsars/{pulsar}/history")
    async def pulsar_history(pulsar: str, limit: int = Query(default=120, ge=1, le=500)) -> dict[str, Any]:
        return store.pulsar_history(pulsar, limit=limit)

    @app.get("/api/pulsars/fold/{run_id}")
    async def fold_detail(run_id: str) -> dict[str, Any]:
        row = store.get_fold_row(run_id)
        if row is None:
            raise HTTPException(status_code=404, detail="Fold run not found")
        async with npz_sem:
            diag = await asyncio.to_thread(load_fold_diagnostics, row.get("fold_npz_path"))
        return {"fold": row, "diagnostics": diag}

    @app.get("/api/scorecard")
    async def scorecard(date_utc: str | None = Query(default=None)) -> dict[str, Any]:
        return store.scorecard(date_utc=date_utc)

    @app.get("/api/digests")
    async def list_digests() -> dict[str, Any]:
        return {"digests": store.list_digests()}

    @app.get("/api/digests/{date_utc}", response_class=HTMLResponse)
    async def get_digest(date_utc: str) -> HTMLResponse:
        if len(date_utc) != 10 or "/" in date_utc or "\\" in date_utc:
            raise HTTPException(status_code=400, detail="Invalid date format (expected YYYY-MM-DD)")
        p = config.reports_dir / f"digest_{date_utc}.html"
        if not p.is_file():
            raise HTTPException(status_code=404, detail=f"Digest for {date_utc} not found")
        return HTMLResponse(p.read_text(encoding="utf-8"))

    @app.websocket("/ws")
    async def ws_endpoint(ws: WebSocket) -> None:
        if not poller.can_accept_ws():
            await ws.close(code=1013, reason="Too many active WebSocket clients")
            return
        await ws.accept()
        poller.register_ws(ws)
        try:
            if poller.latest_snapshot:
                await ws.send_json(poller.latest_snapshot)
            while True:
                await ws.receive_text()
        except WebSocketDisconnect:
            pass
        finally:
            poller.unregister_ws(ws)

    @app.exception_handler(ValueError)
    async def value_err_handler(_request: Any, exc: ValueError) -> JSONResponse:
        return JSONResponse(status_code=400, content={"detail": str(exc)})

    return app


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description="CHARTS 24/7 Multi-Beam Observatory & Vetting Portal")
    p.add_argument("--host", default=None)
    p.add_argument("--port", type=int, default=None)
    p.add_argument("--kotekan", dest="kotekan_url", default=None)
    p.add_argument("--campaign-root", type=Path, default=None)
    p.add_argument("--ledger-db", type=Path, default=None)
    p.add_argument("--poll-interval", type=float, default=None)
    p.add_argument("--cpu-affinity", default=None, help="Pin viewer strictly off DPDK CPUs (e.g. 10-15,26-31)")
    args = p.parse_args(argv)

    base = ViewerConfig.from_env()
    root = args.campaign_root or base.campaign_root
    cfg = ViewerConfig(
        host=args.host or base.host,
        port=args.port or base.port,
        kotekan_url=(args.kotekan_url or base.kotekan_url).rstrip("/"),
        campaign_root=root,
        ledger_db=args.ledger_db or (root / "ledger" / "campaign.db"),
        state_json=root / "state.json",
        targets_json=root / "targets.json",
        results_root=root / "results",
        reports_dir=root / "reports",
        poll_interval_s=args.poll_interval or base.poll_interval_s,
        cpu_affinity=parse_cpu_list(args.cpu_affinity) if args.cpu_affinity else base.cpu_affinity,
        enable_remote_storage_probe=base.enable_remote_storage_probe,
    )
    pin_process_off_dpdk(cfg.cpu_affinity)
    app = create_app(cfg)
    uvicorn.run(app, host=cfg.host, port=cfg.port, log_level="info")


if __name__ == "__main__":
    main()
