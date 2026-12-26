# CHARTS Observatory & Candidate Vetting Portal (`direct-beam-tracker-viewer`)

Lightweight, SSH-port-forward-friendly FastAPI + Canvas2D observatory web portal tailored to the 24/7 dual-tier multi-beam CHARTS Kotekan pipeline (`charts-campaign.service` + `chartsBasebandTrigger` + `campaign.db` ledger).

## Four Integrated Views
1. **Live Multi-Beam Sky & Pipeline Control**: Interactive Alt-Az projection for 8–64 beams (role-coded, Sun, Galactic plane, 25° horizon limit, recording badges), DPDK steady-state drop counters, Tier-1 Host-RAM ring buffer & Tier-2 active jobs, storage bars (`/dev/shm`, NVMe, `/mnt/A02`, `/mnt/A01`, `/mnt/B00`), calibration/canary cards, and guarded operator actions (manual baseband dump & `targets.json` reload).
2. **Interactive Candidate Vetting Queue**: Keyboard-driven triage (`j`/`k` navigate, `r` real, `x` RFI, `a` ambiguous, `f` follow-up) with dedispersed dynamic spectrum, DM-vs-time bowtie, pulse profile vs. veto/DM=0, subband S/N, SEFD fluence, Tier-1 baseband dump status, and persistent write-back to `campaign.db` + `vetting.jsonl`.
3. **Pulsar Timing, ISM & Glitch Monitor**: Multi-day S/N, TOA residual, DM, scattering timescale `tau_400`, baseline pre-pulse dip trends, active glitch alert banners, and folded profile/waterfall inspection.
4. **Exposure & System Coherence Scorecard**: Daily & cumulative hours on-sky per target/role, dedicated canary `S/N / sqrt(min)` history, historical `/dev/shm` & DPDK health, and direct links to archived static daily HTML digests.

## Running (Pinned Strictly Off DPDK Cores)

```bash
# Direct CLI (pinned to non-DPDK cores 10-15,26-31)
./scripts/run_viewer.sh

# Or via systemd user/system service (AllowedCPUs=10-15,26-31)
# Access over SSH port-forward:
ssh -L 8088:localhost:8088 fpalma@ms-x01
# Open http://localhost:8088
```

## Development & Tests

```bash
uv sync --dev
uv run ruff check .
uv run pytest -q
```
