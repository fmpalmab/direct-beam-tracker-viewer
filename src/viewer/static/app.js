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

  const FONT_MONO = '"JetBrains Mono", "Fira Code", ui-monospace, SFMono-Regular, Menlo, monospace';
  const FONT_SANS = 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

  let activeTab = "live";
  let liveSnap = null;
  let candidates = [];
  let selectedCandIdx = -1;
  let currentCandId = null;
  let selectedPulsar = null;

  // Keep last draw callback per canvas so tab switches & window resizes always re-render at exact HiDPI pixels
  const redrawRegistry = new Map();

  const $ = (id) => document.getElementById(id);

  // ---------------- HiDPI Canvas & Axis Utilities ----------------
  function setupHiDPI(canvas, fallbackW = 520, fallbackH = 220) {
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(260, Math.round(rect.width || canvas.clientWidth || fallbackW));
    const cssH = Math.max(170, Math.round(rect.height || canvas.clientHeight || fallbackH));
    const dpr = Math.max(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w: cssW, h: cssH };
  }

  function registerDraw(canvasId, fn) {
    redrawRegistry.set(canvasId, fn);
    fn();
  }

  function redrawAllVisible() {
    redrawRegistry.forEach((fn, id) => {
      const el = $(id);
      if (el && el.offsetParent !== null) fn();
    });
  }

  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(redrawAllVisible, 80);
  });

  function niceTicks(min, max, targetCount = 5) {
    if (!isFinite(min) || !isFinite(max)) return [0, 1];
    if (Math.abs(max - min) < 1e-12) {
      const delta = Math.abs(min) > 1e-6 ? Math.abs(min) * 0.2 : 1.0;
      min -= delta;
      max += delta;
    }
    const range = max - min;
    const rawStep = range / Math.max(2, targetCount - 1);
    const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const norm = rawStep / mag;
    let step = mag;
    if (norm >= 5) step = 5 * mag;
    else if (norm >= 2) step = 2 * mag;
    else if (norm >= 1.5) step = 1.5 * mag;

    const start = Math.ceil(min / step) * step;
    const ticks = [];
    for (let v = start; v <= max + step * 1e-6; v += step) {
      ticks.push(Math.abs(v) < 1e-12 ? 0 : v);
      if (ticks.length > 12) break;
    }
    if (ticks.length < 2) return [min, (min + max) / 2, max];
    return ticks;
  }

  function fmtNum(v, range) {
    if (!isFinite(v)) return "";
    const absR = Math.abs(range || 1);
    if (absR >= 100) return v.toFixed(0);
    if (absR >= 10) return v.toFixed(1);
    if (absR >= 1) return v.toFixed(2);
    return v.toFixed(3);
  }

  function shortUtcLabel(iso) {
    if (!iso || typeof iso !== "string") return "";
    // "2026-12-26T17:37:14Z" -> "12-26 17:37"
    if (iso.length >= 16 && iso.includes("T")) {
      return `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
    }
    return iso.slice(0, 12);
  }

  // Smooth 256-entry Inferno colormap LUT [r, g, b]
  const INFERNO_STOPS = [
    [0.0, [2, 4, 20]],
    [0.18, [40, 11, 84]],
    [0.36, [101, 21, 110]],
    [0.54, [159, 42, 99]],
    [0.72, [212, 72, 66]],
    [0.86, [245, 125, 21]],
    [0.95, [250, 194, 40]],
    [1.0, [252, 255, 164]],
  ];
  const INFERNO_LUT = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let s0 = INFERNO_STOPS[0], s1 = INFERNO_STOPS[INFERNO_STOPS.length - 1];
    for (let j = 0; j < INFERNO_STOPS.length - 1; j++) {
      if (t >= INFERNO_STOPS[j][0] && t <= INFERNO_STOPS[j + 1][0]) {
        s0 = INFERNO_STOPS[j];
        s1 = INFERNO_STOPS[j + 1];
        break;
      }
    }
    const u = s1[0] > s0[0] ? (t - s0[0]) / (s1[0] - s0[0]) : 0;
    INFERNO_LUT[i * 3 + 0] = Math.round(s0[1][0] + u * (s1[1][0] - s0[1][0]));
    INFERNO_LUT[i * 3 + 1] = Math.round(s0[1][1] + u * (s1[1][1] - s0[1][1]));
    INFERNO_LUT[i * 3 + 2] = Math.round(s0[1][2] + u * (s1[1][2] - s0[1][2]));
  }

  function robustMinMax(mat) {
    const flat = [];
    for (let r = 0; r < mat.length; r++) {
      const row = mat[r];
      for (let k = 0; k < row.length; k++) {
        const v = row[k];
        if (isFinite(v)) flat.push(v);
      }
    }
    if (!flat.length) return [0, 1];
    flat.sort((a, b) => a - b);
    const lo = flat[Math.floor(flat.length * 0.02)];
    const hi = flat[Math.min(flat.length - 1, Math.floor(flat.length * 0.995))];
    if (hi <= lo + 1e-9) return [flat[0], flat[flat.length - 1] + 1e-6];
    return [lo, hi];
  }

  // ---------------- Tabs ----------------
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeTab = btn.dataset.tab;
      document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${activeTab}`));
      requestAnimationFrame(() => {
        if (activeTab === "live" && liveSnap && liveSnap.sky) {
          drawSkyMap(liveSnap.sky, liveSnap.min_elevation_deg || 25);
        }
        if (activeTab === "vetting") loadCandidates();
        if (activeTab === "pulsars") loadPulsars();
        if (activeTab === "scorecard") loadScorecard();
      });
    });
  });

  // ---------------- 1. HiDPI Sky Map Canvas (scales cleanly 8..64 beams) ----------------
  function drawSkyMap(sky, minElevDeg = 25) {
    registerDraw("sky-canvas", () => {
      const canvas = $("sky-canvas");
      if (!canvas || !sky) return;
      const { ctx, w, h } = setupHiDPI(canvas, 520, 520);
      const cx = w / 2;
      const cy = h / 2 - 4;
      const R = Math.min(w, h) * 0.39;

      ctx.fillStyle = "#020617";
      ctx.fillRect(0, 0, w, h);

      // Subtle sky disc gradient
      const grad = ctx.createRadialGradient(cx, cy, 4, cx, cy, R);
      grad.addColorStop(0, "#0b1730");
      grad.addColorStop(1, "#020617");
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.fillStyle = grad;
      ctx.fill();

      const altAzToXY = (alt, az) => {
        const r = R * (1 - Math.max(0, Math.min(90, alt)) / 90);
        const rad = (az * Math.PI) / 180;
        // Astronomical sky view: N top, E left, S bottom, W right
        return [cx - r * Math.sin(rad), cy - r * Math.cos(rad)];
      };

      // Radial azimuth spokes every 30 deg
      for (let az = 0; az < 360; az += 30) {
        const [x1, y1] = altAzToXY(0, az);
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(x1, y1);
        ctx.strokeStyle = az % 90 === 0 ? "#334155" : "#132038";
        ctx.lineWidth = az % 90 === 0 ? 1.1 : 0.8;
        ctx.stroke();
        if (az % 90 !== 0) {
          const rad = (az * Math.PI) / 180;
          const lx = cx - (R + 16) * Math.sin(rad);
          const ly = cy - (R + 16) * Math.cos(rad);
          ctx.fillStyle = "#64748b";
          ctx.font = `11px ${FONT_MONO}`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(`${az}°`, lx, ly);
        }
      }

      // Altitude rings (0, 25 min-elev, 45, 60, 75 deg)
      [0, minElevDeg, 45, 60, 75].forEach((alt) => {
        const r = R * (1 - alt / 90);
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.strokeStyle = alt === minElevDeg ? "#f59e0b" : alt === 0 ? "#475569" : "#1e293b";
        ctx.setLineDash(alt === minElevDeg ? [6, 4] : []);
        ctx.lineWidth = alt === minElevDeg ? 1.8 : 1.0;
        ctx.stroke();
        ctx.setLineDash([]);
        if (alt > 0) {
          const lbl = alt === minElevDeg ? `${alt}° lim` : `${alt}°`;
          ctx.font = `600 11px ${FONT_MONO}`;
          const tw = ctx.measureText(lbl).width + 6;
          ctx.fillStyle = "rgba(2, 6, 23, 0.82)";
          ctx.fillRect(cx + 5, cy - r - 7, tw, 14);
          ctx.fillStyle = alt === minElevDeg ? "#fbbf24" : "#94a3b8";
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillText(lbl, cx + 8, cy - r);
        }
      });

      // Cardinal direction labels
      ctx.fillStyle = "#f1f5f9";
      ctx.font = `700 13px ${FONT_SANS}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("N (0°)", cx, cy - R - 16);
      ctx.fillText("S (180°)", cx, cy + R + 16);
      ctx.textAlign = "right";
      ctx.fillText("E (90°)", cx - R - 8, cy);
      ctx.textAlign = "left";
      ctx.fillText("W (270°)", cx + R + 8, cy);

      // Galactic plane curve
      const gp = (sky.galactic_plane || []).filter((p) => p.alt_deg >= 0);
      if (gp.length > 1) {
        ctx.strokeStyle = "rgba(148, 163, 184, 0.55)";
        ctx.lineWidth = 2.0;
        ctx.setLineDash([4, 4]);
        let prev = null;
        ctx.beginPath();
        gp.forEach((p) => {
          const [x, y] = altAzToXY(p.alt_deg, p.az_deg);
          if (prev && Math.hypot(x - prev[0], y - prev[1]) < R * 0.35) {
            ctx.lineTo(x, y);
          } else {
            ctx.moveTo(x, y);
          }
          prev = [x, y];
        });
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Sun
      if (sky.sun && sky.sun.alt_deg > -5) {
        const [sx, sy] = altAzToXY(Math.max(0, sky.sun.alt_deg), sky.sun.az_deg);
        ctx.beginPath();
        ctx.arc(sx, sy, 13, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(250, 204, 21, 0.22)";
        ctx.fill();
        ctx.beginPath();
        ctx.arc(sx, sy, 8, 0, Math.PI * 2);
        ctx.fillStyle = "#facc15";
        ctx.fill();
        ctx.fillStyle = "#fef08a";
        ctx.font = `700 12px ${FONT_MONO}`;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(`SUN ${sky.sun.alt_deg.toFixed(0)}°`, sx + 12, sy);
      }

      // Beams (scales cleanly 8..64 beams)
      const beams = sky.beams || [];
      const compact = beams.length > 16;
      beams.forEach((b) => {
        const alt = b.alt_deg ?? 45;
        const az = b.az_deg ?? 0;
        const [x, y] = altAzToXY(Math.max(0, alt), az);
        const col = ROLE_COLORS[b.role] || "#38bdf8";
        const rad = compact ? 6 : 10;

        if (b.recording_job) {
          ctx.beginPath();
          ctx.arc(x, y, rad + 4.5, 0, Math.PI * 2);
          ctx.strokeStyle = "#ef4444";
          ctx.lineWidth = 2.4;
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(x, y, rad, 0, Math.PI * 2);
        ctx.fillStyle = col;
        ctx.fill();
        ctx.strokeStyle = "#020617";
        ctx.lineWidth = 1.5;
        ctx.stroke();

        ctx.fillStyle = "#020617";
        ctx.font = compact ? `700 9px ${FONT_MONO}` : `700 11px ${FONT_MONO}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(b.beam_id), x, y + 0.5);

        if (!compact) {
          const label = b.target || `b${b.beam_id}`;
          ctx.font = `600 11.5px ${FONT_MONO}`;
          const tw = ctx.measureText(label).width;
          const placeLeft = x > cx + R * 0.45;
          const lx = placeLeft ? x - rad - 6 - tw : x + rad + 6;
          ctx.fillStyle = "rgba(2, 6, 23, 0.82)";
          ctx.fillRect(lx - 3, y - 8, tw + 6, 16);
          ctx.fillStyle = "#f1f5f9";
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillText(label, lx, y);
        }
      });

      // Bottom legend strip inside sky canvas
      ctx.font = `11px ${FONT_SANS}`;
      ctx.textAlign = "left";
      ctx.textBaseline = "bottom";
      ctx.fillStyle = "#94a3b8";
      ctx.fillText("Zenith = center  •  Horizon = outer ring  •  Red ring = REC  •  Dashed slate = Galactic plane", 10, h - 6);
    });
  }

  // ---------------- 2. HiDPI 2D Heatmap with Axes, Ticks, Units & Colorbar ----------------
  function drawHeatmap(canvasId, opts) {
    registerDraw(canvasId, () => {
      const c = $(canvasId);
      if (!c) return;
      const { ctx, w, h } = setupHiDPI(c, 520, 270);
      ctx.fillStyle = "#020617";
      ctx.fillRect(0, 0, w, h);

      const mat = opts && opts.matrix;
      if (!mat || !mat.length || !mat[0].length) {
        ctx.fillStyle = "#94a3b8";
        ctx.font = `13px ${FONT_SANS}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(opts && opts.emptyText ? opts.emptyText : "No 2D matrix available for this item", w / 2, h / 2);
        return;
      }

      const padL = 66, padR = 76, padT = 24, padB = 42;
      const pw = Math.max(80, w - padL - padR);
      const ph = Math.max(80, h - padT - padB);
      const rows = mat.length, cols = mat[0].length;
      const [vmin, vmax] = robustMinMax(mat);
      const span = Math.max(1e-6, vmax - vmin);

      // Render data pixels into offscreen bitmap
      const off = document.createElement("canvas");
      off.width = cols;
      off.height = rows;
      const octx = off.getContext("2d");
      const img = octx.createImageData(cols, rows);
      const flipY = opts.flipY !== false;
      for (let r = 0; r < rows; r++) {
        const srcRow = flipY ? mat[rows - 1 - r] : mat[r];
        for (let k = 0; k < cols; k++) {
          const t = Math.max(0, Math.min(1, (srcRow[k] - vmin) / span));
          const lutIdx = Math.min(255, Math.floor(t * 255)) * 3;
          const idx = (r * cols + k) * 4;
          img.data[idx + 0] = INFERNO_LUT[lutIdx + 0];
          img.data[idx + 1] = INFERNO_LUT[lutIdx + 1];
          img.data[idx + 2] = INFERNO_LUT[lutIdx + 2];
          img.data[idx + 3] = 255;
        }
      }
      octx.putImageData(img, 0, 0);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(off, padL, padT, pw, ph);

      // Optional vertical reference line (e.g. t = 0 ms)
      const xMin = opts.xMin != null ? opts.xMin : 0;
      const xMax = opts.xMax != null ? opts.xMax : cols;
      const yMin = opts.yMin != null ? opts.yMin : 0;
      const yMax = opts.yMax != null ? opts.yMax : rows;

      if (opts.vlineX != null && opts.vlineX >= xMin && opts.vlineX <= xMax && xMax > xMin) {
        const vx = padL + ((opts.vlineX - xMin) / (xMax - xMin)) * pw;
        ctx.save();
        ctx.strokeStyle = "rgba(56, 189, 248, 0.8)";
        ctx.lineWidth = 1.2;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(vx, padT);
        ctx.lineTo(vx, padT + ph);
        ctx.stroke();
        ctx.restore();
      }

      // Plot border
      ctx.strokeStyle = "#475569";
      ctx.lineWidth = 1.2;
      ctx.strokeRect(padL, padT, pw, ph);

      // X-axis ticks & labels
      const xTicks = niceTicks(xMin, xMax, 5);
      ctx.fillStyle = "#cbd5e1";
      ctx.font = `11.5px ${FONT_MONO}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      xTicks.forEach((xv) => {
        const x = padL + ((xv - xMin) / Math.max(1e-9, xMax - xMin)) * pw;
        if (x < padL - 2 || x > padL + pw + 2) return;
        ctx.strokeStyle = "#64748b";
        ctx.beginPath();
        ctx.moveTo(x, padT + ph);
        ctx.lineTo(x, padT + ph + 5);
        ctx.stroke();
        ctx.fillText(fmtNum(xv, xMax - xMin), x, padT + ph + 7);
      });
      if (opts.xLabel) {
        ctx.fillStyle = "#e2e8f0";
        ctx.font = `600 12px ${FONT_SANS}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";
        ctx.fillText(opts.xLabel, padL + pw / 2, h - 4);
      }

      // Y-axis ticks & labels
      const yTicks = niceTicks(yMin, yMax, 5);
      ctx.fillStyle = "#cbd5e1";
      ctx.font = `11.5px ${FONT_MONO}`;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      yTicks.forEach((yv) => {
        const frac = (yv - yMin) / Math.max(1e-9, yMax - yMin);
        const y = flipY ? padT + (1 - frac) * ph : padT + frac * ph;
        if (y < padT - 2 || y > padT + ph + 2) return;
        ctx.strokeStyle = "#64748b";
        ctx.beginPath();
        ctx.moveTo(padL - 5, y);
        ctx.lineTo(padL, y);
        ctx.stroke();
        ctx.fillText(fmtNum(yv, yMax - yMin), padL - 8, y);
      });
      if (opts.yLabel) {
        ctx.save();
        ctx.translate(15, padT + ph / 2);
        ctx.rotate(-Math.PI / 2);
        ctx.fillStyle = "#e2e8f0";
        ctx.font = `600 12px ${FONT_SANS}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(opts.yLabel, 0, 0);
        ctx.restore();
      }

      // Colorbar on right
      const cbX = padL + pw + 12;
      const cbW = 13;
      for (let py = 0; py < ph; py++) {
        const t = 1 - py / Math.max(1, ph - 1);
        const lutIdx = Math.min(255, Math.floor(t * 255)) * 3;
        ctx.fillStyle = `rgb(${INFERNO_LUT[lutIdx]},${INFERNO_LUT[lutIdx + 1]},${INFERNO_LUT[lutIdx + 2]})`;
        ctx.fillRect(cbX, padT + py, cbW, 1.5);
      }
      ctx.strokeStyle = "#475569";
      ctx.strokeRect(cbX, padT, cbW, ph);
      ctx.fillStyle = "#cbd5e1";
      ctx.font = `11px ${FONT_MONO}`;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(fmtNum(vmax, span), cbX + cbW + 5, padT + 4);
      ctx.fillText(fmtNum((vmin + vmax) / 2, span), cbX + cbW + 5, padT + ph / 2);
      ctx.fillText(fmtNum(vmin, span), cbX + cbW + 5, padT + ph - 3);
      if (opts.zLabel) {
        ctx.fillStyle = "#94a3b8";
        ctx.font = `600 11px ${FONT_SANS}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        ctx.fillText(opts.zLabel, cbX + cbW / 2 + 12, 6);
      }

      // Top subtitle (e.g. peak info)
      if (opts.subtitle) {
        ctx.fillStyle = "#94a3b8";
        ctx.font = `11.5px ${FONT_MONO}`;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(opts.subtitle, padL, 5);
      }
    });
  }

  // ---------------- 3. HiDPI Line / Scatter Chart (Full Axes, Grid, Legend, Dual-Y) ----------------
  function drawLineChart(canvasId, opts) {
    registerDraw(canvasId, () => {
      const c = $(canvasId);
      if (!c) return;
      const { ctx, w, h } = setupHiDPI(c, 520, 215);
      ctx.fillStyle = "#020617";
      ctx.fillRect(0, 0, w, h);

      const allSeries = (opts && opts.series) || [];
      const activeSeries = allSeries.filter(
        (s) => s.values && s.values.some((v) => v != null && isFinite(v))
      );
      if (!activeSeries.length) {
        ctx.fillStyle = "#94a3b8";
        ctx.font = `13px ${FONT_SANS}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(opts && opts.emptyText ? opts.emptyText : "No data recorded yet", w / 2, h / 2);
        return;
      }

      const leftSeries = activeSeries.filter((s) => s.yAxis !== "right");
      const rightSeries = activeSeries.filter((s) => s.yAxis === "right");
      const hasRight = rightSeries.length > 0;

      const padL = 64;
      const padR = hasRight ? 66 : 22;
      const padT = 32;
      const padB = 42;
      const pw = Math.max(80, w - padL - padR);
      const ph = Math.max(70, h - padT - padB);

      function getBounds(list, extraVal) {
        let lo = Infinity, hi = -Infinity;
        list.forEach((s) => s.values.forEach((v) => {
          if (v != null && isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
        }));
        if (extraVal != null && isFinite(extraVal)) {
          lo = Math.min(lo, extraVal);
          hi = Math.max(hi, extraVal);
        }
        if (!isFinite(lo)) return [0, 1];
        if (Math.abs(hi - lo) < 1e-9) {
          const pad = Math.abs(lo) > 1e-3 ? Math.abs(lo) * 0.15 : 1.0;
          return [lo - pad, hi + pad];
        }
        const m = (hi - lo) * 0.12;
        return [lo - m, hi + m];
      }

      const [lMin, lMax] = getBounds(leftSeries.length ? leftSeries : activeSeries, opts.refLineY);
      const [rMin, rMax] = hasRight ? getBounds(rightSeries, null) : [0, 1];

      // Background plot area
      ctx.fillStyle = "#060c1b";
      ctx.fillRect(padL, padT, pw, ph);

      // Horizontal gridlines & Left Y-axis ticks
      const lTicks = niceTicks(lMin, lMax, 5);
      ctx.font = `11.5px ${FONT_MONO}`;
      lTicks.forEach((yv) => {
        const y = padT + (1 - (yv - lMin) / Math.max(1e-9, lMax - lMin)) * ph;
        if (y < padT - 1 || y > padT + ph + 1) return;
        ctx.strokeStyle = "rgba(51, 65, 85, 0.55)";
        ctx.lineWidth = 0.8;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + pw, y);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.strokeStyle = "#64748b";
        ctx.beginPath();
        ctx.moveTo(padL - 5, y);
        ctx.lineTo(padL, y);
        ctx.stroke();

        ctx.fillStyle = hasRight && leftSeries[0] ? leftSeries[0].color : "#cbd5e1";
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillText(fmtNum(yv, lMax - lMin), padL - 8, y);
      });

      // Right Y-axis ticks (if dual-axis)
      if (hasRight) {
        const rTicks = niceTicks(rMin, rMax, 5);
        rTicks.forEach((yv) => {
          const y = padT + (1 - (yv - rMin) / Math.max(1e-9, rMax - rMin)) * ph;
          if (y < padT - 1 || y > padT + ph + 1) return;
          ctx.strokeStyle = "#64748b";
          ctx.beginPath();
          ctx.moveTo(padL + pw, y);
          ctx.lineTo(padL + pw + 5, y);
          ctx.stroke();
          ctx.fillStyle = rightSeries[0].color || "#f59e0b";
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillText(fmtNum(yv, rMax - rMin), padL + pw + 8, y);
        });
      }

      // Optional y = 0 dashed reference line
      if (opts.yZeroLine && lMin < 0 && lMax > 0) {
        const y0 = padT + (1 - (0 - lMin) / (lMax - lMin)) * ph;
        ctx.strokeStyle = "rgba(148, 163, 184, 0.5)";
        ctx.lineWidth = 1.0;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(padL, y0);
        ctx.lineTo(padL + pw, y0);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Optional reference horizontal line (e.g. Catalog DM)
      if (opts.refLineY != null && isFinite(opts.refLineY)) {
        const yr = padT + (1 - (opts.refLineY - lMin) / (lMax - lMin)) * ph;
        if (yr >= padT && yr <= padT + ph) {
          ctx.strokeStyle = "#94a3b8";
          ctx.lineWidth = 1.2;
          ctx.setLineDash([6, 4]);
          ctx.beginPath();
          ctx.moveTo(padL, yr);
          ctx.lineTo(padL + pw, yr);
          ctx.stroke();
          ctx.setLineDash([]);
          if (opts.refLineLabel) {
            ctx.fillStyle = "#cbd5e1";
            ctx.font = `11px ${FONT_MONO}`;
            ctx.textAlign = "right";
            ctx.textBaseline = "bottom";
            ctx.fillText(opts.refLineLabel, padL + pw - 6, yr - 3);
          }
        }
      }

      // X-axis coordinate mapping
      const maxN = Math.max(...activeSeries.map((s) => s.values.length));
      const useNumericX = opts.xMin != null && opts.xMax != null && opts.xMax > opts.xMin;

      // Vertical reference line (e.g. t = 0 ms)
      if (useNumericX && opts.vlineX != null && opts.vlineX >= opts.xMin && opts.vlineX <= opts.xMax) {
        const vx = padL + ((opts.vlineX - opts.xMin) / (opts.xMax - opts.xMin)) * pw;
        ctx.strokeStyle = "rgba(56, 189, 248, 0.55)";
        ctx.lineWidth = 1.1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(vx, padT);
        ctx.lineTo(vx, padT + ph);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Draw each series
      activeSeries.forEach((s) => {
        const isRight = s.yAxis === "right";
        const yLo = isRight ? rMin : lMin;
        const yHi = isRight ? rMax : lMax;
        const n = s.values.length;
        const pts = [];
        for (let i = 0; i < n; i++) {
          const v = s.values[i];
          if (v == null || !isFinite(v)) continue;
          const x = padL + (n > 1 ? (i / (n - 1)) * pw : pw / 2);
          const y = padT + (1 - (v - yLo) / Math.max(1e-9, yHi - yLo)) * ph;
          pts.push([x, y, v, i]);
        }
        if (!pts.length) return;

        ctx.save();
        ctx.strokeStyle = s.color || "#38bdf8";
        ctx.lineWidth = s.lineWidth || 2.0;
        if (s.dashed) ctx.setLineDash([5, 3]);
        if (pts.length > 1) {
          ctx.beginPath();
          pts.forEach(([x, y], idx) => (idx === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
          ctx.stroke();
        }
        ctx.setLineDash([]);

        // Draw clear markers on discrete series (or single-point series)
        if (s.showPoints || pts.length <= 24) {
          pts.forEach(([x, y, v]) => {
            ctx.beginPath();
            ctx.arc(x, y, pts.length === 1 ? 5.5 : 3.6, 0, Math.PI * 2);
            ctx.fillStyle = s.color || "#38bdf8";
            ctx.fill();
            ctx.strokeStyle = "#020617";
            ctx.lineWidth = 1.3;
            ctx.stroke();
            if (pts.length === 1) {
              ctx.fillStyle = "#f8fafc";
              ctx.font = `600 12px ${FONT_MONO}`;
              ctx.textAlign = "center";
              ctx.textBaseline = "bottom";
              ctx.fillText(fmtNum(v, yHi - yLo), x, y - 8);
            }
          });
        }
        ctx.restore();
      });

      // Plot frame
      ctx.strokeStyle = "#475569";
      ctx.lineWidth = 1.2;
      ctx.strokeRect(padL, padT, pw, ph);

      // X-axis ticks & labels
      ctx.fillStyle = "#cbd5e1";
      ctx.font = `11px ${FONT_MONO}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      if (useNumericX) {
        const xTicks = niceTicks(opts.xMin, opts.xMax, 5);
        xTicks.forEach((xv) => {
          const x = padL + ((xv - opts.xMin) / (opts.xMax - opts.xMin)) * pw;
          if (x < padL - 2 || x > padL + pw + 2) return;
          ctx.strokeStyle = "#64748b";
          ctx.beginPath();
          ctx.moveTo(x, padT + ph);
          ctx.lineTo(x, padT + ph + 5);
          ctx.stroke();
          ctx.fillText(fmtNum(xv, opts.xMax - opts.xMin), x, padT + ph + 7);
        });
      } else if (opts.xLabels && opts.xLabels.length) {
        const labels = opts.xLabels;
        const n = labels.length;
        const maxTicks = Math.min(n, Math.max(2, Math.floor(pw / 95)));
        const idxs = [];
        if (n === 1) idxs.push(0);
        else {
          for (let k = 0; k < maxTicks; k++) {
            idxs.push(Math.round((k * (n - 1)) / (maxTicks - 1)));
          }
        }
        [...new Set(idxs)].forEach((idx) => {
          const x = padL + (n > 1 ? (idx / (n - 1)) * pw : pw / 2);
          ctx.strokeStyle = "#64748b";
          ctx.beginPath();
          ctx.moveTo(x, padT + ph);
          ctx.lineTo(x, padT + ph + 5);
          ctx.stroke();
          ctx.fillText(labels[idx], x, padT + ph + 7);
        });
      } else {
        const xTicks = niceTicks(0, Math.max(1, maxN - 1), 5);
        xTicks.forEach((xv) => {
          const x = padL + (xv / Math.max(1, maxN - 1)) * pw;
          ctx.fillText(String(Math.round(xv)), x, padT + ph + 7);
        });
      }

      // Axis Titles
      if (opts.xLabel) {
        ctx.fillStyle = "#e2e8f0";
        ctx.font = `600 12px ${FONT_SANS}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";
        ctx.fillText(opts.xLabel, padL + pw / 2, h - 4);
      }
      if (opts.yLabel) {
        ctx.save();
        ctx.translate(15, padT + ph / 2);
        ctx.rotate(-Math.PI / 2);
        ctx.fillStyle = hasRight && leftSeries[0] ? leftSeries[0].color : "#e2e8f0";
        ctx.font = `600 12px ${FONT_SANS}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(opts.yLabel, 0, 0);
        ctx.restore();
      }
      if (hasRight && opts.yRightLabel) {
        ctx.save();
        ctx.translate(w - 14, padT + ph / 2);
        ctx.rotate(Math.PI / 2);
        ctx.fillStyle = rightSeries[0].color || "#f59e0b";
        ctx.font = `600 12px ${FONT_SANS}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(opts.yRightLabel, 0, 0);
        ctx.restore();
      }

      // Top Legend Bar (explicit color swatches + series names)
      let lx = padL + 4;
      const ly = 14;
      ctx.font = `600 11.5px ${FONT_SANS}`;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      activeSeries.forEach((s) => {
        if (!s.name) return;
        const col = s.color || "#38bdf8";
        ctx.strokeStyle = col;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(lx, ly);
        ctx.lineTo(lx + 14, ly);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(lx + 7, ly, 3, 0, Math.PI * 2);
        ctx.fillStyle = col;
        ctx.fill();
        ctx.fillStyle = "#e2e8f0";
        ctx.fillText(s.name, lx + 19, ly);
        lx += ctx.measureText(s.name).width + 34;
      });
    });
  }

  // ---------------- 4. HiDPI Bar Chart (4-Quarter Subband S/N) ----------------
  function drawBarChart(canvasId, opts) {
    registerDraw(canvasId, () => {
      const c = $(canvasId);
      if (!c) return;
      const { ctx, w, h } = setupHiDPI(c, 520, 215);
      ctx.fillStyle = "#020617";
      ctx.fillRect(0, 0, w, h);

      const values = (opts && opts.values) || [];
      if (!values.length) {
        ctx.fillStyle = "#94a3b8";
        ctx.font = `13px ${FONT_SANS}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("No subband S/N values available", w / 2, h / 2);
        return;
      }

      const padL = 62, padR = 20, padT = 28, padB = 46;
      const pw = Math.max(80, w - padL - padR);
      const ph = Math.max(70, h - padT - padB);

      const minVal = Math.min(0, ...values);
      const maxVal = Math.max(1, ...values);
      const span = Math.max(1e-6, maxVal - minVal);
      const yMin = minVal < 0 ? minVal - span * 0.18 : 0;
      const yMax = maxVal + span * 0.2;

      ctx.fillStyle = "#060c1b";
      ctx.fillRect(padL, padT, pw, ph);

      const yToPx = (v) => padT + (1 - (v - yMin) / (yMax - yMin)) * ph;

      // Y ticks & gridlines
      niceTicks(yMin, yMax, 5).forEach((yv) => {
        const y = yToPx(yv);
        if (y < padT - 1 || y > padT + ph + 1) return;
        ctx.strokeStyle = yv === 0 ? "#94a3b8" : "rgba(51, 65, 85, 0.55)";
        ctx.lineWidth = yv === 0 ? 1.2 : 0.8;
        ctx.setLineDash(yv === 0 ? [] : [3, 3]);
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + pw, y);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.fillStyle = "#cbd5e1";
        ctx.font = `11.5px ${FONT_MONO}`;
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillText(fmtNum(yv, yMax - yMin), padL - 8, y);
      });

      // Bars
      const y0 = yToPx(0);
      const slotW = pw / values.length;
      const barW = Math.min(64, slotW * 0.55);
      const labels = (opts && opts.labels) || values.map((_, i) => `Q${i}`);
      values.forEach((v, i) => {
        const cx = padL + slotW * (i + 0.5);
        const yv = yToPx(v);
        const top = Math.min(y0, yv);
        const bh = Math.max(2, Math.abs(yv - y0));
        ctx.fillStyle = v >= 0 ? "#22c55e" : "#ef4444";
        ctx.fillRect(cx - barW / 2, top, barW, bh);
        ctx.strokeStyle = v >= 0 ? "#86efac" : "#fca5a5";
        ctx.lineWidth = 1;
        ctx.strokeRect(cx - barW / 2, top, barW, bh);

        // Value label
        ctx.fillStyle = "#f8fafc";
        ctx.font = `600 12px ${FONT_MONO}`;
        ctx.textAlign = "center";
        ctx.textBaseline = v >= 0 ? "bottom" : "top";
        ctx.fillText(Number(v).toFixed(2), cx, v >= 0 ? top - 4 : top + bh + 4);

        // X category label
        ctx.fillStyle = "#cbd5e1";
        ctx.font = `11.5px ${FONT_MONO}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        ctx.fillText(labels[i], cx, padT + ph + 7);
      });

      ctx.strokeStyle = "#475569";
      ctx.lineWidth = 1.2;
      ctx.strokeRect(padL, padT, pw, ph);

      // Legend & Axis titles
      ctx.fillStyle = "#e2e8f0";
      ctx.font = `600 12px ${FONT_SANS}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.fillText((opts && opts.xLabel) || "Frequency Quarter", padL + pw / 2, h - 4);

      ctx.save();
      ctx.translate(15, padT + ph / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText((opts && opts.yLabel) || "Subband S/N (σ)", 0, 0);
      ctx.restore();

      // Legend swatch at top
      ctx.font = `600 11.5px ${FONT_SANS}`;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillStyle = "#22c55e";
      ctx.fillRect(padL + 4, 9, 10, 10);
      ctx.fillStyle = "#e2e8f0";
      ctx.fillText("Positive S/N", padL + 19, 14);
      ctx.fillStyle = "#ef4444";
      ctx.fillRect(padL + 112, 9, 10, 10);
      ctx.fillStyle = "#e2e8f0";
      ctx.fillText("Negative S/N", padL + 127, 14);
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
      if (activeTab === "live") {
        drawSkyMap(snap.sky, snap.min_elevation_deg || 25);
      }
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
    const latTxt = eng.ema_frame_ms != null ? ` • ${Number(eng.ema_frame_ms).toFixed(1)} ms/fr` : "";
    $("trigger-stats-line").textContent =
      `alerts=${trig.total_dispersed_alerts || 0} | rej: dm0=${eng.rejected_dm0 || 0} veto=${eng.rejected_veto || 0} sub=${eng.rejected_subband || 0} | ch=${eng.active_channels || 0}${latTxt}`;
    const alerts = [...(trig.recent_alerts || []), ...(trig.recent_dumps || [])].slice(-10).reverse();
    $("alerts-feed").innerHTML = alerts.length
      ? alerts.map((a) => `<div class="alert-item"><span><b>${a.target || "beam_" + a.beam_id}</b> [${a.trigger_type || "auto"}] DM=${Number(a.dm || 0).toFixed(1)} S/N=${Number(a.snr || 0).toFixed(1)}</span>`
          + `<span class="muted">${a.toa_utc || a.created_utc || ""}</span></div>`).join("")
      : `<div class="muted">No real-time trigger alerts yet — engine armed on 18.75 kHz full band.</div>`;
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
    if (candidates.length > 0) {
      if (selectedCandIdx < 0 || selectedCandIdx >= candidates.length) selectCandidate(0);
      else selectCandidate(selectedCandIdx);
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

    const tMin = cut && cut.time_min_ms != null ? cut.time_min_ms : -128;
    const tMax = cut && cut.time_max_ms != null ? cut.time_max_ms : 128;
    const fMin = cut ? cut.freq_min_mhz : 300;
    const fMax = cut ? cut.freq_max_mhz : 489.15;

    drawHeatmap("cand-dyn", {
      matrix: cut ? cut.dyn_spec : [],
      xMin: tMin, xMax: tMax, xLabel: "Time Offset from Peak (ms)",
      yMin: fMin, yMax: fMax, yLabel: "Frequency (MHz)",
      zLabel: "Power (σ)",
      vlineX: 0,
      flipY: true,
      subtitle: `Dedispersed @ DM=${Number(c.dm).toFixed(2)} pc cm⁻³`,
      emptyText: "No dynamic spectrum cutout .npz saved for this candidate",
    });

    const btDms = cut && cut.bowtie_dms && cut.bowtie_dms.length ? cut.bowtie_dms : [c.dm - 6, c.dm + 6];
    drawHeatmap("cand-bowtie", {
      matrix: cut ? cut.bowtie : [],
      xMin: tMin, xMax: tMax, xLabel: "Time Offset from Peak (ms)",
      yMin: btDms[0], yMax: btDms[btDms.length - 1], yLabel: "Trial DM (pc cm⁻³)",
      zLabel: "S/N (σ)",
      vlineX: 0,
      flipY: true,
      subtitle: `DM sweep: ${btDms[0].toFixed(1)} .. ${btDms[btDms.length - 1].toFixed(1)}`,
      emptyText: "No DM-time bowtie available for this candidate",
    });

    drawLineChart("cand-prof", {
      series: [
        { name: "Dedispersed Profile", values: cut ? cut.profile : [], color: "#38bdf8", lineWidth: 2.0 },
        { name: "Off-Source Veto", values: cut ? cut.veto_series : [], color: "#ef4444", lineWidth: 1.6 },
        { name: "DM = 0", values: cut ? cut.dm0_series : [], color: "#f59e0b", lineWidth: 1.5, dashed: true },
      ],
      xMin: tMin, xMax: tMax,
      xLabel: "Time Offset from Peak (ms)",
      yLabel: "Normalized S/N (σ)",
      yZeroLine: true,
      vlineX: 0,
      emptyText: "No cutout time series available",
    });

    const qStep = (fMax - fMin) / 4;
    const qLabels = [0, 1, 2, 3].map((q) => `Q${q} (${(fMin + q * qStep).toFixed(0)}-${(fMin + (q + 1) * qStep).toFixed(0)})`);
    drawBarChart("cand-subband", {
      values: c.subband_snrs || [],
      labels: qLabels,
      xLabel: "Frequency Quarter (MHz)",
      yLabel: "Subband S/N (σ)",
    });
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
    else if (selectedPulsar) selectPulsar(selectedPulsar);
  }

  async function selectPulsar(name) {
    selectedPulsar = name;
    $("psr-title").textContent = `Pulsar Timing & ISM — ${name}`;
    document.querySelectorAll("#psr-table tbody tr").forEach((tr) => {
      const first = tr.querySelector("td");
      tr.classList.toggle("selected", first && first.textContent === name);
    });

    const r = await fetch(`/api/pulsars/${encodeURIComponent(name)}/history`);
    const data = await r.json();
    const trs = data.transits || [];
    const alerts = data.alerts || [];
    const xLabels = trs.map((t) => shortUtcLabel(t.obs_utc));
    const catDm = trs.length && trs[trs.length - 1].dm_catalog != null ? Number(trs[trs.length - 1].dm_catalog) : null;

    $("glitch-banners").innerHTML = alerts.slice(0, 5).map((a) =>
      `<div class="glitch-banner"><b>[${String(a.severity).toUpperCase()}] ${a.pulsar} (${a.alert_type})</b> — ${a.summary}</div>`
    ).join("");

    drawLineChart("psr-sn-chart", {
      series: [{ name: "Best Folded S/N", values: trs.map((t) => t.best_sn), color: "#22c55e", showPoints: true }],
      xLabels, xLabel: "Transit UTC", yLabel: "Folded S/N (σ)",
    });

    drawLineChart("psr-res-chart", {
      series: [{ name: "TOA Residual", values: trs.map((t) => t.residual_ms), color: "#38bdf8", showPoints: true }],
      xLabels, xLabel: "Transit UTC", yLabel: "Residual (ms)", yZeroLine: true,
    });

    drawLineChart("psr-dm-chart", {
      series: [{ name: "Measured Best DM", values: trs.map((t) => t.best_dm), color: "#f97316", showPoints: true }],
      xLabels, xLabel: "Transit UTC", yLabel: "DM (pc cm⁻³)",
      refLineY: catDm,
      refLineLabel: catDm != null ? `Catalog DM = ${catDm.toFixed(2)}` : null,
    });

    drawLineChart("psr-ism-chart", {
      series: [
        { name: "Scattering τ₄₀₀ (ms)", values: trs.map((t) => t.scattering_tau_ms), color: "#a855f7", showPoints: true, yAxis: "left" },
        { name: "Pre-Pulse Dip (σ)", values: trs.map((t) => t.pre_pulse_dip_sigma), color: "#eab308", showPoints: true, yAxis: "right" },
      ],
      xLabels, xLabel: "Transit UTC",
      yLabel: "τ₄₀₀ (ms)", yRightLabel: "Pre-Dip (σ)",
      yZeroLine: true,
    });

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
    drawLineChart("fold-prof-canvas", {
      series: [{ name: "Coherent Folded Profile", values: diag ? diag.profile : [], color: "#38bdf8", lineWidth: 2.0 }],
      xMin: 0, xMax: 1,
      xLabel: "Pulse Phase (cycles)",
      yLabel: "Flux (norm)",
      yZeroLine: true,
      emptyText: "No folded profile found for this transit",
    });
    drawHeatmap("fold-wf-canvas", {
      matrix: diag ? diag.waterfall : [],
      xMin: 0, xMax: 1, xLabel: "Pulse Phase (cycles)",
      yMin: diag ? diag.freq_min_mhz : 300, yMax: diag ? diag.freq_max_mhz : 489.15,
      yLabel: "Frequency (MHz)",
      zLabel: "Power",
      flipY: true,
      subtitle: diag ? `${diag.freq_min_mhz}–${diag.freq_max_mhz} MHz` : "",
      emptyText: "No frequency waterfall found for this transit",
    });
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
    drawLineChart("canary-chart", {
      series: [
        { name: "Canary S/N / √min", values: can.map((c) => c.sn_per_sqrt_min), color: "#14b8a6", showPoints: true, yAxis: "left" },
        { name: "Final Fold S/N", values: can.map((c) => c.final_sn), color: "#38bdf8", showPoints: true, dashed: true, yAxis: "right" },
      ],
      xLabels: can.map((c) => shortUtcLabel(c.utc)),
      xLabel: "Canary Check UTC",
      yLabel: "S/N / √min",
      yRightLabel: "Final S/N (σ)",
      emptyText: "No canary checks logged yet",
    });

    const hh = data.health_history || [];
    drawLineChart("health-chart", {
      series: [
        { name: "/dev/shm Free (GiB)", values: hh.map((h) => h.shm_free_gib), color: "#38bdf8", showPoints: true, yAxis: "left" },
        { name: "DPDK Missed Delta", values: hh.map((h) => h.dpdk_rx_missed_delta), color: "#ef4444", showPoints: true, yAxis: "right" },
      ],
      xLabels: hh.map((h) => shortUtcLabel(h.ts_utc)),
      xLabel: "Snapshot UTC",
      yLabel: "/dev/shm Free (GiB)",
      yRightLabel: "DPDK Drops (pkts)",
      emptyText: "No health snapshots logged yet",
    });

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
