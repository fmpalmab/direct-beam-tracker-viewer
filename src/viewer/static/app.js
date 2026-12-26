(() => {
  const ROLE_COLORS = {
    frb_repeater: "#38bdf8",
    magnetar: "#f97316",
    rrat: "#a855f7",
    pulsar_gp: "#eab308",
    pulsar_timing: "#22c55e",
    science: "#38bdf8",
    canary: "#14b8a6",
    veto: "#94a3b8",
  };

  let activeTab = "live";
  let liveSnap = null;
  let candidates = [];
  let selectedCandIdx = -1;
  let currentCandId = null;
  let selectedPulsar = null;

  const $ = (id) => document.getElementById(id);

  // ---------------- Tabs ----------------
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeTab = btn.dataset.tab;
      document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${activeTab}`));
      if (activeTab === "vetting") loadCandidates();
      if (activeTab === "pulsars") loadPulsars();
      if (activeTab === "scorecard") loadScorecard();
    });
  });

  // ---------------- Sky Map Canvas (scales cleanly 8..64 beams) ----------------
  function drawSkyMap(sky, minElevDeg = 25) {
    const canvas = $("sky-canvas");
    if (!canvas || !sky) return;
    const ctx = canvas.getContext("2d");
    const w = canvas.width, h = canvas.height;
    const cx = w / 2, cy = h / 2, R = Math.min(w, h) * 0.44;
    ctx.clearRect(0, 0, w, h);

    const altAzToXY = (alt, az) => {
      const r = R * (1 - Math.max(0, Math.min(90, alt)) / 90);
      const rad = (az * Math.PI) / 180;
      // N at top, E to left (astronomical sky view)
      return [cx - r * Math.sin(rad), cy - r * Math.cos(rad)];
    };

    // Altitude rings (0, 25, 45, 60, 75 deg)
    [0, minElevDeg, 45, 60, 75].forEach((alt) => {
      const r = R * (1 - alt / 90);
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.strokeStyle = alt === minElevDeg ? "#f59e0b" : "#1e293b";
      ctx.setLineDash(alt === minElevDeg ? [5, 4] : []);
      ctx.lineWidth = alt === minElevDeg ? 1.5 : 1;
      ctx.stroke();
      ctx.setLineDash([]);
      if (alt > 0) {
        ctx.fillStyle = alt === minElevDeg ? "#f59e0b" : "#64748b";
        ctx.font = "10px monospace";
        ctx.fillText(`${alt}°`, cx + 4, cy - r + 11);
      }
    });

    // Cardinal lines & labels
    ctx.strokeStyle = "#1e293b";
    ctx.beginPath();
    ctx.moveTo(cx - R, cy); ctx.lineTo(cx + R, cy);
    ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy + R);
    ctx.stroke();
    ctx.fillStyle = "#94a3b8";
    ctx.font = "bold 12px monospace";
    ctx.fillText("N", cx - 4, cy - R - 6);
    ctx.fillText("S", cx - 4, cy + R + 14);
    ctx.fillText("E", cx - R - 14, cy + 4);
    ctx.fillText("W", cx + R + 6, cy + 4);

    // Galactic plane overlay
    const gp = (sky.galactic_plane || []).filter((p) => p.alt_deg >= 0);
    if (gp.length > 1) {
      ctx.fillStyle = "rgba(148, 163, 184, 0.35)";
      gp.forEach((p) => {
        const [x, y] = altAzToXY(p.alt_deg, p.az_deg);
        ctx.beginPath();
        ctx.arc(x, y, 2, 0, Math.PI * 2);
        ctx.fill();
      });
    }

    // Sun
    if (sky.sun && sky.sun.alt_deg > -5) {
      const [sx, sy] = altAzToXY(Math.max(0, sky.sun.alt_deg), sky.sun.az_deg);
      ctx.beginPath();
      ctx.arc(sx, sy, 8, 0, Math.PI * 2);
      ctx.fillStyle = "#facc15";
      ctx.fill();
      ctx.fillStyle = "#fef08a";
      ctx.font = "10px monospace";
      ctx.fillText(`SUN ${sky.sun.alt_deg.toFixed(0)}°`, sx + 10, sy + 3);
    }

    // Beams (cleanly scales from 8 to 64 beams!)
    const beams = sky.beams || [];
    const compact = beams.length > 16;
    beams.forEach((b) => {
      const alt = b.alt_deg ?? 45;
      const az = b.az_deg ?? 0;
      const [x, y] = altAzToXY(Math.max(0, alt), az);
      const col = ROLE_COLORS[b.role] || "#38bdf8";
      const rad = compact ? 5 : 9;

      if (b.recording_job) {
        ctx.beginPath();
        ctx.arc(x, y, rad + 4, 0, Math.PI * 2);
        ctx.strokeStyle = "#ef4444";
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(x, y, rad, 0, Math.PI * 2);
      ctx.fillStyle = col;
      ctx.fill();
      ctx.fillStyle = "#020617";
      ctx.font = compact ? "bold 8px monospace" : "bold 10px monospace";
      ctx.textAlign = "center";
      ctx.fillText(String(b.beam_id), x, y + 3);
      ctx.textAlign = "left";
      if (!compact) {
        ctx.fillStyle = "#e2e8f0";
        ctx.font = "10px monospace";
        ctx.fillText(b.target || `b${b.beam_id}`, x + 12, y + 3);
      }
    });
  }

  // ---------------- Live View Rendering ----------------
  function renderLive(snap) {
    liveSnap = snap;
    $("conn-dot").classList.toggle("online", !!snap.kotekan_online);
    $("node-badge").textContent = `${snap.node_id} • sb [${(snap.subbands || []).join(",")}]`;
    $("beam-badge").textContent = `${snap.max_beams} beams`;
    $("ant-badge").textContent = `${snap.active_antennas_count || 0} ants`;
    $("utc-clock").textContent = snap.ts_utc || "--";
    if (snap.sky) {
      const h = Math.floor(snap.sky.lst_hours || 0);
      const m = Math.floor(((snap.sky.lst_hours || 0) - h) * 60);
      $("lst-clock").textContent = `LST ${String(h).padStart(2, "0")}h${String(m).padStart(2, "0")}m`;
      drawSkyMap(snap.sky, snap.min_elevation_deg || 25);
    }

    $("kpi-status").textContent = snap.campaign_status || "--";
    $("kpi-post").textContent = `post: ${snap.postprocess_status || "idle"}${snap.postprocess_target ? " (" + snap.postprocess_target + ")" : ""}`;

    const dpdk = snap.dpdk;
    if (dpdk) {
      const drops = (dpdk.rx_missed_delta || 0) + (dpdk.rx_lost_delta || 0);
      $("kpi-dpdk").textContent = `${drops} / tick`;
      $("kpi-dpdk").style.color = drops === 0 ? "#22c55e" : "#ef4444";
      $("kpi-dpdk-sub").textContent = `err=${dpdk.rx_errors_delta || 0} nombuf=${dpdk.rx_nombuf_delta || 0} links=${dpdk.ports_up || 0}`;
    } else {
      $("kpi-dpdk").textContent = snap.kotekan_online ? "--" : "OFFLINE";
    }

    const trig = snap.trigger || {};
    const ring = trig.ring_buffer || {};
    $("kpi-ring").textContent = ring.available_span_s != null ? `${Number(ring.available_span_s).toFixed(1)} s` : "--";
    $("kpi-ring-sub").textContent = `${Number(ring.ring_gib || 0).toFixed(1)} GiB RAM • ${trig.auto_dumps_written || 0} auto / ${trig.manual_dumps_written || 0} man`;

    const cal = snap.calibration || {};
    $("kpi-cal").textContent = cal.cal_sun_age_h != null ? `Sun ${cal.cal_sun_age_h}h ago` : "--";
    const can = snap.canary || {};
    $("kpi-canary").textContent = can.target ? `canary ${can.target}: ${can.status}` : "canary: --";

    // Beams table
    const tbody = $("beam-table").querySelector("tbody");
    tbody.innerHTML = "";
    ((snap.sky && snap.sky.beams) || []).forEach((b) => {
      const tr = document.createElement("tr");
      const recBadge = b.recording_job ? `<span class="badge lbl-followup">REC</span>` : `<span class="muted">idle</span>`;
      tr.innerHTML = `<td><b>${b.beam_id}</b></td><td>${b.role}</td><td>${b.target}</td>`
        + `<td>${b.alt_deg != null ? b.alt_deg.toFixed(1) + "°" : "--"} / ${b.az_deg != null ? b.az_deg.toFixed(0) + "°" : "--"}</td>`
        + `<td>${b.target_dm ? Number(b.target_dm).toFixed(1) : "--"}</td><td>${recBadge}</td>`;
      tbody.appendChild(tr);
    });

    // Active jobs
    const jobsDiv = $("jobs-list");
    const j1 = (snap.tier1_jobs || []).map((j) => ({ tier: "Tier-1 BB", ...j }));
    const j2 = (snap.tier2_jobs || []).map((j) => ({ tier: "Tier-2 FB", ...j }));
    const allJobs = [...j1, ...j2];
    jobsDiv.innerHTML = allJobs.length
      ? allJobs.map((j) => {
          const fw = Array.isArray(j.files_written) ? j.files_written[0] : 0;
          return `<div class="job-chip"><span><b>[${j.tier}]</b> ${j.job_name} (beams=[${(j.beam_ids || []).join(",")}])</span>`
            + `<span class="muted">${fw}/${j.n_files} files • ${Number(j.elapsed_s || 0).toFixed(0)}s</span></div>`;
        }).join("")
      : `<div class="muted">No active recording jobs</div>`;

    // Storage bars
    const sbDiv = $("storage-bars");
    sbDiv.innerHTML = (snap.storage || []).map((s) => {
      const cls = s.used_pct >= 90 ? "bad" : (s.used_pct >= 78 ? "warn" : "");
      return `<div class="sbar-row"><span>${s.mount}</span>`
        + `<div class="sbar-track"><div class="sbar-fill ${cls}" style="width:${Math.min(100, s.used_pct)}%"></div></div>`
        + `<span class="muted">${s.free_gib} GiB free (${s.used_pct}%)</span></div>`;
    }).join("");

    // Real-time trigger alerts feed
    const eng = trig.engine || {};
    $("trigger-stats-line").textContent =
      `alerts=${trig.total_dispersed_alerts || 0} | rej: dm0=${eng.rejected_dm0 || 0} veto=${eng.rejected_veto || 0} sub=${eng.rejected_subband || 0} | ch=${eng.active_channels || 0}`;
    const alerts = [...(trig.recent_alerts || []), ...(trig.recent_dumps || [])].slice(-10).reverse();
    $("alerts-feed").innerHTML = alerts.length
      ? alerts.map((a) => `<div class="alert-item"><span><b>${a.target || "beam_" + a.beam_id}</b> [${a.trigger_type || "auto"}] DM=${Number(a.dm || 0).toFixed(1)} S/N=${Number(a.snr || 0).toFixed(1)}</span>`
          + `<span class="muted">${a.toa_utc || a.created_utc || ""}</span></div>`).join("")
      : `<div class="muted">No real-time trigger alerts yet — engine armed on 18.75 kHz full band.</div>`;
  }

  // ---------------- Heatmaps & Line Charts ----------------
  function drawHeatmap(canvasId, mat, titleX = "", titleY = "") {
    const c = $(canvasId);
    if (!c) return;
    const ctx = c.getContext("2d");
    const w = c.width, h = c.height;
    ctx.fillStyle = "#020617";
    ctx.fillRect(0, 0, w, h);
    if (!mat || !mat.length || !mat[0].length) {
      ctx.fillStyle = "#64748b";
      ctx.font = "12px monospace";
      ctx.fillText("No cutout matrix available", 16, h / 2);
      return;
    }
    const rows = mat.length, cols = mat[0].length;
    let vmin = Infinity, vmax = -Infinity;
    for (let r = 0; r < rows; r++) {
      for (let k = 0; k < cols; k++) {
        const v = mat[r][k];
        if (v < vmin) vmin = v;
        if (v > vmax) vmax = v;
      }
    }
    const span = Math.max(1e-6, vmax - vmin);
    const img = ctx.createImageData(cols, rows);
    for (let r = 0; r < rows; r++) {
      // High frequency at top
      const srcRow = mat[rows - 1 - r];
      for (let k = 0; k < cols; k++) {
        const t = Math.max(0, Math.min(1, (srcRow[k] - vmin) / span));
        const idx = (r * cols + k) * 4;
        // Inferno-like palette
        img.data[idx + 0] = Math.floor(255 * Math.min(1, t * 1.6));
        img.data[idx + 1] = Math.floor(255 * Math.pow(t, 1.8));
        img.data[idx + 2] = Math.floor(255 * Math.sin(t * Math.PI) * 0.7);
        img.data[idx + 3] = 255;
      }
    }
    const off = document.createElement("canvas");
    off.width = cols; off.height = rows;
    off.getContext("2d").putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, 0, 0, w, h);
    if (titleX || titleY) {
      ctx.fillStyle = "rgba(2,6,23,0.7)";
      ctx.fillRect(4, 4, 175, 18);
      ctx.fillStyle = "#e2e8f0";
      ctx.font = "10px monospace";
      ctx.fillText(`${titleY} ${titleX}`, 8, 16);
    }
  }

  function drawLineSeries(canvasId, seriesList, yLabel = "") {
    const c = $(canvasId);
    if (!c) return;
    const ctx = c.getContext("2d");
    const w = c.width, h = c.height;
    ctx.fillStyle = "#020617";
    ctx.fillRect(0, 0, w, h);
    const valid = seriesList.filter((s) => s.values && s.values.length > 0);
    if (!valid.length) {
      ctx.fillStyle = "#64748b";
      ctx.font = "12px monospace";
      ctx.fillText("No data", 16, h / 2);
      return;
    }
    let vmin = Infinity, vmax = -Infinity;
    valid.forEach((s) => s.values.forEach((v) => { if (v != null && isFinite(v)) { vmin = Math.min(vmin, v); vmax = Math.max(vmax, v); } }));
    if (!isFinite(vmin)) return;
    if (vmax === vmin) { vmax += 1; vmin -= 1; }
    const padL = 38, padR = 10, padT = 18, padB = 18;
    const pw = w - padL - padR, ph = h - padT - padB;

    ctx.strokeStyle = "#1e293b";
    ctx.strokeRect(padL, padT, pw, ph);
    ctx.fillStyle = "#94a3b8";
    ctx.font = "10px monospace";
    ctx.fillText(vmax.toFixed(1), 4, padT + 8);
    ctx.fillText(vmin.toFixed(1), 4, h - padB);
    if (yLabel) ctx.fillText(yLabel, padL + 4, 12);

    valid.forEach((s) => {
      ctx.beginPath();
      ctx.strokeStyle = s.color || "#38bdf8";
      ctx.lineWidth = 1.6;
      const n = s.values.length;
      let started = false;
      for (let i = 0; i < n; i++) {
        const v = s.values[i];
        if (v == null || !isFinite(v)) continue;
        const x = padL + (n > 1 ? (i / (n - 1)) * pw : pw / 2);
        const y = padT + (1 - (v - vmin) / (vmax - vmin)) * ph;
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.stroke();
    });
  }

  // ---------------- View 2: Candidate Vetting ----------------
  async function loadCandidates() {
    const params = new URLSearchParams();
    if ($("f-date").value.trim()) params.set("date_utc", $("f-date").value.trim());
    if ($("f-target").value.trim()) params.set("target", $("f-target").value.trim());
    if ($("f-snr").value.trim()) params.set("min_snr", $("f-snr").value.trim());
    if ($("f-label").value) params.set("label", $("f-label").value);
    if ($("f-tier").value) params.set("tier", $("f-tier").value);
    const r = await fetch(`/api/candidates?${params.toString()}`);
    const data = await r.json();
    candidates = data.candidates || [];
    const unvet = candidates.filter((c) => c.vetting_label === "unvetted").length;
    $("unvetted-pill").textContent = String(unvet);
    renderCandidateTable();
    if (candidates.length > 0 && (selectedCandIdx < 0 || selectedCandIdx >= candidates.length)) {
      selectCandidate(0);
    }
  }

  function renderCandidateTable() {
    const tbody = $("cand-table").querySelector("tbody");
    tbody.innerHTML = "";
    candidates.forEach((c, idx) => {
      const tr = document.createElement("tr");
      if (idx === selectedCandIdx) tr.classList.add("selected");
      tr.innerHTML = `<td>${(c.t_peak_utc || "").slice(11, 19)}</td><td><b>${c.target}</b></td>`
        + `<td>${Number(c.snr).toFixed(2)}</td><td>${Number(c.dm).toFixed(1)}</td>`
        + `<td>${Number(c.width_ms).toFixed(1)}</td><td>${Number(c.veto_ratio || 0).toFixed(2)}</td>`
        + `<td><span class="badge lbl-${c.vetting_label}">${c.vetting_label}</span></td>`;
      tr.addEventListener("click", () => selectCandidate(idx));
      tbody.appendChild(tr);
    });
  }

  async function selectCandidate(idx) {
    if (idx < 0 || idx >= candidates.length) return;
    selectedCandIdx = idx;
    currentCandId = candidates[idx].cand_id;
    renderCandidateTable();
    const r = await fetch(`/api/candidates/${encodeURIComponent(currentCandId)}`);
    const data = await r.json();
    const c = data.candidate;
    const cut = data.cutout;

    $("vet-title").textContent = `${c.target} • S/N=${Number(c.snr).toFixed(2)} • DM=${Number(c.dm).toFixed(2)} [${c.tier}]`;
    $("vet-notes").value = c.vetting_notes || "";
    const bbTxt = c.baseband_dump_id ? `DUMPED (${c.baseband_dump_id})` : "none";
    $("vet-metrics").innerHTML = [
      ["Peak UTC", c.t_peak_utc],
      ["Width", `${Number(c.width_ms).toFixed(2)} ms`],
      ["DM=0 / Ratio", `${Number(c.snr_dm0).toFixed(2)} / ${Number(c.dm0_ratio).toFixed(2)}`],
      ["Veto S/N / Ratio", `${Number(c.veto_snr).toFixed(2)} / ${Number(c.veto_ratio).toFixed(2)}`],
      ["DM Sharpness", Number(c.dm_sharpness || 0).toFixed(2)],
      ["Min LOO S/N", Number(c.min_loo_snr || 0).toFixed(2)],
      ["Fluence", c.fluence_jy_ms != null ? `${Number(c.fluence_jy_ms).toFixed(1)} Jy ms` : "—"],
      ["Tier-1 Baseband", bbTxt],
    ].map(([k, v]) => `<div class="vm"><div class="k">${k}</div><div class="v">${v}</div></div>`).join("");

    drawHeatmap("cand-dyn", cut ? cut.dyn_spec : [], cut ? `${cut.freq_min_mhz}-${cut.freq_max_mhz} MHz` : "");
    drawHeatmap("cand-bowtie", cut ? cut.bowtie : [], cut && cut.bowtie_dms && cut.bowtie_dms.length ? `DM ${cut.bowtie_dms[0]}..${cut.bowtie_dms[cut.bowtie_dms.length - 1]}` : "");
    drawLineSeries("cand-prof", [
      { values: cut ? cut.profile : [], color: "#38bdf8" },
      { values: cut ? cut.veto_series : [], color: "#ef4444" },
      { values: cut ? cut.dm0_series : [], color: "#f59e0b" },
    ], "Profile (blue) / Veto (red)");
    drawLineSeries("cand-subband", [{ values: c.subband_snrs || [], color: "#22c55e" }], "4-Subband S/N");
  }

  async function applyVetLabel(label) {
    if (!currentCandId) return;
    const notes = $("vet-notes").value || "";
    const r = await fetch(`/api/candidates/${encodeURIComponent(currentCandId)}/vet`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label, notes, operator: "operator" }),
    });
    if (r.ok) {
      const updated = (await r.json()).candidate;
      if (selectedCandIdx >= 0 && selectedCandIdx < candidates.length) {
        candidates[selectedCandIdx].vetting_label = updated.vetting_label;
        candidates[selectedCandIdx].vetting_notes = updated.vetting_notes;
      }
      renderCandidateTable();
      const unvet = candidates.filter((c) => c.vetting_label === "unvetted").length;
      $("unvetted-pill").textContent = String(unvet);
    }
  }

  document.querySelectorAll("[data-vet]").forEach((btn) =>
    btn.addEventListener("click", () => applyVetLabel(btn.dataset.vet))
  );
  $("btn-save-notes").addEventListener("click", () => {
    if (selectedCandIdx >= 0) applyVetLabel(candidates[selectedCandIdx].vetting_label || "unvetted");
  });
  $("btn-filter-cands").addEventListener("click", loadCandidates);

  // Fast keyboard vetting shortcuts when Vetting tab is active
  document.addEventListener("keydown", (e) => {
    if (activeTab !== "vetting") return;
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName)) return;
    if (e.key === "j") selectCandidate(Math.min(candidates.length - 1, selectedCandIdx + 1));
    else if (e.key === "k") selectCandidate(Math.max(0, selectedCandIdx - 1));
    else if (e.key === "r") applyVetLabel("real");
    else if (e.key === "x") applyVetLabel("rfi");
    else if (e.key === "a") applyVetLabel("ambiguous");
    else if (e.key === "f") applyVetLabel("followup");
  });

  // ---------------- View 3: Pulsar Timing, ISM & Glitches ----------------
  async function loadPulsars() {
    const r = await fetch("/api/pulsars");
    const data = await r.json();
    const list = data.pulsars || [];
    const tbody = $("psr-table").querySelector("tbody");
    tbody.innerHTML = "";
    list.forEach((p) => {
      const tr = document.createElement("tr");
      if (p.pulsar === selectedPulsar) tr.classList.add("selected");
      tr.innerHTML = `<td><b>${p.pulsar}</b></td><td>${p.n_transits}</td>`
        + `<td>${Number(p.latest_sn || 0).toFixed(1)}</td>`
        + `<td>${p.latest_dm != null ? Number(p.latest_dm).toFixed(2) : "—"}</td>`
        + `<td>${p.latest_residual_ms != null ? Number(p.latest_residual_ms).toFixed(2) : "—"}</td>`
        + `<td>${p.active_alerts > 0 ? `<span class="badge lbl-rfi">${p.active_alerts}</span>` : "0"}</td>`;
      tr.addEventListener("click", () => selectPulsar(p.pulsar));
      tbody.appendChild(tr);
    });
    if (!selectedPulsar && list.length > 0) selectPulsar(list[0].pulsar);
  }

  async function selectPulsar(name) {
    selectedPulsar = name;
    $("psr-title").textContent = `Pulsar Timing & ISM — ${name}`;
    const r = await fetch(`/api/pulsars/${encodeURIComponent(name)}/history`);
    const data = await r.json();
    const trs = data.transits || [];
    const alerts = data.alerts || [];

    $("glitch-banners").innerHTML = alerts.slice(0, 5).map((a) =>
      `<div class="glitch-banner"><b>[${String(a.severity).toUpperCase()}] ${a.pulsar} (${a.alert_type})</b> — ${a.summary}</div>`
    ).join("");

    drawLineSeries("psr-sn-chart", [{ values: trs.map((t) => t.best_sn), color: "#22c55e" }], "Best S/N");
    drawLineSeries("psr-res-chart", [{ values: trs.map((t) => t.residual_ms), color: "#38bdf8" }], "Residual (ms)");
    drawLineSeries("psr-dm-chart", [{ values: trs.map((t) => t.best_dm), color: "#f97316" }], "Best DM");
    drawLineSeries("psr-ism-chart", [
      { values: trs.map((t) => t.scattering_tau_ms), color: "#a855f7" },
      { values: trs.map((t) => t.pre_pulse_dip_sigma), color: "#eab308" },
    ], "Tau400 (purple) / Pre-Dip (yellow)");

    const tbody = $("psr-transits-table").querySelector("tbody");
    tbody.innerHTML = "";
    trs.slice().reverse().slice(0, 25).forEach((t) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${t.obs_utc}</td><td>${Number(t.best_sn).toFixed(1)}</td>`
        + `<td>${t.best_dm != null ? Number(t.best_dm).toFixed(3) : "—"}</td>`
        + `<td>${t.residual_ms != null ? Number(t.residual_ms).toFixed(3) : "—"}</td>`
        + `<td>${t.scattering_tau_ms != null ? Number(t.scattering_tau_ms).toFixed(2) : "—"}</td>`
        + `<td>${t.pre_pulse_dip_sigma != null ? Number(t.pre_pulse_dip_sigma).toFixed(2) + "σ" : "—"}</td>`
        + `<td>${t.product}</td>`;
      tr.addEventListener("click", () => inspectFold(t.run_id));
      tbody.appendChild(tr);
    });
    if (trs.length > 0) inspectFold(trs[trs.length - 1].run_id);
  }

  async function inspectFold(runId) {
    const r = await fetch(`/api/pulsars/fold/${encodeURIComponent(runId)}`);
    if (!r.ok) return;
    const data = await r.json();
    const diag = data.diagnostics;
    drawLineSeries("fold-prof-canvas", [{ values: diag ? diag.profile : [], color: "#38bdf8" }], "Folded Profile");
    drawHeatmap("fold-wf-canvas", diag ? diag.waterfall : [], diag ? `${diag.freq_min_mhz}-${diag.freq_max_mhz} MHz` : "");
  }

  // ---------------- View 4: Exposure & Scorecard ----------------
  async function loadScorecard() {
    const r = await fetch("/api/scorecard");
    const data = await r.json();
    const dailyMap = {};
    (data.daily_exposure || []).forEach((e) => { dailyMap[e.target] = e.hours_on_sky; });
    const tbody = $("exp-table").querySelector("tbody");
    tbody.innerHTML = (data.cumulative_exposure || []).map((e) =>
      `<tr><td><b>${e.target}</b></td><td>${e.role}</td><td>${Number(dailyMap[e.target] || 0).toFixed(2)}</td>`
      + `<td>${Number(e.hours_on_sky || 0).toFixed(2)}</td><td>${e.n_days || 1}</td><td>${e.n_segments || 0}</td></tr>`
    ).join("") || `<tr><td colspan="6" class="muted">No exposure logged yet.</td></tr>`;

    const can = data.canary_history || [];
    drawLineSeries("canary-chart", [{ values: can.map((c) => c.sn_per_sqrt_min), color: "#14b8a6" }], "Canary S/N / sqrt(min)");
    const hh = data.health_history || [];
    drawLineSeries("health-chart", [
      { values: hh.map((h) => h.shm_free_gib), color: "#38bdf8" },
      { values: hh.map((h) => h.dpdk_rx_missed_delta), color: "#ef4444" },
    ], "/dev/shm free GiB (blue) / DPDK drops (red)");

    $("digests-list").innerHTML = (data.digests || []).map((d) =>
      `<a class="digest-link" href="${d.url}" target="_blank">Daily Digest ${d.date_utc}</a>`
    ).join("") || `<span class="muted">No static digests generated yet.</span>`;
  }

  // ---------------- Modals (Guarded Actions) ----------------
  $("btn-manual-dump").addEventListener("click", () => {
    $("md-result").textContent = "";
    $("modal-dump").classList.remove("hidden");
  });
  $("md-cancel").addEventListener("click", () => $("modal-dump").classList.add("hidden"));
  $("md-confirm").addEventListener("click", async () => {
    const body = {
      beam_id: parseInt($("md-beam").value || "0", 10),
      reason: $("md-reason").value || "operator_verification",
    };
    if ($("md-dm").value) body.dm = parseFloat($("md-dm").value);
    if ($("md-dur").value) body.duration_s = parseFloat($("md-dur").value);
    $("md-result").textContent = "Dispatching dump...";
    const r = await fetch("/api/actions/manual-dump", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const out = await r.json();
    $("md-result").textContent = r.ok ? `Accepted: ${out.event_id || "ok"}` : `Error: ${out.detail || r.status}`;
  });

  async function refreshTargetsModal() {
    const r = await fetch("/api/targets/reload", { method: "POST" });
    $("targets-pre").textContent = JSON.stringify(await r.json(), null, 2);
  }
  $("btn-targets-modal").addEventListener("click", () => {
    $("modal-targets").classList.remove("hidden");
    refreshTargetsModal();
  });
  $("tg-reload").addEventListener("click", refreshTargetsModal);
  $("tg-close").addEventListener("click", () => $("modal-targets").classList.add("hidden"));

  // ---------------- WebSocket + Initial Fetch ----------------
  async function boot() {
    try {
      const r = await fetch("/api/live");
      if (r.ok) renderLive(await r.json());
    } catch (_) {}
    try {
      const rc = await fetch("/api/candidates?label=unvetted&limit=200");
      if (rc.ok) $("unvetted-pill").textContent = String((await rc.json()).count || 0);
    } catch (_) {}
    connectWS();
  }

  function connectWS() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    ws.onmessage = (ev) => {
      try { renderLive(JSON.parse(ev.data)); } catch (_) {}
    };
    ws.onclose = () => setTimeout(connectWS, 3000);
    ws.onerror = () => ws.close();
  }

  boot();
})();
