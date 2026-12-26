# AGENTS.md — CHARTS Observatory & Candidate Vetting Portal (`direct-beam-tracker-viewer`)

Operational and engineering guide for the unified FastAPI + Canvas2D web portal for the CHARTS 24/7 dual-tier multi-beam pipeline.

## Architecture
- **Live Data Sources**:
  - Kotekan REST API (`http://127.0.0.1:12048`): `/status`, `/metrics` (DPDK counters), `/direct_tracker/status`, `/direct_tracker/record`, `/direct_tracker/record_filterbank`, `/transient_trigger/status`, `/transient_trigger/manual_trigger`, `/antenna_mask/status`.
  - Campaign state & ledger (`/data/charts_campaign/`): `state.json`, `targets.json`, `ledger/campaign.db` (SQLite WAL), `ledger/vetting.jsonl`, `results/`, and `reports/digest_*.html`.
- **Backend (`src/viewer/`)**: `config.py`, `sky.py`, `kotekan_client.py`, `ledger_store.py`, `cutouts.py`, `poller.py`, `server.py`.
- **Frontend (`src/viewer/static/`)**: Zero-CDN dark observatory UI (`index.html`, `style.css`, `app.js`) with 4 views: Live Sky & Pipeline Control (8–64 beams), Interactive Candidate Vetting Queue (`r`/`x`/`a`/`f`/`j`/`k`), Pulsar Timing & Glitch Monitor, and Exposure & Coherence Scorecard.
- **CPU Isolation**: Strictly pinned off DPDK lcores (`3,4,5`) and SMT siblings (`19,20,21`) via `AllowedCPUs=10-15,26-31` and `os.sched_setaffinity`.

## Commands
```bash
# Lint & tests
uv run ruff check .
uv run pytest -q

# Run live (pinned off DPDK)
./scripts/run_viewer.sh
```
