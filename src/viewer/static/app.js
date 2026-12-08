// Direct Beam Tracker & Observatory Dashboard — Frontend Client
(function () {
  'use strict';

  const BEAM_COLORS = [
    '#00e5ff', '#ff9100', '#00e676', '#d500f9',
    '#ff1744', '#ffea00', '#2979ff', '#ff4081',
    '#14b8a6', '#f97316', '#a855f7', '#06b6d4',
    '#eab308', '#ec4899', '#84cc16', '#6366f1'
  ];

  const CELESTIAL_PRESETS = {
    cas_a: { ra: 350.866, dec: 58.812 },
    cyg_a: { ra: 299.868, dec: 40.734 },
    crab: { ra: 83.633, dec: 22.014 },
    vir_a: { ra: 187.706, dec: 12.391 },
    '3c273': { ra: 187.278, dec: 2.052 },
    psr_b0329: { ra: 53.248, dec: 54.579 },
    sun: { ra: 0.0, dec: 0.0 }
  };

  const RFI_FLAG_DEFS = [
    { bit: 1 << 0, label: 'SK_IMP', cls: '', desc: 'Spectral Kurtosis > upper Gaussian threshold (impulsive burst)', param: 'Spectral Kurtosis (SK) / SK σ Threshold' },
    { bit: 1 << 1, label: 'SK_CW', cls: '', desc: 'Spectral Kurtosis < lower Gaussian threshold (CW tone)', param: 'Spectral Kurtosis (SK) / SK σ Threshold' },
    { bit: 1 << 2, label: 'BURST', cls: 'burst', desc: 'Temporal chunk power spike vs frame median/EMA', param: 'Time Burst MAD / Burst σ Threshold / EMA α' },
    { bit: 1 << 3, label: 'FREQ_MAD', cls: 'burst', desc: 'Channel outlier vs sliding local passband window', param: 'Passband Freq MAD / Freq MAD σ Threshold / Half-Width' },
    { bit: 1 << 4, label: 'NOTCH', cls: 'notch', desc: 'Inside configured static notch MHz band (e.g. MUOS)', param: 'Static Notch Bands (MHz)' },
    { bit: 1 << 5, label: 'SAT_CLIP', cls: '', desc: 'Excessive 4-bit ADC [-7, +7] saturation fraction', param: 'ADC ±7 Saturation Check / Saturation Fraction' },
    { bit: 1 << 6, label: 'SIR', cls: 'burst', desc: '1D morphological Scale-Invariant Rank burst expansion', param: '1D Morphology SIR toggle' },
    { bit: 1 << 7, label: 'SHOULDER', cls: 'shoulder', desc: 'Conditional frequency-shoulder dilation adjacent to RFI', param: 'Kotekan YAML shoulder_sigma_threshold' }
  ];

  // --- Global Application State ---
  let activeTab = 'tab-tracker';
  let ws = null;
  let pollTimerFast = null;
  let pollTimerSlow = null;
  let wsRetryTimer = null;
  let toastTimer = null;

  let currentStatus = null;
  let routineState = null;
  let latestSpectrometer = null;
  let latestRfiStatus = null;
  let latestRfiChannels = null;
  let latestSefd = null;
  let latestAntennaMask = null;
  let cachedAntennaSpectra = {};

  // Tab 1 (Tracker) State
  let selectedBeamId = 0;
  let beamTrails = {};
  let specViewMode = 'all';
  let specYScaleMode = 'auto';
  const SPEC_BLANK_THRESH_DB = -50.0;
  let trackerSpecMode = 'overlay'; // 'overlay' | 'small-mult'
  let specHover = { active: false, cssX: 0, cssY: 0 };
  let waterfallHistoriesByBeam = {};
  let waterfallFilterMode = 'all';
  let waterfallPalette = 'cividis';
  let waterfallScaleMode = 'sync';
  let waterfallStripHeight = 210;
  const MAX_WATERFALL_ROWS = 90;

  // Tab 2 (RFI Mitigation) State
  let rfiMetricMode = 'combined'; // 'combined' | 'power' | 'sk' | 'mad'
  let rfiHover = { active: false, cssX: 0 };
  let rfiFormDirty = false;

  // Tab 3 (SEFD & Calibration) State
  let calTaperDirty = false;

  // Tab 4 (Array) State
  let antViewMode = 'canvas'; // 'canvas' | 'cards'
  let selectedAntennaId = 0;
  let masterAntennaHoverInfo = null;
  let hoveredAntennaTile = -1;
  let antSpecFetchSeq = 0;

  // Render Coalescing & DOM Reuse State
  const scheduledRenders = new Map();
  const waterfallOffscreenByBeam = {};
  const antennaCardPool = [];
  let lastBeamSelectSig = '';
  let lastSpecLegendSig = '';

  // --- DOM References ---
  const utcClockEl = document.getElementById('utc-clock');
  const connBadge = document.getElementById('conn-badge');
  const connLabel = document.getElementById('conn-label');
  const activeBeamsSummary = document.getElementById('active-beams-summary');
  const activeElementsSummary = document.getElementById('active-elements-summary');
  const routineSummary = document.getElementById('routine-summary');
  const toast = document.getElementById('toast-message');

  // Tab 1
  const skyCanvas = document.getElementById('sky-canvas');
  const cursorCoords = document.getElementById('cursor-coords');
  const specCanvas = document.getElementById('spectrometer-canvas');
  const specViewSelect = document.getElementById('spec-view-select');
  const specYScaleSelect = document.getElementById('spec-yscale-select');
  const specResetZoomBtn = document.getElementById('spec-reset-zoom-btn');
  const specCursorReadout = document.getElementById('spec-cursor-readout');
  const specLegend = document.getElementById('spec-legend');
  const specStats = document.getElementById('spec-stats');
  const waterfallPaletteSelect = document.getElementById('waterfall-palette-select');
  const waterfallScaleSelect = document.getElementById('waterfall-scale-select');
  const waterfallSizeSelect = document.getElementById('waterfall-size-select');
  const waterfallColorbar = document.getElementById('waterfall-colorbar');
  const waterfallCbMin = document.getElementById('waterfall-cb-min');
  const waterfallCbMax = document.getElementById('waterfall-cb-max');
  const waterfallBeamSelect = document.getElementById('waterfall-beam-select');
  const waterfallClearBtn = document.getElementById('waterfall-clear-btn');
  const numBeamsSelect = document.getElementById('num-beams-select');
  const applyBeamsBtn = document.getElementById('apply-beams-btn');
  const interpToggle = document.getElementById('interp-toggle');
  const beamTableBody = document.getElementById('beam-table-body');
  const tabBtnLm = document.getElementById('tab-btn-lm');
  const tabBtnCelestial = document.getElementById('tab-btn-celestial');
  const formSteerLm = document.getElementById('form-steer-lm');
  const formSteerCelestial = document.getElementById('form-steer-celestial');
  const lmBeamSelect = document.getElementById('lm-beam-id');
  const celBeamSelect = document.getElementById('cel-beam-id');
  const celPresetSelect = document.getElementById('cel-preset-select');
  const btnToggleSteerDrawer = document.getElementById('btn-toggle-steer-drawer');
  const steerDrawer = document.getElementById('steer-drawer');
  const btnCloseSteerDrawer = document.getElementById('btn-close-steer-drawer');
  const btnModeOverlay = document.getElementById('btn-mode-overlay');
  const btnModeSmallMult = document.getElementById('btn-mode-small-mult');
  const multiWaterfallStack = document.getElementById('multi-waterfall-stack');

  // Tab 2 (RFI)
  const rfiStageBadge = document.getElementById('rfi-stage-badge');
  const rfiBlankingBadge = document.getElementById('rfi-blanking-badge');
  const rfiFlaggedCount = document.getElementById('rfi-flagged-count');
  const rfiOverallPct = document.getElementById('rfi-overall-pct');
  const rfiNotchesCount = document.getElementById('rfi-notches-count');
  const rfiSpectrumCanvas = document.getElementById('rfi-spectrum-canvas');
  const rfiHoverReadout = document.getElementById('rfi-hover-readout');
  const rfiTopTbody = document.getElementById('rfi-top-tbody');
  const rfiTopSummary = document.getElementById('rfi-top-summary');
  const formRfiConfig = document.getElementById('form-rfi-config');
  const btnRfiApplyConfig = document.getElementById('btn-rfi-apply-config');
  const btnRfiResetEma = document.getElementById('btn-rfi-reset-ema');
  const btnRfiPrewhiten = document.getElementById('btn-rfi-prewhiten');

  // Tab 3 (SEFD & Calibration)
  const sefdNAlive = document.getElementById('sefd-n-alive');
  const sefdSourceTag = document.getElementById('sefd-source-tag');
  const sefdQuantSigma = document.getElementById('sefd-quant-sigma');
  const sefdOptWindowBadge = document.getElementById('sefd-opt-window-badge');
  const sefdQuantQrms = document.getElementById('sefd-quant-qrms');
  const sefdEtaQ = document.getElementById('sefd-eta-q');
  const sefdMeanPwr = document.getElementById('sefd-mean-pwr');
  const sefdCleanBw = document.getElementById('sefd-clean-bw');
  const sefdRfiFrac = document.getElementById('sefd-rfi-frac');
  const sefdArrayZenith = document.getElementById('sefd-array-zenith');
  const sefdSigmaS = document.getElementById('sefd-sigma-s');
  const sefdFluenceMin = document.getElementById('sefd-fluence-min');
  const sefdLstReadout = document.getElementById('sefd-lst-readout');
  const sefdBeamTbody = document.getElementById('sefd-beam-tbody');
  const calGainsGen = document.getElementById('cal-gains-gen');
  const calCurrentFile = document.getElementById('cal-current-file');
  const calGlobalToggle = document.getElementById('cal-global-toggle');
  const calGainsInput = document.getElementById('cal-gains-input');
  const calZeroFlagged = document.getElementById('cal-zero-flagged');
  const calSyncNotches = document.getElementById('cal-sync-notches');
  const formReloadGains = document.getElementById('form-reload-gains');
  const formTaperConfig = document.getElementById('form-taper-config');
  const taperTypeSelect = document.getElementById('taper-type-select');
  const taperPedestalInput = document.getElementById('taper-pedestal-input');
  const taperBislcLoading = document.getElementById('taper-bislc-loading');
  const taperNormalizeWeights = document.getElementById('taper-normalize-weights');
  const taperWeightBislc = document.getElementById('taper-weight-bislc');

  // Tab 4 (Array)
  const rfActiveBadge = document.getElementById('rf-active-badge');
  const rfMaskedBadge = document.getElementById('rf-masked-badge');
  const rfAutodetectBadge = document.getElementById('rf-autodetect-badge');
  const pillAutodetect = document.getElementById('pill-autodetect');
  const rfBlankingBadge = document.getElementById('rf-blanking-badge');
  const arrayGrid8x8 = document.getElementById('array-grid-8x8');
  const btnToggleAutodetect = document.getElementById('btn-toggle-autodetect');
  const btnUnmaskAll = document.getElementById('btn-unmask-all');
  const btnMaskAll = document.getElementById('btn-mask-all');
  const btnInvertMask = document.getElementById('btn-invert-mask');
  const btnAntViewCanvas = document.getElementById('btn-ant-view-canvas');
  const btnAntViewCards = document.getElementById('btn-ant-view-cards');
  const antennaMaskCanvasWrap = document.getElementById('antenna-mask-canvas-wrap');
  const antennaMaskCanvas = document.getElementById('antenna-mask-canvas');
  const antennaMaskHoverEl = document.getElementById('antenna-mask-hover');
  const antMasterTitle = document.getElementById('ant-master-title');
  const antMasterBadge = document.getElementById('ant-master-badge');
  const antMasterTile = document.getElementById('ant-master-tile');
  const antMasterPeak = document.getElementById('ant-master-peak');
  const antMasterMean = document.getElementById('ant-master-mean');
  const antMasterRms = document.getElementById('ant-master-rms');
  const antMasterClip = document.getElementById('ant-master-clip');
  const antMasterKurt = document.getElementById('ant-master-kurt');
  const btnToggleSelectedMask = document.getElementById('btn-toggle-selected-mask');
  const antMasterCanvas = document.getElementById('ant-master-canvas');
  const antMasterHover = document.getElementById('ant-master-hover');

  // --- HiDPI Canvas & Render Coalescing Utilities ---
  function scheduleRender(key, fn) {
    if (scheduledRenders.has(key)) return;
    const id = requestAnimationFrame(() => {
      scheduledRenders.delete(key);
      fn();
    });
    scheduledRenders.set(key, id);
  }

  function resizeHiDPICanvas(canvas) {
    if (!canvas) return null;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    const targetW = Math.max(1, Math.min(4096, Math.round(rect.width * dpr)));
    const targetH = Math.max(1, Math.min(4096, Math.round(rect.height * dpr)));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(targetW / rect.width, 0, 0, targetH / rect.height, 0, 0);
    ctx.imageSmoothingEnabled = false;
    return { ctx, width: rect.width, height: rect.height, dpr };
  }

  function showToast(msg, isError = false) {
    if (!toast) return;
    if (toastTimer) clearTimeout(toastTimer);
    toast.textContent = msg;
    toast.className = `toast ${isError ? 'error' : 'success'}`;
    toastTimer = setTimeout(() => {
      toast.className = 'toast hidden';
    }, 4000);
  }

  function setConnectionState(state, text) {
    if (connBadge) connBadge.className = `status-badge ${state}`;
    if (connLabel) connLabel.textContent = text;
  }

  function startUtcClock() {
    function tick() {
      const iso = new Date().toISOString();
      if (utcClockEl) utcClockEl.textContent = `${iso.substring(11, 19)} UTC`;
    }
    tick();
    setInterval(tick, 1000);
  }

  function viridisColor(val) {
    const t = Math.max(0, Math.min(1, val));
    const r = Math.round(255 * Math.max(0, Math.min(1, 0.267 + t * (-0.005 + t * (1.38 + t * (-2.12 + t * 1.47))))));
    const g = Math.round(255 * Math.max(0, Math.min(1, 0.004 + t * (1.02 + t * (0.14 - t * 0.26)))));
    const b = Math.round(255 * Math.max(0, Math.min(1, 0.329 + t * (1.42 + t * (-2.42 + t * 0.81)))));
    return [r, g, b];
  }

  function buildGradientLut(stops) {
    const lut = new Uint8ClampedArray(256 * 4);
    const nSeg = stops.length - 1;
    for (let i = 0; i < 256; i++) {
      const u = (i / 255) * nSeg;
      const idx = Math.min(nSeg - 1, Math.floor(u));
      const f = u - idx;
      const c0 = stops[idx];
      const c1 = stops[idx + 1];
      lut[i * 4] = Math.round(c0[0] + f * (c1[0] - c0[0]));
      lut[i * 4 + 1] = Math.round(c0[1] + f * (c1[1] - c0[1]));
      lut[i * 4 + 2] = Math.round(c0[2] + f * (c1[2] - c0[2]));
      lut[i * 4 + 3] = 255;
    }
    return lut;
  }

  const WATERFALL_LUTS = {
    cividis: buildGradientLut([
      [0, 32, 77], [42, 63, 109], [87, 92, 110], [125, 124, 120],
      [166, 156, 117], [211, 193, 100], [253, 231, 55]
    ]),
    viridis: (() => {
      const lut = new Uint8ClampedArray(256 * 4);
      for (let i = 0; i < 256; i++) {
        const [r, g, b] = viridisColor(i / 255);
        lut[i * 4] = r;
        lut[i * 4 + 1] = g;
        lut[i * 4 + 2] = b;
        lut[i * 4 + 3] = 255;
      }
      return lut;
    })(),
    inferno: buildGradientLut([
      [0, 0, 4], [59, 15, 112], [140, 41, 129], [222, 73, 104],
      [254, 159, 109], [252, 253, 191]
    ]),
    plasma: buildGradientLut([
      [13, 8, 135], [106, 0, 168], [177, 42, 144], [225, 100, 98],
      [252, 166, 54], [240, 249, 33]
    ]),
    grayscale: buildGradientLut([
      [9, 12, 20], [75, 85, 99], [156, 163, 175], [229, 231, 235], [255, 255, 255]
    ])
  };

  function collapseAllPanels() {
    document.querySelectorAll('.panel-expanded').forEach(p => p.classList.remove('panel-expanded'));
    document.querySelectorAll('.btn-expand-panel').forEach(btn => {
      btn.classList.remove('active');
      btn.textContent = '⤢ Expand';
    });
  }

  // --- Tab Router ---
  function initTabRouter() {
    const tabButtons = document.querySelectorAll('.nav-tab');
    tabButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        const targetTab = btn.getAttribute('data-tab');
        if (targetTab === activeTab) return;
        collapseAllPanels();
        activeTab = targetTab;

        tabButtons.forEach(b => b.classList.remove('active'));
        btn.classList.add('active');

        document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
        const panel = document.getElementById(targetTab);
        if (panel) panel.classList.add('active');

        requestAnimationFrame(renderActiveTabCanvases);
      });
    });

    window.addEventListener('resize', () => {
      requestAnimationFrame(renderActiveTabCanvases);
    });
  }

  function renderActiveTabCanvases() {
    if (activeTab === 'tab-tracker') {
      if (currentStatus) {
        updateBeamSelects(currentStatus.beams || []);
        renderBeamTable(currentStatus.beams || []);
      }
      if (latestSpectrometer && latestSpectrometer.beams) {
        updateSpectrometerViewSelect(latestSpectrometer.beams);
        renderSpectrometerFooter(latestSpectrometer.beams);
      }
      drawSkyMap();
      drawSpectrometer();
      drawMultiWaterfalls();
    } else if (activeTab === 'tab-rfi') {
      renderRfiPanel();
      drawRfiSpectrum();
    } else if (activeTab === 'tab-sefd') {
      if (currentStatus) {
        if (sefdLstReadout && currentStatus.current_lst_hours !== null && currentStatus.current_lst_hours !== undefined) {
          sefdLstReadout.textContent = `LST: ${currentStatus.current_lst_hours.toFixed(3)} h`;
        }
        syncCalTaperControls(currentStatus);
      }
      if (latestSefd) renderSefdSummary(latestSefd);
    } else if (activeTab === 'tab-array') {
      if (latestAntennaMask) renderArrayBadges(latestAntennaMask);
      refreshSelectedAntennaSpectrum();
      drawMasterAntennaSpectrometer();
      renderArrayGrid();
    }
  }

  // --- WebSocket & Fallback Polling ---
  function initWebSocket() {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws`;
    ws = new WebSocket(wsUrl);

    ws.onopen = () => {
      setConnectionState('live', 'Live (WS)');
      stopFallbackPolling();
    };

    ws.onmessage = (event) => {
      try {
        handleIncomingMessage(JSON.parse(event.data));
      } catch (err) {
        console.error('Failed to parse WebSocket telemetry', err);
      }
    };

    ws.onclose = () => {
      setConnectionState('fallback', 'Polling (REST)');
      startFallbackPolling();
      clearTimeout(wsRetryTimer);
      wsRetryTimer = setTimeout(initWebSocket, 4000);
    };

    ws.onerror = () => {
      if (ws) ws.close();
    };
  }

  function handleIncomingMessage(msg) {
    if (!msg) return;
    if (msg.type === 'spectrometer') {
      handleSpectrometerUpdate(msg.data || msg);
    } else if (msg.type === 'rfi') {
      handleRfiUpdate(msg.data || msg);
    } else if (msg.type === 'sefd') {
      handleSefdUpdate(msg.data || msg);
    } else if (msg.type === 'antenna_mask') {
      handleAntennaMaskUpdate(msg.data || msg);
    } else if (msg.type === 'routine') {
      handleRoutineUpdate(msg.data || msg);
    } else if (msg.type === 'status' || msg.num_active_beams !== undefined) {
      handleStatusUpdate(msg.data || msg);
    }
  }

  function startFallbackPolling() {
    if (pollTimerFast) return;
    pollTimerFast = setInterval(async () => {
      try {
        const [resStatus, resSpec, resRfi, resRfiCh] = await Promise.all([
          fetch('/api/status').catch(() => null),
          fetch('/api/spectrometer').catch(() => null),
          fetch('/api/rfi').catch(() => null),
          fetch('/api/rfi/channels').catch(() => null)
        ]);
        if (resStatus && resStatus.ok) {
          handleStatusUpdate(await resStatus.json());
          setConnectionState('fallback', 'Polling (REST)');
        } else {
          setConnectionState('disconnected', 'Disconnected');
        }
        if (resSpec && resSpec.ok) handleSpectrometerUpdate(await resSpec.json());
        if (resRfi && resRfi.ok) {
          const st = await resRfi.json();
          const ch = (resRfiCh && resRfiCh.ok) ? await resRfiCh.json() : latestRfiChannels;
          handleRfiUpdate({ status: st, channels: ch });
        }
      } catch (e) {
        setConnectionState('disconnected', 'Disconnected');
      }
    }, 1000);

    pollTimerSlow = setInterval(async () => {
      try {
        const [resSefd, resMask, resRoutine] = await Promise.all([
          fetch('/api/sefd').catch(() => null),
          fetch('/api/antenna_mask').catch(() => null),
          fetch('/api/routine').catch(() => null)
        ]);
        if (resSefd && resSefd.ok) handleSefdUpdate(await resSefd.json());
        if (resMask && resMask.ok) handleAntennaMaskUpdate(await resMask.json());
        if (resRoutine && resRoutine.ok) handleRoutineUpdate(await resRoutine.json());
      } catch (e) {
        // Ignore transient fallback errors
      }
    }, 2000);
  }

  function stopFallbackPolling() {
    if (pollTimerFast) { clearInterval(pollTimerFast); pollTimerFast = null; }
    if (pollTimerSlow) { clearInterval(pollTimerSlow); pollTimerSlow = null; }
  }

  // --- Stream Handlers ---
  function beamName(beamId) {
    if (routineState && routineState.beam_names && routineState.beam_names[String(beamId)]) {
      return routineState.beam_names[String(beamId)];
    }
    if (latestSpectrometer && latestSpectrometer.beams && latestSpectrometer.beams[beamId]) {
      return latestSpectrometer.beams[beamId].target_name || null;
    }
    return null;
  }

  function handleStatusUpdate(status) {
    if (!status) return;
    currentStatus = status;

    const activeBeams = status.num_active_beams !== undefined
      ? status.num_active_beams
      : (status.beams ? status.beams.length : 0);
    const maxBeams = status.max_beams || 16;
    if (activeBeamsSummary) activeBeamsSummary.textContent = `${activeBeams} / ${maxBeams}`;

    const activeAnts = status.active_antennas !== undefined ? status.active_antennas : 64;
    if (activeElementsSummary) activeElementsSummary.textContent = `${activeAnts} / 64`;

    if (activeTab === 'tab-tracker') {
      if (numBeamsSelect && document.activeElement !== numBeamsSelect) {
        numBeamsSelect.value = activeBeams;
      }
      if (interpToggle) {
        interpToggle.checked = !!status.subframe_interpolation_enabled;
      }
      updateBeamSelects(status.beams || []);
      renderBeamTable(status.beams || []);
      scheduleRender('sky-map', drawSkyMap);
    } else if (activeTab === 'tab-sefd') {
      if (sefdLstReadout && status.current_lst_hours !== null && status.current_lst_hours !== undefined) {
        sefdLstReadout.textContent = `LST: ${status.current_lst_hours.toFixed(3)} h`;
      }
      syncCalTaperControls(status);
    }
  }

  function handleRoutineUpdate(data) {
    routineState = data;
    if (!routineSummary) return;

    if (!routineState || !routineState.enabled) {
      routineSummary.textContent = 'Routine: OFF';
      routineSummary.className = 'routine-badge off';
    } else if (routineState.last_error) {
      routineSummary.textContent = `Routine: ERR (${routineState.last_error.substring(0, 14)})`;
      routineSummary.className = 'routine-badge err';
    } else {
      const nextTime = routineState.next_slot_time_local || '--:--';
      routineSummary.textContent = `Routine: ON (next ${nextTime})`;
      routineSummary.className = 'routine-badge on';
    }

    if (activeTab === 'tab-tracker' && currentStatus && currentStatus.beams) {
      renderBeamTable(currentStatus.beams);
      updateBeamSelects(currentStatus.beams);
    }
  }

  function handleSpectrometerUpdate(specData) {
    if (!specData || !specData.beams) return;
    latestSpectrometer = specData;

    Object.keys(specData.beams).forEach(id => {
      const bObj = specData.beams[id];
      if (bObj && bObj.power_db && bObj.power_db.length > 0) {
        if (!waterfallHistoriesByBeam[id]) waterfallHistoriesByBeam[id] = [];
        waterfallHistoriesByBeam[id].unshift({
          timestamp: specData.timestamp,
          power: bObj.power_db
        });
        if (waterfallHistoriesByBeam[id].length > MAX_WATERFALL_ROWS) {
          waterfallHistoriesByBeam[id].pop();
        }
      }
    });

    if (activeTab === 'tab-tracker') {
      updateSpectrometerViewSelect(specData.beams);
      renderSpectrometerFooter(specData.beams);
      if (currentStatus && currentStatus.beams) {
        renderBeamTable(currentStatus.beams);
      }
      scheduleRender('tracker-spec', () => {
        drawSpectrometer();
        drawMultiWaterfalls();
      });
    }
  }

  function renderRfiPanel() {
    if (!latestRfiStatus) return;
    if (rfiStageBadge) {
      rfiStageBadge.textContent = latestRfiStatus.enabled ? 'ENABLED' : 'BYPASSED';
      rfiStageBadge.className = `metric-val monospace ${latestRfiStatus.enabled ? 'success' : 'warning'}`;
    }
    if (rfiBlankingBadge) {
      rfiBlankingBadge.textContent = latestRfiStatus.blank_voltages_enabled ? 'IN-PLACE' : 'SHADOW';
    }
    if (rfiFlaggedCount) {
      rfiFlaggedCount.textContent = `${latestRfiStatus.flagged_channels} / ${latestRfiStatus.total_channels || 672}`;
    }
    if (rfiOverallPct) {
      rfiOverallPct.textContent = `${((latestRfiStatus.overall_flagged_chunk_fraction || 0) * 100).toFixed(2)}%`;
    }
    const nNotches = (latestRfiStatus.static_notch_bands_mhz || []).length;
    if (rfiNotchesCount) {
      rfiNotchesCount.textContent = `${nNotches} band${nNotches === 1 ? '' : 's'}`;
    }

    populateRfiControls(latestRfiStatus);
    renderRfiTopTable(latestRfiStatus.top_rfi_channels || []);
  }

  function handleRfiUpdate(payload) {
    if (!payload) return;
    const status = payload.status ? payload.status : (payload.enabled !== undefined ? payload : null);
    const channels = payload.channels ? payload.channels : null;

    if (status) latestRfiStatus = status;
    if (channels) latestRfiChannels = channels;

    if (activeTab === 'tab-rfi') {
      renderRfiPanel();
      scheduleRender('rfi-spec', drawRfiSpectrum);
    }
  }

  function handleSefdUpdate(sefd) {
    if (!sefd) return;
    latestSefd = sefd;
    if (activeTab === 'tab-sefd') {
      renderSefdSummary(sefd);
    }
  }

  function renderArrayBadges(maskStatus) {
    if (!maskStatus) return;
    if (rfActiveBadge) rfActiveBadge.textContent = `${maskStatus.active_antennas} / ${maskStatus.num_antennas || 64}`;
    if (rfMaskedBadge) rfMaskedBadge.textContent = `${maskStatus.masked_antennas} / ${maskStatus.num_antennas || 64}`;

    if (rfAutodetectBadge) {
      const enabled = !!maskStatus.auto_detect_enabled;
      rfAutodetectBadge.textContent = enabled ? 'ENABLED' : 'DISABLED';
      rfAutodetectBadge.className = `metric-val monospace ${enabled ? 'success' : 'warning'}`;
    }
    if (btnToggleAutodetect) {
      const enabled = !!maskStatus.auto_detect_enabled;
      btnToggleAutodetect.textContent = enabled ? 'Disable Auto-Detect' : 'Enable Auto-Detect';
      btnToggleAutodetect.classList.toggle('btn-autodetect-off', !enabled);
    }
    if (rfBlankingBadge) {
      rfBlankingBadge.textContent = maskStatus.blank_voltages_enabled ? 'RTX 5090 IN-PLACE' : 'OFF';
    }
  }

  function handleAntennaMaskUpdate(maskStatus) {
    if (!maskStatus) return;
    latestAntennaMask = maskStatus;
    if (activeElementsSummary) activeElementsSummary.textContent = `${maskStatus.active_antennas} / 64`;

    if (activeTab === 'tab-array') {
      renderArrayBadges(maskStatus);
      refreshSelectedAntennaSpectrum();
      scheduleRender('array-tab', () => {
        drawMasterAntennaSpectrometer();
        renderArrayGrid();
      });
    }
  }

  // ==========================================================================
  // TAB 1: Direct Astrometric Tracker Renderers
  // ==========================================================================
  function updateBeamSelects(beams) {
    if (!lmBeamSelect || !celBeamSelect) return;
    const ids = beams.length > 0 ? beams.map(b => b.beam_id) : [0];
    const sig = ids.map(id => `${id}:${beamName(id) || ''}`).join('|');
    if (sig === lastBeamSelectSig) return;
    lastBeamSelectSig = sig;

    const prevLm = lmBeamSelect.value;
    const prevCel = celBeamSelect.value;
    const fragLm = document.createDocumentFragment();
    const fragCel = document.createDocumentFragment();

    ids.forEach(id => {
      const name = beamName(id);
      const text = `Beam ${id}${name ? ' — ' + name : ''}`;

      const optLm = document.createElement('option');
      optLm.value = id;
      optLm.textContent = text;
      fragLm.appendChild(optLm);

      const optCel = document.createElement('option');
      optCel.value = id;
      optCel.textContent = text;
      fragCel.appendChild(optCel);
    });

    lmBeamSelect.replaceChildren(fragLm);
    celBeamSelect.replaceChildren(fragCel);

    if (ids.includes(parseInt(prevLm, 10))) lmBeamSelect.value = prevLm;
    if (ids.includes(parseInt(prevCel, 10))) celBeamSelect.value = prevCel;
  }

  function createBeamTableRow() {
    const tr = document.createElement('tr');
    const cId = document.createElement('td');
    cId.style.fontWeight = '700';

    const cAlias = document.createElement('td');
    const aliasStrong = document.createElement('strong');
    const aliasLabel = document.createElement('span');
    aliasLabel.className = 'status-label';
    aliasLabel.textContent = 'Steered';
    cAlias.appendChild(aliasStrong);

    const cRaDec = document.createElement('td');
    const cAzEl = document.createElement('td');
    const cLm = document.createElement('td');

    const cSeam = document.createElement('td');
    const seamSpan = document.createElement('span');
    seamSpan.className = 'monospace';
    cSeam.appendChild(seamSpan);

    const cPeak = document.createElement('td');
    const peakSpan = document.createElement('span');
    peakSpan.className = 'monospace highlight';
    cPeak.appendChild(peakSpan);

    const cStatus = document.createElement('td');
    const statusBadge = document.createElement('span');
    statusBadge.className = 'badge badge-xs status-nominal-badge';
    statusBadge.textContent = 'TRACK';
    cStatus.appendChild(statusBadge);

    const cAction = document.createElement('td');
    const steerBtn = document.createElement('button');
    steerBtn.className = 'btn btn-xs btn-outline btn-steer-action';
    steerBtn.textContent = 'Steer';
    cAction.appendChild(steerBtn);

    tr.append(cId, cAlias, cRaDec, cAzEl, cLm, cSeam, cPeak, cStatus, cAction);
    tr._cells = { cId, cAlias, aliasStrong, aliasLabel, cRaDec, cAzEl, cLm, seamSpan, peakSpan, steerBtn };
    return tr;
  }

  function renderBeamTable(beams) {
    if (!beamTableBody) return;
    if (!beams || beams.length === 0) {
      if (!beamTableBody.querySelector('tr.empty-row')) {
        beamTableBody.innerHTML = '<tr class="empty-row"><td colspan="9" class="empty-state">No active tracked beams</td></tr>';
      }
      return;
    }

    const emptyRow = beamTableBody.querySelector('tr.empty-row');
    if (emptyRow) emptyRow.remove();
    Array.from(beamTableBody.children).forEach(r => { if (!r._cells) r.remove(); });

    while (beamTableBody.children.length > beams.length) {
      beamTableBody.lastElementChild.remove();
    }
    while (beamTableBody.children.length < beams.length) {
      beamTableBody.appendChild(createBeamTableRow());
    }

    beams.forEach((b, idx) => {
      const tr = beamTableBody.children[idx];
      const cells = tr._cells;
      tr.dataset.beamId = String(b.beam_id);
      tr.classList.toggle('selected', b.beam_id === selectedBeamId);

      const color = BEAM_COLORS[b.beam_id % BEAM_COLORS.length];
      const name = beamName(b.beam_id);
      const targetStr = b.celestial_target && b.celestial_target.is_set
        ? `${b.celestial_target.ra_deg.toFixed(2)}°, ${b.celestial_target.dec_deg.toFixed(2)}°`
        : '--';

      const r = Math.sqrt(b.l0 * b.l0 + b.m0 * b.m0);
      const altDeg = (90.0 - Math.asin(Math.min(1.0, r)) * 180.0 / Math.PI).toFixed(1);
      const azDeg = ((Math.atan2(b.l0, b.m0) * 180.0 / Math.PI + 360.0) % 360.0).toFixed(1);

      let seamRateStr = 'Δφ: +0.00 rad/s';
      if (b.dl !== undefined || b.dm !== undefined) {
        const rate = Math.sqrt((b.dl || 0) ** 2 + (b.dm || 0) ** 2) * 50;
        const sign = (b.dl || 0) >= 0 ? '+' : '-';
        seamRateStr = `Δφ: ${sign}${rate.toFixed(2)} rad/s`;
      } else if (currentStatus && currentStatus.subframe_interpolation_enabled) {
        seamRateStr = 'Δφ: +0.04 rad/s';
      }

      let peakDb = '--';
      if (latestSpectrometer && latestSpectrometer.beams && latestSpectrometer.beams[b.beam_id]) {
        const spec = latestSpectrometer.beams[b.beam_id];
        if (spec.stats && spec.stats.max !== undefined) {
          peakDb = `${spec.stats.max.toFixed(1)} dB`;
        }
      }

      cells.cId.style.color = color;
      cells.cId.textContent = `● #${b.beam_id}`;

      if (name) {
        if (cells.cAlias.firstChild !== cells.aliasStrong) {
          cells.cAlias.replaceChildren(cells.aliasStrong);
        }
        cells.aliasStrong.textContent = name;
      } else if (cells.cAlias.firstChild !== cells.aliasLabel) {
        cells.cAlias.replaceChildren(cells.aliasLabel);
      }

      cells.cRaDec.textContent = targetStr;
      cells.cAzEl.textContent = `${azDeg}° / ${altDeg}°`;
      cells.cLm.textContent = `(${b.l0 >= 0 ? '+' : ''}${b.l0.toFixed(4)}, ${b.m0 >= 0 ? '+' : ''}${b.m0.toFixed(4)})`;
      cells.seamSpan.textContent = seamRateStr;
      cells.peakSpan.textContent = peakDb;
      cells.steerBtn.setAttribute('data-beam', String(b.beam_id));
    });
  }

  async function selectBeam(beamId) {
    selectedBeamId = beamId;
    if (lmBeamSelect) lmBeamSelect.value = beamId;
    if (celBeamSelect) celBeamSelect.value = beamId;

    if (currentStatus && currentStatus.beams) {
      const b = currentStatus.beams.find(x => x.beam_id === beamId);
      if (b) {
        document.getElementById('lm-l0').value = b.l0.toFixed(4);
        document.getElementById('lm-m0').value = b.m0.toFixed(4);
        if (b.celestial_target && b.celestial_target.is_set) {
          document.getElementById('cel-ra').value = b.celestial_target.ra_deg.toFixed(2);
          document.getElementById('cel-dec').value = b.celestial_target.dec_deg.toFixed(2);
        }
      }
    }

    try {
      const res = await fetch(`/api/history?beam_id=${beamId}`);
      if (res.ok) beamTrails[beamId] = await res.json();
    } catch (e) {
      // Ignore trail errors
    }

    renderBeamTable(currentStatus ? currentStatus.beams : []);
    requestAnimationFrame(drawSkyMap);
  }

  function drawSkyMap() {
    const setup = resizeHiDPICanvas(skyCanvas);
    if (!setup) return;
    const { ctx, width, height } = setup;

    const cx = width / 2;
    const cy = height / 2;
    const r = Math.max(20, Math.min(width, height) / 2 - 18);

    ctx.fillStyle = '#04070d';
    ctx.fillRect(0, 0, width, height);

    ctx.strokeStyle = '#22324e';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = '#152034';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.5, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.strokeStyle = '#18243a';
    ctx.beginPath();
    ctx.moveTo(cx - r, cy);
    ctx.lineTo(cx + r, cy);
    ctx.moveTo(cx, cy - r);
    ctx.lineTo(cx, cy + r);
    ctx.stroke();

    ctx.fillStyle = '#8fa5c2';
    ctx.font = '9px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', cx, cy - r - 8);
    ctx.fillText('S', cx, cy + r + 8);
    ctx.fillText('E', cx + r + 8, cy);
    ctx.fillText('W', cx - r - 8, cy);

    const trail = beamTrails[selectedBeamId];
    if (trail && trail.length > 1) {
      ctx.strokeStyle = 'rgba(0, 229, 255, 0.45)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      trail.forEach((pt, idx) => {
        const tx = cx + pt.l0 * r;
        const ty = cy - pt.m0 * r;
        if (idx === 0) ctx.moveTo(tx, ty);
        else ctx.lineTo(tx, ty);
      });
      ctx.stroke();
    }

    if (currentStatus && currentStatus.beams) {
      currentStatus.beams.forEach(b => {
        const bx = cx + b.l0 * r;
        const by = cy - b.m0 * r;
        const color = BEAM_COLORS[b.beam_id % BEAM_COLORS.length];

        if (b.beam_id === selectedBeamId) {
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(bx, by, 7, 0, Math.PI * 2);
          ctx.stroke();
        }

        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(bx, by, 4, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 9px ui-monospace, monospace';
        ctx.textAlign = 'left';
        ctx.fillText(`B${b.beam_id}`, bx + 6, by - 3);
      });
    }
  }

  function updateSpectrometerViewSelect(beams) {
    if (!specViewSelect) return;
    const beamIds = Object.keys(beams).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    const expected = ['all', ...beamIds];
    const existing = Array.from(specViewSelect.options).map(o => o.value);

    if (existing.length !== expected.length || !expected.every((val, i) => existing[i] === val)) {
      const prev = specViewSelect.value;
      specViewSelect.innerHTML = '<option value="all">All Active Beams</option>';
      beamIds.forEach(id => {
        const opt = document.createElement('option');
        opt.value = id;
        opt.textContent = beams[id].label || `Beam ${id}`;
        specViewSelect.appendChild(opt);
      });
      if (expected.includes(prev)) specViewSelect.value = prev;
    }

    if (waterfallBeamSelect) {
      const prevWf = waterfallBeamSelect.value;
      const wfExpected = ['all', ...beamIds];
      const wfExisting = Array.from(waterfallBeamSelect.options).map(o => o.value);
      if (wfExisting.length !== wfExpected.length || !wfExpected.every((v, i) => wfExisting[i] === v)) {
        waterfallBeamSelect.innerHTML = '<option value="all">All Tracked Beams</option>';
        beamIds.forEach(id => {
          const opt = document.createElement('option');
          opt.value = id;
          opt.textContent = `Beam #${id} Only`;
          waterfallBeamSelect.appendChild(opt);
        });
        if (wfExpected.includes(prevWf)) waterfallBeamSelect.value = prevWf;
      }
    }
  }

  function renderSpectrometerFooter(beams) {
    if (!specLegend || !specStats) return;
    const beamIds = Object.keys(beams).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    const legendSig = beamIds.map(id => `${id}:${beams[id].label || ''}`).join('|');

    if (legendSig !== lastSpecLegendSig) {
      lastSpecLegendSig = legendSig;
      const frag = document.createDocumentFragment();
      beamIds.forEach(id => {
        const b = beams[id];
        const color = BEAM_COLORS[parseInt(id, 10) % BEAM_COLORS.length];
        const pill = document.createElement('div');
        pill.className = 'spec-pill';
        const dot = document.createElement('span');
        dot.className = 'spec-pill-dot';
        dot.style.backgroundColor = color;
        const lbl = document.createElement('span');
        lbl.textContent = b.label || `Beam ${id}`;
        pill.append(dot, lbl);
        frag.appendChild(pill);
      });
      specLegend.replaceChildren(frag);
    }

    const statsTexts = [];
    beamIds.forEach(id => {
      const b = beams[id];
      if (b.stats) {
        statsTexts.push(
          `<span>B${id}: Max <strong>${b.stats.max.toFixed(1)} dB</strong> @ <strong>${b.stats.peak_freq_mhz.toFixed(1)} MHz</strong></span>`
        );
      }
    });
    const html = statsTexts.join(' · ');
    if (specStats._lastHtml !== html) {
      specStats._lastHtml = html;
      specStats.innerHTML = html;
    }
  }

  function computeSpecYBounds(beams, activeIds) {
    let aliveMin = Infinity;
    let aliveMax = -Infinity;
    activeIds.forEach(id => {
      const b = beams[id];
      if (!b || !b.power_db) return;
      for (let i = 0; i < b.power_db.length; i++) {
        const v = b.power_db[i];
        if (v !== null && Number.isFinite(v) && v > SPEC_BLANK_THRESH_DB) {
          if (v < aliveMin) aliveMin = v;
          if (v > aliveMax) aliveMax = v;
        }
      }
    });
    const hasAlive = aliveMin < Infinity;
    if (specYScaleMode === '-10') {
      return {
        dbMin: -10.0,
        dbMax: hasAlive ? Math.max(15.0, Math.ceil(aliveMax + 1.5)) : 15.0
      };
    }
    if (specYScaleMode === '0') {
      return {
        dbMin: 0.0,
        dbMax: hasAlive ? Math.max(15.0, Math.ceil(aliveMax + 1.5)) : 15.0
      };
    }
    if (specYScaleMode === '-45') {
      return {
        dbMin: -45.0,
        dbMax: hasAlive ? Math.max(15.0, Math.ceil(aliveMax + 1.5)) : 15.0
      };
    }
    if (hasAlive) {
      const dbMin = Math.max(-10.0, Math.floor((aliveMin - 1.5) / 2.0) * 2.0);
      const dbMax = Math.max(dbMin + 6.0, Math.ceil((aliveMax + 1.5) / 2.0) * 2.0);
      return { dbMin, dbMax };
    }
    return { dbMin: -10.0, dbMax: 15.0 };
  }

  function drawSpectrometer() {
    const setup = resizeHiDPICanvas(specCanvas);
    if (!setup) return;
    const { ctx, width, height } = setup;

    ctx.fillStyle = '#05080f';
    ctx.fillRect(0, 0, width, height);

    if (!latestSpectrometer || !latestSpectrometer.beams) {
      ctx.fillStyle = '#5a7192';
      ctx.font = '12px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Awaiting 672-channel line spectrum telemetry...', width / 2, height / 2);
      return;
    }

    const beams = latestSpectrometer.beams;
    const beamIds = Object.keys(beams).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    if (beamIds.length === 0) return;

    const activeIds = (specViewMode === 'all')
      ? beamIds
      : (beams[specViewMode] ? [specViewMode] : beamIds);

    const padL = 42, padR = 14, padT = 12, padB = 24;
    const plotW = Math.max(10, width - padL - padR);
    const plotH = Math.max(10, height - padT - padB);
    const fMin = 300.0, fMax = 501.3;
    const { dbMin, dbMax } = computeSpecYBounds(beams, activeIds);

    // Subtle background shading for RFI-blanked channel regions
    const refBeam = beams[activeIds[0]];
    if (refBeam && refBeam.power_db && refBeam.power_db.length > 0) {
      const refPwr = refBeam.power_db;
      const refFreqs = (refBeam.frequencies_mhz && refBeam.frequencies_mhz.length === refPwr.length) ? refBeam.frequencies_mhz : null;
      const colW = Math.max(1.2, plotW / refPwr.length);
      ctx.fillStyle = 'rgba(239, 68, 68, 0.08)';
      for (let ch = 0; ch < refPwr.length; ch++) {
        const v = refPwr[ch];
        if (v !== null && Number.isFinite(v) && v <= SPEC_BLANK_THRESH_DB) {
          const freq = refFreqs ? refFreqs[ch] : (300.0 + (ch < 336 ? ch * 0.3 : 100.8 + (ch - 336) * 0.3));
          const x = padL + ((freq - fMin) / (fMax - fMin)) * plotW;
          ctx.fillRect(x - colW * 0.5, padT, colW, plotH);
        }
      }
    }

    if (trackerSpecMode === 'small-mult') {
      const nPlots = Math.max(1, activeIds.length);
      const subH = plotH / nPlots;

      activeIds.forEach((id, plotIdx) => {
        const b = beams[id];
        if (!b || !b.power_db || b.power_db.length === 0) return;
        const color = BEAM_COLORS[parseInt(id, 10) % BEAM_COLORS.length];
        const subTop = padT + plotIdx * subH;
        const numChannels = b.power_db.length;
        const freqs = (b.frequencies_mhz && b.frequencies_mhz.length === numChannels) ? b.frequencies_mhz : null;

        ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
        ctx.strokeRect(padL, subTop, plotW, subH - 2);

        const subX = padL + ((400.8 - fMin) / (fMax - fMin)) * plotW;
        ctx.strokeStyle = 'rgba(0, 229, 255, 0.2)';
        ctx.setLineDash([2, 2]);
        ctx.beginPath();
        ctx.moveTo(subX, subTop);
        ctx.lineTo(subX, subTop + subH - 2);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.fillStyle = color;
        ctx.font = '600 10px ui-monospace, monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText(b.label || `Beam #${id}`, padL + 6, subTop + 4);

        ctx.strokeStyle = color;
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        let drawing = false;
        for (let ch = 0; ch < numChannels; ch++) {
          const val = b.power_db[ch];
          if (val === null || !Number.isFinite(val) || val <= SPEC_BLANK_THRESH_DB) {
            drawing = false;
            continue;
          }
          const freq = freqs ? freqs[ch] : (300.0 + (ch < 336 ? ch * 0.3 : 100.8 + (ch - 336) * 0.3));
          const x = padL + ((freq - fMin) / (fMax - fMin)) * plotW;
          const db = Math.max(dbMin, Math.min(dbMax, val));
          const y = subTop + (1.0 - (db - dbMin) / (dbMax - dbMin)) * (subH - 4);
          if (!drawing) {
            ctx.moveTo(x, y);
            drawing = true;
          } else {
            ctx.lineTo(x, y);
          }
        }
        ctx.stroke();
      });

      ctx.fillStyle = '#5a7192';
      ctx.font = '10px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      [300, 350, 400.8, 450, 500].forEach(freq => {
        const x = padL + ((freq - fMin) / (fMax - fMin)) * plotW;
        ctx.fillText(`${freq} MHz`, x, padT + plotH + 5);
      });
      return;
    }

    ctx.strokeStyle = '#121d33';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#5a7192';
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    const span = dbMax - dbMin;
    const yStep = span <= 16 ? 2 : span <= 35 ? 5 : 10;
    for (let db = Math.ceil(dbMin / yStep) * yStep; db <= dbMax; db += yStep) {
      const y = padT + (1.0 - (db - dbMin) / span) * plotH;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      ctx.fillText(`${db}`, padL - 6, y);
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    [300, 350, 400, 450, 500].forEach(freq => {
      const x = padL + ((freq - fMin) / (fMax - fMin)) * plotW;
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, padT + plotH);
      ctx.stroke();
      ctx.fillText(`${freq} MHz`, x, padT + plotH + 6);
    });

    const subbandX = padL + ((400.8 - fMin) / (fMax - fMin)) * plotW;
    ctx.strokeStyle = 'rgba(0, 229, 255, 0.45)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(subbandX, padT);
    ctx.lineTo(subbandX, padT + plotH);
    ctx.stroke();
    ctx.setLineDash([]);

    activeIds.forEach(id => {
      const b = beams[id];
      if (!b || !b.power_db || b.power_db.length === 0) return;
      const numChannels = b.power_db.length;
      const freqs = (b.frequencies_mhz && b.frequencies_mhz.length === numChannels) ? b.frequencies_mhz : null;
      const color = BEAM_COLORS[parseInt(id, 10) % BEAM_COLORS.length];

      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      let drawing = false;
      for (let ch = 0; ch < numChannels; ch++) {
        const val = b.power_db[ch];
        if (val === null || !Number.isFinite(val) || val <= SPEC_BLANK_THRESH_DB) {
          drawing = false;
          continue;
        }
        const freq = freqs ? freqs[ch] : (300.0 + (ch < 336 ? ch * 0.3 : 100.8 + (ch - 336) * 0.3));
        const x = padL + ((freq - fMin) / (fMax - fMin)) * plotW;
        const db = Math.max(dbMin, Math.min(dbMax, val));
        const y = padT + (1.0 - (db - dbMin) / span) * plotH;
        if (!drawing) {
          ctx.moveTo(x, y);
          drawing = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    });

    if (specHover.active && specHover.cssX >= padL && specHover.cssX <= padL + plotW) {
      const normX = (specHover.cssX - padL) / plotW;
      const targetFreq = fMin + normX * (fMax - fMin);
      const chIdx = targetFreq < 400.65
        ? Math.min(335, Math.max(0, Math.round((targetFreq - 300.0) / 0.3)))
        : Math.min(671, Math.max(336, 336 + Math.round((targetFreq - 400.8) / 0.3)));
      const freqMhz = chIdx < 336 ? (300.0 + chIdx * 0.3) : (400.8 + (chIdx - 336) * 0.3);

      ctx.strokeStyle = '#ffffff';
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(specHover.cssX, padT);
      ctx.lineTo(specHover.cssX, padT + plotH);
      ctx.stroke();
      ctx.setLineDash([]);

      let readout = `Ch ${chIdx} | ${freqMhz.toFixed(2)} MHz`;
      activeIds.forEach(id => {
        const b = beams[id];
        if (b && b.power_db && b.power_db[chIdx] !== undefined && b.power_db[chIdx] !== null) {
          const v = b.power_db[chIdx];
          readout += v <= SPEC_BLANK_THRESH_DB ? ` | B${id}: BLANKED` : ` | B${id}: ${v.toFixed(1)} dB`;
        }
      });
      if (specCursorReadout) specCursorReadout.textContent = readout;
    }
  }

  function getWaterfallOffscreen(beamId, maxTimeCols, numChannels) {
    let entry = waterfallOffscreenByBeam[beamId];
    if (!entry || entry.width !== maxTimeCols || entry.height !== numChannels) {
      const offCanvas = document.createElement('canvas');
      offCanvas.width = maxTimeCols;
      offCanvas.height = numChannels;
      const offCtx = offCanvas.getContext('2d');
      const imgData = offCtx.createImageData(maxTimeCols, numChannels);
      entry = { offCanvas, offCtx, imgData, width: maxTimeCols, height: numChannels };
      waterfallOffscreenByBeam[beamId] = entry;
    }
    return entry;
  }

  function computeWaterfallBounds(displayIds, beams) {
    if (waterfallScaleMode === 'sync') {
      if (beams && Object.keys(beams).length > 0) {
        const allSpecIds = Object.keys(beams).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
        const specIds = (specViewMode === 'all')
          ? allSpecIds
          : (beams[specViewMode] ? [specViewMode] : allSpecIds);
        return computeSpecYBounds(beams, specIds);
      }
      return { dbMin: -10.0, dbMax: 15.0 };
    }
    if (waterfallScaleMode === '-5') return { dbMin: -5.0, dbMax: 10.0 };
    if (waterfallScaleMode === '-10') return { dbMin: -10.0, dbMax: 15.0 };
    if (waterfallScaleMode === '0') return { dbMin: 0.0, dbMax: 15.0 };
    if (waterfallScaleMode === '-45') return { dbMin: -45.0, dbMax: 15.0 };

    // 'auto': scan alive values across displayed waterfall histories
    let aliveMin = Infinity;
    let aliveMax = -Infinity;
    (displayIds || []).forEach(id => {
      const hist = waterfallHistoriesByBeam[id];
      if (!hist) return;
      for (let r = 0; r < hist.length; r++) {
        const powers = hist[r] && hist[r].power;
        if (!powers) continue;
        for (let ch = 0; ch < powers.length; ch++) {
          const v = powers[ch];
          if (v !== null && Number.isFinite(v) && v > SPEC_BLANK_THRESH_DB) {
            if (v < aliveMin) aliveMin = v;
            if (v > aliveMax) aliveMax = v;
          }
        }
      }
    });
    if (aliveMin < Infinity) {
      const dbMin = Math.max(-10.0, Math.floor((aliveMin - 1.5) / 2.0) * 2.0);
      const dbMax = Math.max(dbMin + 6.0, Math.ceil((aliveMax + 1.5) / 2.0) * 2.0);
      return { dbMin, dbMax };
    }
    return { dbMin: -10.0, dbMax: 15.0 };
  }

  function renderWaterfallCanvas(canvas, history, beamId, bounds) {
    const setup = resizeHiDPICanvas(canvas);
    if (!setup) return;
    const { ctx, width, height } = setup;

    ctx.fillStyle = '#04070d';
    ctx.fillRect(0, 0, width, height);

    if (!history || history.length === 0) {
      ctx.fillStyle = '#5a7192';
      ctx.font = '11px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Accumulating 672-ch waterfall history...', width / 2, height / 2);
      return;
    }

    const padL = 48, padR = 10, padT = 8, padB = 20;
    const plotW = Math.max(20, width - padL - padR);
    const plotH = Math.max(20, height - padT - padB);
    const fMin = 300.0, fMax = 501.3;

    const maxCols = MAX_WATERFALL_ROWS;
    const numRows = Math.min(history.length, maxCols);
    const numChannels = (history[0].power && history[0].power.length > 0) ? history[0].power.length : 672;
    const entry = getWaterfallOffscreen(String(beamId), maxCols, numChannels);
    const data = entry.imgData.data;
    const lut = WATERFALL_LUTS[waterfallPalette] || WATERFALL_LUTS.cividis;
    const dbMin = (bounds && Number.isFinite(bounds.dbMin)) ? bounds.dbMin : -10.0;
    const dbMax = (bounds && Number.isFinite(bounds.dbMax) && bounds.dbMax > dbMin) ? bounds.dbMax : (dbMin + 25.0);
    const invSpan = 255.0 / (dbMax - dbMin);

    // Clear empty left time columns (oldest side) to dark background
    const startCol = maxCols - numRows;
    for (let y = 0; y < numChannels; y++) {
      const rowBase = y * maxCols * 4;
      for (let x = 0; x < startCol; x++) {
        const pIdx = rowBase + x * 4;
        data[pIdx] = 4;
        data[pIdx + 1] = 7;
        data[pIdx + 2] = 13;
        data[pIdx + 3] = 255;
      }
    }

    // Populate X = time (right = newest history[0], scrolling left), Y = frequency (bottom = 300 MHz, top = 501.3 MHz)
    for (let r = 0; r < numRows; r++) {
      const col = (maxCols - 1) - r;
      const powers = history[r].power;
      const plen = powers ? powers.length : 0;
      for (let ch = 0; ch < numChannels; ch++) {
        const row = (numChannels - 1) - ch;
        const pIdx = (row * maxCols + col) * 4;
        const v = ch < plen ? powers[ch] : null;
        if (v === null || !Number.isFinite(v) || v <= SPEC_BLANK_THRESH_DB) {
          data[pIdx] = 7;
          data[pIdx + 1] = 12;
          data[pIdx + 2] = 24;
          data[pIdx + 3] = 255;
        } else {
          let lutIdx = Math.round((v - dbMin) * invSpan);
          if (lutIdx < 0) lutIdx = 0;
          else if (lutIdx > 255) lutIdx = 255;
          const li = lutIdx * 4;
          data[pIdx] = lut[li];
          data[pIdx + 1] = lut[li + 1];
          data[pIdx + 2] = lut[li + 2];
          data[pIdx + 3] = 255;
        }
      }
    }

    entry.offCtx.putImageData(entry.imgData, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(entry.offCanvas, padL, padT, plotW, plotH);

    // Plot border
    ctx.strokeStyle = '#1e2c48';
    ctx.lineWidth = 1;
    ctx.strokeRect(padL + 0.5, padT + 0.5, plotW - 1, plotH - 1);

    // Y-axis Frequency ticks + horizontal 400.8 MHz split line
    ctx.font = '9.5px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    [300, 350, 400.8, 450, 500].forEach(freq => {
      const y = padT + (1.0 - (freq - fMin) / (fMax - fMin)) * plotH;
      const isSplit = Math.abs(freq - 400.8) < 0.1;
      if (isSplit) {
        ctx.strokeStyle = 'rgba(245, 158, 11, 0.45)';
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + plotW, y);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.fillStyle = isSplit ? '#fbbf24' : '#8fa5c2';
      ctx.fillText(`${freq}`, padL - 5, y);
    });

    // X-axis Time ticks (Oldest -> Now)
    const cadenceS = (latestSpectrometer && latestSpectrometer.cadence_s) ? latestSpectrometer.cadence_s : 1.0;
    const totalSec = Math.round(maxCols * cadenceS);
    ctx.fillStyle = '#8fa5c2';
    ctx.textBaseline = 'top';
    [
      { frac: 0.0, text: `-${totalSec}s`, align: 'left' },
      { frac: 0.333, text: `-${Math.round(totalSec * 2 / 3)}s`, align: 'center' },
      { frac: 0.667, text: `-${Math.round(totalSec / 3)}s`, align: 'center' },
      { frac: 1.0, text: 'Now', align: 'right' }
    ].forEach(tk => {
      const x = padL + tk.frac * plotW;
      ctx.textAlign = tk.align;
      ctx.fillText(tk.text, x, padT + plotH + 5);
    });
  }

  function drawMultiWaterfalls() {
    if (!multiWaterfallStack) return;
    const beams = (latestSpectrometer && latestSpectrometer.beams) ? latestSpectrometer.beams : { 0: { label: 'Beam 0' } };
    const allIds = Object.keys(beams).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    const displayIds = (waterfallFilterMode === 'all')
      ? allIds
      : (allIds.includes(String(waterfallFilterMode)) ? [String(waterfallFilterMode)] : allIds);

    Array.from(multiWaterfallStack.children).forEach(child => {
      const stripId = child.getAttribute('data-beam-id');
      if (!displayIds.includes(stripId)) {
        child.remove();
      }
    });

    const wfBounds = computeWaterfallBounds(displayIds, beams);
    const minLbl = `${wfBounds.dbMin > 0 ? '+' : ''}${wfBounds.dbMin.toFixed(0)} dB`;
    const maxLbl = `${wfBounds.dbMax > 0 ? '+' : ''}${wfBounds.dbMax.toFixed(0)} dB`;
    if (waterfallCbMin && waterfallCbMin.textContent !== minLbl) waterfallCbMin.textContent = minLbl;
    if (waterfallCbMax && waterfallCbMax.textContent !== maxLbl) waterfallCbMax.textContent = maxLbl;

    displayIds.forEach(id => {
      let strip = document.getElementById(`wf-strip-beam-${id}`);
      if (!strip) {
        strip = document.createElement('div');
        strip.className = 'waterfall-strip';
        strip.id = `wf-strip-beam-${id}`;
        strip.setAttribute('data-beam-id', id);
        strip.innerHTML = `
          <div class="waterfall-strip-header">
            <span class="wf-strip-label" id="wf-label-${id}">Tracker #${id}</span>
            <span class="wf-strip-metric monospace" id="wf-peak-${id}">-- dB</span>
          </div>
          <div class="canvas-wrap waterfall-canvas-wrap">
            <canvas id="wf-canvas-${id}"></canvas>
          </div>
        `;
        multiWaterfallStack.appendChild(strip);
      }

      const bObj = beams[id];
      const bName = beamName(id);
      const color = BEAM_COLORS[parseInt(id, 10) % BEAM_COLORS.length];
      const lbl = strip.querySelector(`#wf-label-${id}`);
      const pk = strip.querySelector(`#wf-peak-${id}`);

      if (lbl) {
        const nextLabel = `● Tracker #${id}${bName ? ' (' + bName + ')' : ''}`;
        if (lbl.textContent !== nextLabel) lbl.textContent = nextLabel;
        lbl.style.color = color;
      }
      if (pk && bObj && bObj.stats && bObj.stats.max !== undefined) {
        const nextPk = `Peak: ${bObj.stats.max.toFixed(1)} dB @ ${bObj.stats.peak_freq_mhz.toFixed(1)} MHz`;
        if (pk.textContent !== nextPk) pk.textContent = nextPk;
      }

      const c = strip.querySelector(`#wf-canvas-${id}`);
      if (c) {
        renderWaterfallCanvas(c, waterfallHistoriesByBeam[id] || [], id, wfBounds);
      }
    });
  }

  // ==========================================================================
  // TAB 2: Real-Time RFI Mitigation (cudaRfiMitigationCommand)
  // ==========================================================================
  function decodeFlagBitsHtml(bits) {
    if (!bits) return '<span class="badge badge-xs status-nominal-badge">CLEAN</span>';
    const badges = [];
    RFI_FLAG_DEFS.forEach(def => {
      if ((bits & def.bit) !== 0) {
        badges.push(`<span class="rfi-flag-badge ${def.cls}" title="${def.desc} — Tune: ${def.param}">${def.label}</span>`);
      }
    });
    return badges.length > 0 ? badges.join('') : `<span class="rfi-flag-badge">0x${bits.toString(16)}</span>`;
  }

  function decodeFlagBitsText(bits) {
    if (!bits) return 'CLEAN';
    const names = [];
    RFI_FLAG_DEFS.forEach(def => {
      if ((bits & def.bit) !== 0) names.push(def.label);
    });
    return names.length > 0 ? names.join('|') : `0x${bits.toString(16)}`;
  }

  function populateRfiControls(st) {
    if (!st || rfiFormDirty) return;
    const active = document.activeElement;
    if (formRfiConfig && active && formRfiConfig.contains(active)) return;

    const setCheck = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.checked = !!val;
    };
    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el && val !== undefined && val !== null) el.value = val;
    };

    setCheck('rfi-cfg-enabled', st.enabled);
    setCheck('rfi-cfg-blank', st.blank_voltages_enabled);
    setCheck('rfi-cfg-sk', st.enable_sk_check);
    setCheck('rfi-cfg-burst', st.enable_time_burst_check);
    setCheck('rfi-cfg-mad', st.enable_freq_mad_check);
    setCheck('rfi-cfg-sat', st.enable_saturation_check);
    setCheck('rfi-cfg-sir', st.enable_morphology_sir);
    setCheck('rfi-cfg-ema', st.enable_persistent_ema);

    setVal('rfi-cfg-sk-thresh', st.sk_sigma_threshold);
    setVal('rfi-cfg-burst-thresh', st.burst_sigma_threshold);
    setVal('rfi-cfg-mad-thresh', st.mad_sigma_threshold);
    setVal('rfi-cfg-win-half', st.freq_window_half_width);
    setVal('rfi-cfg-sat-thresh', st.saturation_fraction_threshold);
    setVal('rfi-cfg-ema-alpha', st.ema_alpha);
    setVal('rfi-cfg-edge-ignore', st.edge_channels_to_ignore);

    const notchStr = (st.static_notch_bands_mhz || [])
      .map(pair => `${Number(pair[0]).toFixed(1)}-${Number(pair[1]).toFixed(1)}`)
      .join(', ');
    setVal('rfi-cfg-notches', notchStr);
  }

  function parseNotchBandsInput(raw) {
    const text = (raw || '').trim();
    if (!text) return [];
    const bands = [];
    text.split(',').forEach(part => {
      const clean = part.trim();
      if (!clean) return;
      const pieces = clean.split('-').map(s => parseFloat(s.trim()));
      if (pieces.length === 2 && !isNaN(pieces[0]) && !isNaN(pieces[1])) {
        bands.push([Math.min(pieces[0], pieces[1]), Math.max(pieces[0], pieces[1])]);
      }
    });
    return bands;
  }

  function createRfiTopRow() {
    const tr = document.createElement('tr');
    const cFreq = document.createElement('td');
    const freqStrong = document.createElement('strong');
    cFreq.appendChild(freqStrong);

    const cPwr = document.createElement('td');
    const cMeanSk = document.createElement('td');
    const cMaxSk = document.createElement('td');
    const cMad = document.createElement('td');

    const cFrac = document.createElement('td');
    const fracStrong = document.createElement('strong');
    cFrac.appendChild(fracStrong);

    const cBits = document.createElement('td');
    const cAct = document.createElement('td');
    const btn = document.createElement('button');
    btn.className = 'btn btn-xs btn-outline btn-reset-ch-ema';
    btn.textContent = 'Reset EMA';
    cAct.appendChild(btn);

    tr.append(cFreq, cPwr, cMeanSk, cMaxSk, cMad, cFrac, cBits, cAct);
    tr._cells = { freqStrong, cPwr, cMeanSk, cMaxSk, cMad, fracStrong, cBits, btn };
    return tr;
  }

  function renderRfiTopTable(topList) {
    if (!rfiTopTbody) return;
    if (rfiTopSummary) {
      rfiTopSummary.textContent = `${topList.length} top flagged channel${topList.length === 1 ? '' : 's'}`;
    }
    if (!topList || topList.length === 0) {
      if (!rfiTopTbody.querySelector('tr.empty-row')) {
        rfiTopTbody.innerHTML = '<tr class="empty-row"><td colspan="8" class="empty-state">No flagged RFI channels in current frame</td></tr>';
      }
      return;
    }

    const emptyRow = rfiTopTbody.querySelector('tr.empty-row');
    if (emptyRow) emptyRow.remove();
    Array.from(rfiTopTbody.children).forEach(r => { if (!r._cells) r.remove(); });

    while (rfiTopTbody.children.length > topList.length) {
      rfiTopTbody.lastElementChild.remove();
    }
    while (rfiTopTbody.children.length < topList.length) {
      rfiTopTbody.appendChild(createRfiTopRow());
    }

    topList.forEach((ch, idx) => {
      const tr = rfiTopTbody.children[idx];
      const cells = tr._cells;
      cells.freqStrong.textContent = ch.freq_mhz.toFixed(3);
      cells.cPwr.textContent = ch.mean_power.toFixed(3);
      cells.cMeanSk.textContent = ch.mean_sk.toFixed(3);
      cells.cMaxSk.textContent = ch.max_sk.toFixed(3);
      cells.cMad.textContent = ch.freq_mad_z.toFixed(2);
      cells.fracStrong.textContent = `${(ch.flagged_chunk_fraction * 100).toFixed(1)}%`;
      const bitsHtml = decodeFlagBitsHtml(ch.flag_bits);
      if (cells.cBits._lastHtml !== bitsHtml) {
        cells.cBits._lastHtml = bitsHtml;
        cells.cBits.innerHTML = bitsHtml;
      }
      cells.btn.setAttribute('data-freq', String(ch.freq_mhz));
    });
  }

  function drawRfiSpectrum() {
    const setup = resizeHiDPICanvas(rfiSpectrumCanvas);
    if (!setup) return;
    const { ctx, width, height } = setup;

    ctx.fillStyle = '#05080f';
    ctx.fillRect(0, 0, width, height);

    const channels = latestRfiChannels && latestRfiChannels.channels ? latestRfiChannels.channels : [];
    if (channels.length === 0) {
      ctx.fillStyle = '#5a7192';
      ctx.font = '12px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Awaiting 672-channel RFI diagnostics from cudaRfiMitigationCommand...', width / 2, height / 2);
      return;
    }

    const padL = 48, padR = 44, padT = 16, padB = 26;
    const plotW = Math.max(10, width - padL - padR);
    const plotH = Math.max(10, height - padT - padB);
    const fMin = 300.0;
    const fMax = 501.3;
    const n = channels.length;

    const xForFreq = (f) => padL + ((f - fMin) / (fMax - fMin)) * plotW;

    // 1. Static Notch Shaded Spans
    const notches = (latestRfiStatus && latestRfiStatus.static_notch_bands_mhz) || [];
    notches.forEach(pair => {
      if (pair.length < 2) return;
      const x0 = Math.max(padL, xForFreq(pair[0]));
      const x1 = Math.min(padL + plotW, xForFreq(pair[1]));
      if (x1 > x0) {
        ctx.fillStyle = 'rgba(168, 85, 247, 0.14)';
        ctx.fillRect(x0, padT, x1 - x0, plotH);
      }
    });

    // 2. Dynamic Flagged Channel Highlight Bars
    const colW = Math.max(1.2, plotW / n);
    channels.forEach((ch) => {
      if (ch.flag_bits !== 0 && (ch.flag_bits & (1 << 4)) === 0) {
        const cx = xForFreq(ch.freq_mhz);
        ctx.fillStyle = 'rgba(239, 68, 68, 0.22)';
        ctx.fillRect(cx - colW * 0.5, padT, colW, plotH);
      }
    });

    // 3. Grid Lines
    ctx.strokeStyle = '#141d2e';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#64748b';
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    [300, 350, 400.8, 450, 500].forEach(freq => {
      const x = xForFreq(freq);
      const isSplit = Math.abs(freq - 400.8) < 0.1;
      ctx.strokeStyle = isSplit ? 'rgba(0, 229, 255, 0.45)' : '#141d2e';
      if (isSplit) ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, padT + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = isSplit ? '#00e5ff' : '#64748b';
      ctx.fillText(`${freq}`, x, padT + plotH + 6);
    });

    // Compute value ranges
    const powers = channels.map(c => c.mean_power);
    const sks = channels.map(c => c.mean_sk);
    const mads = channels.map(c => c.freq_mad_z);

    const drawSeries = (vals, minVal, maxVal, color, lineW) => {
      const span = Math.max(1e-3, maxVal - minVal);
      ctx.strokeStyle = color;
      ctx.lineWidth = lineW;
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const x = xForFreq(channels[i].freq_mhz);
        const clamped = Math.max(minVal, Math.min(maxVal, vals[i]));
        const y = padT + (1.0 - (clamped - minVal) / span) * plotH;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    };

    const drawLeftAxis = (minVal, maxVal, label) => {
      ctx.fillStyle = '#00e5ff';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.font = '9.5px ui-monospace, monospace';
      for (let k = 0; k <= 4; k++) {
        const v = minVal + (k / 4) * (maxVal - minVal);
        const y = padT + (1.0 - k / 4) * plotH;
        ctx.fillText(v.toFixed(1), padL - 5, y);
      }
      ctx.textAlign = 'left';
      ctx.fillText(label, padL + 4, padT + 8);
    };

    const pMax = Math.max(5.0, Math.min(40.0, Math.max(...powers) * 1.1));
    if (rfiMetricMode === 'power') {
      drawLeftAxis(0.0, pMax, 'Mean Power (LSB²)');
      drawSeries(powers, 0.0, pMax, '#00e5ff', 1.6);
    } else if (rfiMetricMode === 'sk') {
      const skMax = Math.max(2.5, Math.min(10.0, Math.max(...sks) * 1.1));
      drawLeftAxis(0.0, skMax, 'Spectral Kurtosis (SK)');
      drawSeries(sks, 0.0, skMax, '#f59e0b', 1.6);
    } else if (rfiMetricMode === 'mad') {
      const madMax = Math.max(8.0, Math.min(30.0, Math.max(...mads.map(Math.abs)) * 1.1));
      drawLeftAxis(-4.0, madMax, 'Freq MAD Z-Score');
      drawSeries(mads, -4.0, madMax, '#a855f7', 1.6);
    } else {
      // Combined: Power (left axis, cyan) + SK (right axis, amber)
      drawLeftAxis(0.0, pMax, 'Power (LSB²)');
      drawSeries(powers, 0.0, pMax, '#00e5ff', 1.5);

      const skMax = 4.0;
      drawSeries(sks, 0.0, skMax, '#f59e0b', 1.2);
      ctx.fillStyle = '#f59e0b';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.font = '9.5px ui-monospace, monospace';
      for (let k = 0; k <= 4; k++) {
        const v = (k / 4) * skMax;
        const y = padT + (1.0 - k / 4) * plotH;
        ctx.fillText(`SK ${v.toFixed(1)}`, padL + plotW + 5, y);
      }
    }

    if (rfiHover.active && rfiHover.cssX >= padL && rfiHover.cssX <= padL + plotW) {
      const normX = (rfiHover.cssX - padL) / plotW;
      const targetFreq = fMin + normX * (fMax - fMin);
      let best = channels[0];
      let bestDist = Infinity;
      for (let i = 0; i < n; i++) {
        const d = Math.abs(channels[i].freq_mhz - targetFreq);
        if (d < bestDist) { bestDist = d; best = channels[i]; }
      }
      ctx.strokeStyle = '#ffffff';
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(rfiHover.cssX, padT);
      ctx.lineTo(rfiHover.cssX, padT + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
      if (rfiHoverReadout && best) {
        rfiHoverReadout.textContent =
          `${best.freq_mhz.toFixed(2)} MHz (SB${best.subband} Ch ${best.local_channel}) | Pwr=${best.mean_power.toFixed(2)} LSB² | SK=${best.mean_sk.toFixed(2)} (max ${best.max_sk.toFixed(2)}) | MAD_Z=${best.freq_mad_z.toFixed(2)} | Flag=${(best.flagged_chunk_fraction * 100).toFixed(0)}% [${decodeFlagBitsText(best.flag_bits)}]`;
      }
    }
  }

  async function applyRfiConfig() {
    const payload = {
      enabled: !!document.getElementById('rfi-cfg-enabled')?.checked,
      blank_voltages_enabled: !!document.getElementById('rfi-cfg-blank')?.checked,
      enable_sk_check: !!document.getElementById('rfi-cfg-sk')?.checked,
      sk_sigma_threshold: parseFloat(document.getElementById('rfi-cfg-sk-thresh')?.value || '4.5'),
      enable_time_burst_check: !!document.getElementById('rfi-cfg-burst')?.checked,
      burst_sigma_threshold: parseFloat(document.getElementById('rfi-cfg-burst-thresh')?.value || '5.0'),
      enable_freq_mad_check: !!document.getElementById('rfi-cfg-mad')?.checked,
      mad_sigma_threshold: parseFloat(document.getElementById('rfi-cfg-mad-thresh')?.value || '6.0'),
      freq_window_half_width: parseInt(document.getElementById('rfi-cfg-win-half')?.value || '8', 10),
      enable_saturation_check: !!document.getElementById('rfi-cfg-sat')?.checked,
      saturation_fraction_threshold: parseFloat(document.getElementById('rfi-cfg-sat-thresh')?.value || '0.02'),
      enable_morphology_sir: !!document.getElementById('rfi-cfg-sir')?.checked,
      enable_persistent_ema: !!document.getElementById('rfi-cfg-ema')?.checked,
      ema_alpha: parseFloat(document.getElementById('rfi-cfg-ema-alpha')?.value || '0.02'),
      edge_channels_to_ignore: parseInt(document.getElementById('rfi-cfg-edge-ignore')?.value || '0', 10),
      static_notch_bands_mhz: parseNotchBandsInput(document.getElementById('rfi-cfg-notches')?.value)
    };
    try {
      const res = await fetch('/api/rfi/configure', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const reply = await res.json();
      if (res.ok) {
        rfiFormDirty = false;
        showToast(reply.message || 'RFI configuration updated');
      } else {
        showToast(reply.detail || 'Failed to update RFI configuration', true);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function resetRfiEma(freqsMhz = null) {
    const payload = (freqsMhz && freqsMhz.length > 0)
      ? { freq_mhz: freqsMhz, all: false }
      : { all: true };
    try {
      const res = await fetch('/api/rfi/reset_ema', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const reply = await res.json();
      if (res.ok) {
        const msg = freqsMhz ? `Reset EMA baseline for ${freqsMhz.join(', ')} MHz` : 'Reset all RFI EMA baselines';
        showToast(msg);
      } else {
        showToast(reply.detail || 'Failed to reset EMA', true);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function pushPrewhiteningGains() {
    try {
      const res = await fetch('/api/rfi/prewhiten', { method: 'POST' });
      const reply = await res.json();
      if (res.ok) {
        showToast(`Pre-whitening gains pushed (${reply.subbands_updated || 1} subbands)`);
      } else {
        showToast(reply.detail || 'Failed to push pre-whitening gains', true);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  }

  // ==========================================================================
  // TAB 3: SEFD, Sensitivity & Calibration Renderers
  // ==========================================================================
  function createSefdBeamRow() {
    const tr = document.createElement('tr');
    const cId = document.createElement('td');
    cId.style.fontWeight = '700';
    const cName = document.createElement('td');
    const nameStrong = document.createElement('strong');
    cName.appendChild(nameStrong);
    const cLm = document.createElement('td');
    const cAzEl = document.createElement('td');
    const cResp = document.createElement('td');
    const cSefd = document.createElement('td');
    const sefdStrong = document.createElement('strong');
    sefdStrong.className = 'highlight';
    cSefd.appendChild(sefdStrong);
    const cSig = document.createElement('td');
    const cFmin = document.createElement('td');
    const cCal = document.createElement('td');
    const calBadge = document.createElement('span');
    cCal.appendChild(calBadge);
    const cAct = document.createElement('td');
    const toggleBtn = document.createElement('button');
    toggleBtn.className = 'btn btn-xs btn-outline btn-toggle-beam-cal';
    cAct.appendChild(toggleBtn);

    tr.append(cId, cName, cLm, cAzEl, cResp, cSefd, cSig, cFmin, cCal, cAct);
    tr._cells = { cId, nameStrong, cLm, cAzEl, cResp, sefdStrong, cSig, cFmin, calBadge, toggleBtn };
    return tr;
  }

  function renderSefdSummary(sefd) {
    if (!sefd) return;
    if (sefdNAlive) sefdNAlive.textContent = `${sefd.n_alive} / 64`;
    if (sefdSourceTag) sefdSourceTag.textContent = `Model: ${sefd.source || 'analytical'}`;
    if (sefdQuantSigma) sefdQuantSigma.textContent = `${sefd.quantizer_sigma_lsb.toFixed(3)} LSB`;
    if (sefdQuantQrms) sefdQuantQrms.textContent = `q_rms: ${sefd.quantizer_q_rms.toFixed(2)}`;
    if (sefdOptWindowBadge) {
      sefdOptWindowBadge.textContent = sefd.in_optimal_window ? 'OPTIMAL [0.93–2.64]' : 'OUT OF WINDOW';
      sefdOptWindowBadge.className = `badge badge-xs ${sefd.in_optimal_window ? 'status-nominal-badge' : 'status-clip-badge'}`;
    }
    if (sefdEtaQ) sefdEtaQ.textContent = sefd.quantizer_eta_q.toFixed(4);
    if (sefdMeanPwr) sefdMeanPwr.textContent = `Mean Power: ${sefd.mean_power_lsb2.toFixed(2)} LSB²`;
    if (sefdCleanBw) sefdCleanBw.textContent = `${sefd.clean_bandwidth_mhz.toFixed(1)} MHz`;
    if (sefdRfiFrac) sefdRfiFrac.textContent = `RFI Flagged: ${(sefd.rfi_flagged_fraction * 100).toFixed(2)}% of ${sefd.total_bandwidth_mhz.toFixed(1)} MHz`;
    if (sefdArrayZenith) sefdArrayZenith.textContent = `${(sefd.array_zenith_sefd_jy / 1000.0).toFixed(2)} kJy`;
    if (sefdSigmaS) sefdSigmaS.textContent = `${sefd.array_sigma_s_1s_jy.toFixed(2)} Jy`;
    if (sefdFluenceMin) sefdFluenceMin.textContent = `10σ 1ms F_min: ${sefd.array_fluence_min_1ms_jy_ms.toFixed(0)} Jy ms`;

    if (!sefdBeamTbody) return;
    const beams = sefd.beams || [];
    if (beams.length === 0) {
      if (!sefdBeamTbody.querySelector('tr.empty-row')) {
        sefdBeamTbody.innerHTML = '<tr class="empty-row"><td colspan="10" class="empty-state">No active tracked beams</td></tr>';
      }
      return;
    }

    const emptyRow = sefdBeamTbody.querySelector('tr.empty-row');
    if (emptyRow) emptyRow.remove();
    Array.from(sefdBeamTbody.children).forEach(r => { if (!r._cells) r.remove(); });

    while (sefdBeamTbody.children.length > beams.length) {
      sefdBeamTbody.lastElementChild.remove();
    }
    while (sefdBeamTbody.children.length < beams.length) {
      sefdBeamTbody.appendChild(createSefdBeamRow());
    }

    beams.forEach((b, idx) => {
      const tr = sefdBeamTbody.children[idx];
      const cells = tr._cells;
      const color = BEAM_COLORS[b.beam_id % BEAM_COLORS.length];
      const name = beamName(b.beam_id) || b.label || `Beam ${b.beam_id}`;
      const sefdKjy = b.sefd_beam_jy > 0 ? (b.sefd_beam_jy / 1000.0).toFixed(2) : '--';
      const sigS = b.sigma_s_1s_jy > 0 ? b.sigma_s_1s_jy.toFixed(2) : '--';
      const fMin = b.fluence_min_1ms_jy_ms > 0 ? b.fluence_min_1ms_jy_ms.toFixed(0) : '--';

      cells.cId.style.color = color;
      cells.cId.textContent = `● #${b.beam_id}`;
      cells.nameStrong.textContent = name;
      cells.cLm.textContent = `(${b.l0.toFixed(3)}, ${b.m0.toFixed(3)}, ${b.n0.toFixed(3)})`;
      cells.cAzEl.textContent = `${b.az_deg.toFixed(1)}° / ${b.alt_deg.toFixed(1)}°`;
      cells.cResp.textContent = b.element_response.toFixed(3);
      cells.sefdStrong.textContent = sefdKjy;
      cells.cSig.textContent = sigS;
      cells.cFmin.textContent = fMin;
      cells.calBadge.className = `badge badge-xs ${b.calibrated ? 'status-nominal-badge' : 'status-clip-badge'}`;
      cells.calBadge.textContent = b.calibrated ? 'CAL' : 'UNCAL';
      cells.toggleBtn.setAttribute('data-beam', String(b.beam_id));
      cells.toggleBtn.setAttribute('data-cal', String(!!b.calibrated));
      cells.toggleBtn.textContent = b.calibrated ? 'Disable' : 'Enable';
    });
  }

  function syncCalTaperControls(status) {
    if (!status) return;
    if (calCurrentFile && status.gains_file) {
      calCurrentFile.textContent = status.gains_file;
    }
    if (calGainsGen && status.gains_generation !== null && status.gains_generation !== undefined) {
      calGainsGen.textContent = `Gen: ${status.gains_generation}`;
    }
    if (calGainsInput && status.gains_file && !calGainsInput.value && document.activeElement !== calGainsInput) {
      calGainsInput.value = status.gains_file;
    }
    if (calGlobalToggle && status.apply_calibration_gains !== null && status.apply_calibration_gains !== undefined) {
      calGlobalToggle.checked = !!status.apply_calibration_gains;
    }
    if (calTaperDirty) return;
    const active = document.activeElement;
    if (formTaperConfig && active && formTaperConfig.contains(active)) return;

    if (taperTypeSelect && status.taper_type) taperTypeSelect.value = status.taper_type;
    if (taperPedestalInput && status.taper_pedestal !== null && status.taper_pedestal !== undefined) {
      taperPedestalInput.value = status.taper_pedestal;
    }
    if (taperNormalizeWeights && status.normalize_weights !== null && status.normalize_weights !== undefined) {
      taperNormalizeWeights.checked = !!status.normalize_weights;
    }
    if (taperWeightBislc && status.enable_weight_bislc !== null && status.enable_weight_bislc !== undefined) {
      taperWeightBislc.checked = !!status.enable_weight_bislc;
    }
    if (taperBislcLoading && status.bislc_diagonal_loading !== null && status.bislc_diagonal_loading !== undefined) {
      taperBislcLoading.value = status.bislc_diagonal_loading;
    }
  }

  async function toggleBeamCalibration(beamId, enabled) {
    try {
      const payload = beamId === null ? { enabled } : { beam_id: beamId, enabled };
      const res = await fetch('/api/calibration/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const reply = await res.json();
      if (res.ok) {
        showToast(reply.message || 'Calibration toggle updated');
      } else {
        showToast(reply.detail || 'Failed to toggle calibration', true);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  }

  // ==========================================================================
  // TAB 4: 8x8 Physical Array Health & HiDPI Masking Matrix
  // ==========================================================================
  function getAntennaPhysicalId(ant, fallbackIdx) {
    if (ant && ant.physical_id !== undefined && ant.physical_id !== null) {
      return ant.physical_id;
    }
    if (ant && ant.antenna_id !== undefined && ant.antenna_id !== null) {
      return ant.antenna_id;
    }
    return fallbackIdx;
  }

  function getSortedPhysicalAntennas() {
    const rawList = (latestAntennaMask && latestAntennaMask.antennas && latestAntennaMask.antennas.length === 64)
      ? latestAntennaMask.antennas
      : null;
    if (!rawList) return null;
    const ordered = new Array(64);
    for (let i = 0; i < rawList.length; i++) {
      const ant = rawList[i];
      const pid = getAntennaPhysicalId(ant, i);
      if (pid < 0 || pid >= 64 || ordered[pid]) return rawList;
      ordered[pid] = ant;
    }
    return ordered;
  }

  function normalizeAntennaStatus(ant) {
    const rawStatus = String((ant && ant.status) || 'HEALTHY').toUpperCase();
    const enabled = ant ? !!ant.enabled : true;
    const isMasked = !enabled || rawStatus === 'MANUAL_MASK' || rawStatus === 'MANUALLY_MASKED' || rawStatus === 'MASKED' || !!(ant && ant.masked);
    if (isMasked) {
      return {
        rawStatus, isMasked: true, accentColor: '#6366f1', badgeText: 'MASKED',
        statusClass: 'status-masked', lineColor: '#475569'
      };
    }
    if (rawStatus === 'SATURATED' || rawStatus === 'DC_LOCKED') {
      return {
        rawStatus, isMasked: false, accentColor: '#ef4444',
        badgeText: rawStatus === 'DC_LOCKED' ? 'DC' : 'SAT',
        statusClass: 'status-saturated', lineColor: '#ef4444'
      };
    }
    if (rawStatus === 'HIGH_CLIP' || rawStatus === 'IQ_IMBALANCE' || rawStatus === 'RFI_KURTOSIS' || rawStatus === 'OUTLIER_POWER') {
      const tag = rawStatus === 'RFI_KURTOSIS' ? 'RFI' : rawStatus === 'OUTLIER_POWER' ? 'OUT' : rawStatus === 'IQ_IMBALANCE' ? 'IQ' : 'CLIP';
      return {
        rawStatus, isMasked: false, accentColor: '#f59e0b', badgeText: tag,
        statusClass: 'status-high-clip', lineColor: '#f59e0b'
      };
    }
    if (rawStatus === 'DEAD') {
      return {
        rawStatus, isMasked: false, accentColor: '#5a7192', badgeText: 'DEAD',
        statusClass: 'status-dead', lineColor: '#5a7192'
      };
    }
    return {
      rawStatus, isMasked: false, accentColor: '#10b981', badgeText: 'OK',
      statusClass: 'status-nominal', lineColor: '#00e5ff'
    };
  }

  async function refreshSelectedAntennaSpectrum() {
    const reqAntId = selectedAntennaId;
    const seq = ++antSpecFetchSeq;
    try {
      const res = await fetch(`/api/antennas/${reqAntId}/spectrum`);
      if (res.ok) {
        const data = await res.json();
        if (data && data.spectrum_db && data.spectrum_db.length > 0) {
          cachedAntennaSpectra[reqAntId] = {
            spectrum_db: data.spectrum_db,
            frequencies_mhz: data.frequencies_mhz || null,
            populated_channels: data.populated_channels,
            raw_id: data.raw_id
          };
          if (seq === antSpecFetchSeq && reqAntId === selectedAntennaId && activeTab === 'tab-array') {
            scheduleRender('ant-master', drawMasterAntennaSpectrometer);
          }
        }
      }
    } catch (e) {
      // Fall back to 84-bin spectrum attached to AntennaMaskStatus
    }
  }

  function defaultFreqsForLength(n) {
    if (n === 672) {
      const f = new Array(672);
      for (let i = 0; i < 672; i++) {
        f[i] = i < 336 ? (300.0 + i * 0.3) : (400.8 + (i - 336) * 0.3);
      }
      return f;
    }
    const f = new Array(n);
    const step = 201.6 / Math.max(1, n);
    for (let i = 0; i < n; i++) {
      f[i] = 300.0 + (i + 0.5) * step;
    }
    return f;
  }

  function getAntennaSpectrumInfo(antId, preferFull = false) {
    if (preferFull && cachedAntennaSpectra[antId] && cachedAntennaSpectra[antId].spectrum_db && cachedAntennaSpectra[antId].spectrum_db.length > 0) {
      const cached = cachedAntennaSpectra[antId];
      return {
        spectrum: cached.spectrum_db,
        freqs: (cached.frequencies_mhz && cached.frequencies_mhz.length === cached.spectrum_db.length)
          ? cached.frequencies_mhz
          : defaultFreqsForLength(cached.spectrum_db.length),
        isFull: true
      };
    }
    const antennas = getSortedPhysicalAntennas();
    const item = antennas ? antennas[antId] : null;
    if (item && item.spectrum_db && item.spectrum_db.length > 0) {
      return {
        spectrum: item.spectrum_db,
        freqs: defaultFreqsForLength(item.spectrum_db.length),
        isFull: item.spectrum_db.length === 672
      };
    }
    const syn = [];
    for (let i = 0; i < 84; i++) {
      syn.push(4.8 + 1.5 * Math.sin((i / 84) * 3 * Math.PI) + Math.sin(i * 0.4 + antId) * 0.3);
    }
    return {
      spectrum: syn,
      freqs: defaultFreqsForLength(84),
      isFull: false
    };
  }

  function drawMasterAntennaSpectrometer() {
    const setup = resizeHiDPICanvas(antMasterCanvas);
    if (!setup) return;
    const { ctx, width, height } = setup;

    ctx.fillStyle = '#05080f';
    ctx.fillRect(0, 0, width, height);

    const antennas = getSortedPhysicalAntennas();
    const item = antennas ? antennas[selectedAntennaId] : null;
    const st = normalizeAntennaStatus(item);
    const isEnabled = !st.isMasked;
    const row = Math.floor(selectedAntennaId / 8);
    const col = selectedAntennaId % 8;
    const cachedMeta = cachedAntennaSpectra[selectedAntennaId];
    const rawId = (item && item.raw_id !== undefined && item.raw_id !== null)
      ? item.raw_id
      : (cachedMeta ? cachedMeta.raw_id : null);

    const { spectrum, freqs } = getAntennaSpectrumInfo(selectedAntennaId, true);
    const nPoints = spectrum.length;
    let minDb = Infinity, maxDb = -Infinity, sumDb = 0, validCount = 0, peakIdx = 0;
    let sb1ValidCount = 0;
    for (let i = 0; i < nPoints; i++) {
      const v = spectrum[i];
      if (v === null || v === undefined || !Number.isFinite(v)) continue;
      if (v > maxDb) { maxDb = v; peakIdx = i; }
      if (v < minDb) minDb = v;
      sumDb += v;
      validCount++;
      if (freqs[i] >= 400.7) sb1ValidCount++;
    }
    if (validCount === 0) {
      minDb = -30.0;
      maxDb = 10.0;
    }
    const peakFreq = validCount > 0 ? freqs[peakIdx] : 300.0;
    const meanDb = validCount > 0 ? (sumDb / validCount) : 0.0;

    if (antMasterTitle) {
      const chLabel = (validCount > 0 && validCount < nPoints) ? `${validCount}/${nPoints}-Ch` : `${nPoints}-Ch`;
      antMasterTitle.textContent = `Physical Antenna #${String(selectedAntennaId).padStart(2, '0')} Live Line Spectrometer (${chLabel})`;
    }
    if (antMasterTile) {
      antMasterTile.textContent = `Physical Tile: Row ${row}, Col ${col}${rawId !== null && rawId !== undefined ? ` · Raw #${rawId}` : ''}`;
    }
    if (antMasterBadge) {
      antMasterBadge.textContent = isEnabled ? `${st.rawStatus} (ACTIVE)` : 'MASKED (BLANKED)';
      antMasterBadge.className = `badge ${st.isMasked ? 'status-masked-badge' : st.statusClass === 'status-saturated' ? 'status-sat-badge' : st.statusClass === 'status-high-clip' ? 'status-clip-badge' : 'status-nominal-badge'}`;
    }
    if (antMasterPeak) antMasterPeak.textContent = validCount > 0 ? `${maxDb.toFixed(1)} dB @ ${peakFreq.toFixed(1)} MHz` : '-- dB';
    if (antMasterMean) antMasterMean.textContent = validCount > 0 ? `${meanDb.toFixed(1)} dB` : '-- dB';
    if (antMasterRms) antMasterRms.textContent = `${item && item.power_rms !== undefined ? item.power_rms.toFixed(2) : '--'} LSB²`;
    if (antMasterClip) antMasterClip.textContent = `${item && item.clip_fraction !== undefined ? (item.clip_fraction * 100).toFixed(2) : '--'}%`;
    if (antMasterKurt) antMasterKurt.textContent = `${item && item.kurtosis !== undefined ? item.kurtosis.toFixed(2) : '--'}`;
    if (btnToggleSelectedMask) {
      btnToggleSelectedMask.textContent = isEnabled
        ? `Mask Antenna #${String(selectedAntennaId).padStart(2, '0')}`
        : `Unmask Antenna #${String(selectedAntennaId).padStart(2, '0')}`;
    }

    const padL = 44, padR = 18, padT = 14, padB = 22;
    const plotW = Math.max(10, width - padL - padR);
    const plotH = Math.max(10, height - padT - padB);
    const fMin = 300.0, fMax = 501.3;
    const xForFreq = (f) => padL + ((f - fMin) / (fMax - fMin)) * plotW;

    const yMin = Math.min(-10, Math.floor(minDb / 5) * 5);
    const yMax = Math.max(15, Math.ceil(maxDb / 5) * 5 + 5);
    const yRange = Math.max(10, yMax - yMin);

    if (sb1ValidCount === 0) {
      const sbSplitX = xForFreq(400.8);
      ctx.fillStyle = 'rgba(90, 113, 146, 0.08)';
      ctx.fillRect(sbSplitX, padT, padL + plotW - sbSplitX, plotH);
      ctx.fillStyle = '#5a7192';
      ctx.font = '10px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Subband 1 (400.8–501.3 MHz): N/A in channel_power', sbSplitX + (padL + plotW - sbSplitX) * 0.5, padT + plotH * 0.5);
    }

    ctx.strokeStyle = '#141d2e';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#64748b';
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    const yStep = yRange > 30 ? 10 : 5;
    for (let db = Math.ceil(yMin / yStep) * yStep; db <= yMax; db += yStep) {
      const y = padT + (1.0 - (db - yMin) / yRange) * plotH;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      ctx.fillText(`${db}`, padL - 6, y);
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    [300, 350, 400.8, 450, 501.3].forEach(f => {
      const x = xForFreq(f);
      const isSplit = Math.abs(f - 400.8) < 0.1;
      ctx.strokeStyle = isSplit ? 'rgba(245, 158, 11, 0.45)' : '#141d2e';
      if (isSplit) ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, padT + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = isSplit ? '#fbbf24' : '#64748b';
      ctx.fillText(`${f}`, x, padT + plotH + 5);
    });

    if (!isEnabled) {
      ctx.fillStyle = 'rgba(99, 102, 241, 0.12)';
      ctx.fillRect(padL, padT, plotW, plotH);
      ctx.fillStyle = '#a5b4fc';
      ctx.font = 'bold 12px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('ANTENNA VOLTAGES BLANKED IN VRAM (ZEROED TAPER)', padL + plotW / 2, padT + plotH / 2);
      return;
    }

    const fillGrad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
    fillGrad.addColorStop(0, 'rgba(0, 229, 255, 0.26)');
    fillGrad.addColorStop(1, 'rgba(0, 229, 255, 0.01)');

    // Draw contiguous valid segments (break cleanly across unpopulated null gaps)
    let segStartX = null;
    let segLastX = null;
    for (let i = 0; i <= nPoints; i++) {
      const v = i < nPoints ? spectrum[i] : null;
      const valid = v !== null && v !== undefined && Number.isFinite(v);
      if (valid) {
        const x = xForFreq(freqs[i]);
        const clamped = Math.max(yMin, Math.min(yMax, v));
        const y = padT + (1.0 - (clamped - yMin) / yRange) * plotH;
        if (segStartX === null) {
          ctx.beginPath();
          ctx.moveTo(x, padT + plotH);
          ctx.lineTo(x, y);
          segStartX = x;
        } else {
          ctx.lineTo(x, y);
        }
        segLastX = x;
      } else if (segStartX !== null) {
        ctx.lineTo(segLastX, padT + plotH);
        ctx.closePath();
        ctx.fillStyle = fillGrad;
        ctx.fill();
        segStartX = null;
        segLastX = null;
      }
    }

    ctx.strokeStyle = '#00e5ff';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    let drawing = false;
    for (let i = 0; i < nPoints; i++) {
      const v = spectrum[i];
      if (v === null || v === undefined || !Number.isFinite(v)) {
        drawing = false;
        continue;
      }
      const x = xForFreq(freqs[i]);
      const clamped = Math.max(yMin, Math.min(yMax, v));
      const y = padT + (1.0 - (clamped - yMin) / yRange) * plotH;
      if (!drawing) {
        ctx.moveTo(x, y);
        drawing = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();

    if (validCount > 0) {
      const peakX = xForFreq(peakFreq);
      const peakY = padT + (1.0 - (maxDb - yMin) / yRange) * plotH;
      ctx.fillStyle = '#ef4444';
      ctx.beginPath();
      ctx.arc(peakX, peakY, 3.5, 0, 2 * Math.PI);
      ctx.fill();
    }

    if (masterAntennaHoverInfo) {
      ctx.strokeStyle = '#ffffff';
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(masterAntennaHoverInfo.cssX, padT);
      ctx.lineTo(masterAntennaHoverInfo.cssX, padT + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  function renderAntennaMaskGrid(canvas, antennas) {
    const setup = resizeHiDPICanvas(canvas);
    if (!setup || !antennas) return;
    const { ctx, width, height } = setup;

    ctx.fillStyle = '#050811';
    ctx.fillRect(0, 0, width, height);

    const cols = 8, rows = 8, gap = 6;
    const cellW = (width - gap * (cols + 1)) / cols;
    const cellH = (height - gap * (rows + 1)) / rows;

    antennas.forEach((ant, idx) => {
      const physId = getAntennaPhysicalId(ant, idx);
      const r = Math.floor(physId / cols);
      const c = physId % cols;
      const x = Math.round(gap + c * (cellW + gap));
      const y = Math.round(gap + r * (cellH + gap));
      const w = Math.round(cellW);
      const h = Math.round(cellH);

      const st = normalizeAntennaStatus(ant);
      const isSelected = physId === selectedAntennaId;
      const isHovered = physId === hoveredAntennaTile;
      const isMasked = st.isMasked;
      const powerRms = ant.power_rms !== undefined ? ant.power_rms : 0.0;
      const clipPct = ((ant.clip_fraction || 0) * 100).toFixed(2);

      ctx.fillStyle = isMasked ? '#110d1b' : '#0e1628';
      ctx.fillRect(x, y, w, h);

      ctx.fillStyle = st.accentColor;
      ctx.fillRect(x, y, 3, h);

      ctx.strokeStyle = isSelected
        ? '#00e5ff'
        : isHovered
          ? 'rgba(0, 229, 255, 0.6)'
          : isMasked
            ? 'rgba(99, 102, 241, 0.35)'
            : 'rgba(255, 255, 255, 0.1)';
      ctx.lineWidth = isSelected ? 2 : 1;
      ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);

      ctx.fillStyle = isMasked ? '#a5b4fc' : '#ffffff';
      ctx.font = '700 11px ui-monospace, SFMono-Regular, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(`#${String(physId).padStart(2, '0')}`, x + 7, y + 5);

      ctx.fillStyle = st.accentColor;
      ctx.font = '700 9px ui-monospace, SFMono-Regular, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(st.badgeText, x + w - 5, y + 6);

      const specTop = y + 20;
      const specH = Math.max(14, h - 38);
      const specLeft = x + 6;
      const specW = w - 12;

      ctx.fillStyle = '#060913';
      ctx.fillRect(specLeft, specTop, specW, specH);

      // Subtle 400.8 MHz subband midpoint divider
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.25)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(specLeft + specW * 0.5, specTop);
      ctx.lineTo(specLeft + specW * 0.5, specTop + specH);
      ctx.stroke();

      if (!isMasked) {
        const spec = (ant.spectrum_db && ant.spectrum_db.length > 0) ? ant.spectrum_db : null;
        if (spec && spec.length > 1) {
          let sMin = Infinity, sMax = -Infinity;
          for (let k = 0; k < spec.length; k++) {
            const v = spec[k];
            if (v === null || v === undefined || !Number.isFinite(v)) continue;
            if (v < sMin) sMin = v;
            if (v > sMax) sMax = v;
          }
          if (sMin !== Infinity) {
            sMin = Math.min(sMin, 0);
            sMax = Math.max(sMax, 12);
            const sSpan = Math.max(6, sMax - sMin);
            ctx.strokeStyle = st.lineColor;
            ctx.lineWidth = 1.25;
            ctx.beginPath();
            let drawing = false;
            for (let k = 0; k < spec.length; k++) {
              const v = spec[k];
              if (v === null || v === undefined || !Number.isFinite(v)) {
                drawing = false;
                continue;
              }
              const sx = specLeft + (k / (spec.length - 1)) * specW;
              const sy = specTop + specH - 2 - ((v - sMin) / sSpan) * (specH - 4);
              if (!drawing) {
                ctx.moveTo(sx, sy);
                drawing = true;
              } else {
                ctx.lineTo(sx, sy);
              }
            }
            ctx.stroke();
          }
        }
      } else {
        ctx.strokeStyle = '#475569';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(specLeft, specTop + specH - 3);
        ctx.lineTo(specLeft + specW, specTop + specH - 3);
        ctx.stroke();
      }

      ctx.fillStyle = '#8fa5c2';
      ctx.font = '9.5px ui-monospace, SFMono-Regular, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(`Pwr ${powerRms.toFixed(1)}`, x + 7, y + h - 4);

      ctx.textAlign = 'right';
      ctx.fillText(`${clipPct}%`, x + w - 5, y + h - 4);
    });
  }

  function drawMiniSpectrometer(canvas, spec, st) {
    const setup = resizeHiDPICanvas(canvas);
    if (!setup) return;
    const { ctx, width, height } = setup;

    ctx.fillStyle = '#060913';
    ctx.fillRect(0, 0, width, height);

    if (st.isMasked) {
      ctx.strokeStyle = '#475569';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(0, height - 3);
      ctx.lineTo(width, height - 3);
      ctx.stroke();
      return;
    }

    if (!spec || spec.length === 0) return;
    const n = spec.length;
    let minV = Infinity, maxV = -Infinity;
    for (let i = 0; i < n; i++) {
      const v = spec[i];
      if (v === null || v === undefined || !Number.isFinite(v)) continue;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    if (minV === Infinity) return;
    minV = Math.min(minV, 0);
    maxV = Math.max(maxV, 12);
    const range = Math.max(6, maxV - minV);

    ctx.strokeStyle = st.lineColor;
    ctx.lineWidth = 1.35;
    ctx.beginPath();
    let drawing = false;
    for (let i = 0; i < n; i++) {
      const v = spec[i];
      if (v === null || v === undefined || !Number.isFinite(v)) {
        drawing = false;
        continue;
      }
      const x = (i / Math.max(1, n - 1)) * width;
      const y = height - ((v - minV) / range) * (height - 6) - 3;
      if (!drawing) {
        ctx.moveTo(x, y);
        drawing = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
  }

  async function toggleAntennaMask(id, nextState) {
    try {
      const res = await fetch('/api/antennas/mask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ antenna_id: id, enabled: nextState })
      });
      const reply = await res.json();
      if (res.ok) {
        showToast(`Antenna #${id} ${nextState ? 'unmasked (enabled)' : 'masked (blanked)'}`);
        const antennas = getSortedPhysicalAntennas();
        if (antennas && antennas[id]) {
          antennas[id].enabled = nextState;
          antennas[id].status = nextState ? 'HEALTHY' : 'MANUAL_MASK';
        }
        renderArrayGrid();
        drawMasterAntennaSpectrometer();
      } else {
        showToast(reply.detail || 'Failed to toggle antenna', true);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function ensureArrayCardPool() {
    if (!arrayGrid8x8 || antennaCardPool.length === 64) return;
    const frag = document.createDocumentFragment();
    for (let id = 0; id < 64; id++) {
      const card = document.createElement('div');
      card.className = 'antenna-card status-nominal';
      card.dataset.antennaId = String(id);
      card.innerHTML = `
        <div class="antenna-card-header">
          <span class="ant-id">#${String(id).padStart(2, '0')}</span>
          <span class="ant-power-peak">--</span>
          <span class="ant-status-tag" title="Click to toggle mask">OK</span>
        </div>
        <div class="ant-mini-spec-wrap">
          <canvas class="ant-mini-canvas" id="ant-mini-canvas-${id}"></canvas>
          <div class="ant-mini-watermark hidden">MASKED</div>
        </div>
        <div class="ant-metrics">
          <div class="ant-metric-row"><span>Pwr:</span><span class="ant-metric-val ant-val-pwr">0.00</span></div>
          <div class="ant-metric-row"><span>Clip:</span><span class="ant-metric-val ant-val-clip">0.00%</span></div>
        </div>
      `;
      antennaCardPool.push({
        card,
        peakEl: card.querySelector('.ant-power-peak'),
        statusEl: card.querySelector('.ant-status-tag'),
        miniCanvas: card.querySelector(`#ant-mini-canvas-${id}`),
        watermarkEl: card.querySelector('.ant-mini-watermark'),
        pwrEl: card.querySelector('.ant-val-pwr'),
        clipEl: card.querySelector('.ant-val-clip')
      });
      frag.appendChild(card);
    }
    arrayGrid8x8.replaceChildren(frag);
  }

  function renderArrayGrid() {
    let antennas = getSortedPhysicalAntennas();

    if (!antennas) {
      antennas = Array.from({ length: 64 }, (_, i) => ({
        antenna_id: i,
        physical_id: i,
        raw_id: 63 - i,
        enabled: true,
        power_rms: 3.1,
        clip_fraction: 0.001,
        kurtosis: 3.0,
        status: 'HEALTHY',
        spectrum_db: getAntennaSpectrumInfo(i).spectrum
      }));
    }

    if (antViewMode === 'canvas') {
      if (antennaMaskCanvas) {
        renderAntennaMaskGrid(antennaMaskCanvas, antennas);
      }
      return;
    }

    if (!arrayGrid8x8) return;
    ensureArrayCardPool();

    for (let id = 0; id < 64; id++) {
      const item = antennas[id];
      const st = normalizeAntennaStatus(item);
      const isEnabled = !st.isMasked;
      const powerRms = item && item.power_rms !== undefined ? item.power_rms.toFixed(2) : '0.00';
      const clipPct = item && item.clip_fraction !== undefined ? (item.clip_fraction * 100).toFixed(2) : '0.00';

      const { spectrum } = getAntennaSpectrumInfo(id);
      let maxVal = -Infinity;
      if (isEnabled && spectrum) {
        for (let k = 0; k < spectrum.length; k++) {
          const v = spectrum[k];
          if (v !== null && v !== undefined && Number.isFinite(v) && v > maxVal) maxVal = v;
        }
      }
      const peakDb = (isEnabled && maxVal > -Infinity) ? `${maxVal.toFixed(1)} dB` : '--';

      const refs = antennaCardPool[id];
      if (!refs) continue;
      refs.card.className = `antenna-card ${st.statusClass}${id === selectedAntennaId ? ' selected' : ''}`;
      refs.card.dataset.enabled = isEnabled ? '1' : '0';
      refs.peakEl.textContent = peakDb;
      refs.statusEl.textContent = st.badgeText;
      refs.watermarkEl.classList.toggle('hidden', isEnabled);
      refs.pwrEl.textContent = powerRms;
      refs.clipEl.textContent = `${clipPct}%`;
      if (refs.miniCanvas) {
        drawMiniSpectrometer(refs.miniCanvas, spectrum, st);
      }
    }
  }

  // ==========================================================================
  // Controls & Event Listeners
  // ==========================================================================
  function initControls() {
    initTabRouter();
    startUtcClock();

    // Delegated click handlers for reused table rows and array cards
    if (beamTableBody) {
      beamTableBody.addEventListener('click', (e) => {
        const steerBtn = e.target.closest('.btn-steer-action');
        if (steerBtn) {
          e.stopPropagation();
          const bId = parseInt(steerBtn.getAttribute('data-beam'), 10);
          if (!isNaN(bId)) {
            selectBeam(bId);
            if (steerDrawer) steerDrawer.classList.remove('hidden');
          }
          return;
        }
        const tr = e.target.closest('tr[data-beam-id]');
        if (tr) {
          const bId = parseInt(tr.dataset.beamId, 10);
          if (!isNaN(bId)) selectBeam(bId);
        }
      });
    }

    if (rfiTopTbody) {
      rfiTopTbody.addEventListener('click', (e) => {
        const btn = e.target.closest('.btn-reset-ch-ema');
        if (btn) {
          e.stopPropagation();
          const freq = parseFloat(btn.getAttribute('data-freq'));
          if (!isNaN(freq)) resetRfiEma([freq]);
        }
      });
    }

    if (sefdBeamTbody) {
      sefdBeamTbody.addEventListener('click', (e) => {
        const btn = e.target.closest('.btn-toggle-beam-cal');
        if (btn) {
          e.stopPropagation();
          const bId = parseInt(btn.getAttribute('data-beam'), 10);
          const isCal = btn.getAttribute('data-cal') === 'true';
          if (!isNaN(bId)) toggleBeamCalibration(bId, !isCal);
        }
      });
    }

    if (arrayGrid8x8) {
      arrayGrid8x8.addEventListener('click', (e) => {
        const card = e.target.closest('.antenna-card[data-antenna-id]');
        if (!card) return;
        const id = parseInt(card.dataset.antennaId, 10);
        if (isNaN(id)) return;
        if (e.target.closest('.ant-status-tag')) {
          e.stopPropagation();
          const curEnabled = card.dataset.enabled === '1';
          toggleAntennaMask(id, !curEnabled);
          return;
        }
        selectedAntennaId = id;
        antennaCardPool.forEach((refs, idx) => {
          refs.card.classList.toggle('selected', idx === selectedAntennaId);
        });
        refreshSelectedAntennaSpectrum();
        scheduleRender('ant-master', drawMasterAntennaSpectrometer);
      });
    }

    if (tabBtnLm && tabBtnCelestial) {
      tabBtnLm.addEventListener('click', () => {
        tabBtnLm.classList.add('active');
        tabBtnCelestial.classList.remove('active');
        formSteerLm.classList.add('active');
        formSteerCelestial.classList.remove('active');
      });
      tabBtnCelestial.addEventListener('click', () => {
        tabBtnCelestial.classList.add('active');
        tabBtnLm.classList.remove('active');
        formSteerCelestial.classList.add('active');
        formSteerLm.classList.remove('active');
      });
    }

    if (formSteerLm) {
      formSteerLm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const beamId = parseInt(lmBeamSelect.value, 10);
        const l0 = parseFloat(document.getElementById('lm-l0').value);
        const m0 = parseFloat(document.getElementById('lm-m0').value);
        if (isNaN(l0) || isNaN(m0) || l0 * l0 + m0 * m0 > 1.0) {
          showToast('Invalid direction cosines (l0² + m0² must be <= 1.0)', true);
          return;
        }
        const payload = { beam_id: beamId, l0, m0 };
        ['l1', 'm1', 'dl', 'dm'].forEach(k => {
          const v = parseFloat(document.getElementById(`lm-${k}`).value);
          if (!isNaN(v)) payload[k] = v;
        });
        try {
          const res = await fetch(`/api/beams/${beamId}/target`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });
          const reply = await res.json();
          showToast(res.ok ? (reply.message || `Beam ${beamId} steered`) : (reply.detail || 'Steer failed'), !res.ok);
        } catch (err) {
          showToast(err.message, true);
        }
      });
    }

    if (celPresetSelect) {
      celPresetSelect.addEventListener('change', () => {
        const val = celPresetSelect.value;
        if (val && CELESTIAL_PRESETS[val]) {
          document.getElementById('cel-ra').value = CELESTIAL_PRESETS[val].ra;
          document.getElementById('cel-dec').value = CELESTIAL_PRESETS[val].dec;
        }
      });
    }

    if (formSteerCelestial) {
      formSteerCelestial.addEventListener('submit', async (e) => {
        e.preventDefault();
        const beamId = parseInt(celBeamSelect.value, 10);
        const ra = parseFloat(document.getElementById('cel-ra').value);
        const dec = parseFloat(document.getElementById('cel-dec').value);
        try {
          const res = await fetch(`/api/beams/${beamId}/celestial`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ beam_id: beamId, ra_deg: ra, dec_deg: dec })
          });
          const reply = await res.json();
          showToast(res.ok ? (reply.message || `Beam ${beamId} pointed`) : (reply.detail || 'Pointing failed'), !res.ok);
        } catch (err) {
          showToast(err.message, true);
        }
      });
    }

    if (applyBeamsBtn) {
      applyBeamsBtn.addEventListener('click', async () => {
        const val = parseInt(numBeamsSelect.value, 10);
        try {
          const res = await fetch('/api/beams/enable', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ num_active_beams: val })
          });
          const reply = await res.json();
          showToast(res.ok ? `Active beams set to ${val}` : (reply.detail || 'Failed'), !res.ok);
        } catch (err) {
          showToast(err.message, true);
        }
      });
    }

    if (interpToggle) {
      interpToggle.addEventListener('change', async () => {
        try {
          const res = await fetch('/api/interpolation', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: interpToggle.checked })
          });
          showToast(res.ok ? `Interpolation ${interpToggle.checked ? 'enabled' : 'disabled'}` : 'Failed', !res.ok);
        } catch (err) {
          showToast(err.message, true);
        }
      });
    }

    if (specViewSelect) {
      specViewSelect.addEventListener('change', () => {
        specViewMode = specViewSelect.value;
        requestAnimationFrame(drawSpectrometer);
        if (waterfallScaleMode === 'sync') scheduleRender('waterfall', drawMultiWaterfalls);
      });
    }

    if (specYScaleSelect) {
      specYScaleSelect.addEventListener('change', () => {
        specYScaleMode = specYScaleSelect.value || 'auto';
        scheduleRender('tracker-spec-hover', drawSpectrometer);
        if (waterfallScaleMode === 'sync') scheduleRender('waterfall', drawMultiWaterfalls);
      });
    }

    if (specResetZoomBtn) {
      specResetZoomBtn.addEventListener('click', () => {
        specViewMode = 'all';
        specYScaleMode = 'auto';
        if (specViewSelect) specViewSelect.value = 'all';
        if (specYScaleSelect) specYScaleSelect.value = 'auto';
        requestAnimationFrame(drawSpectrometer);
        if (waterfallScaleMode === 'sync') scheduleRender('waterfall', drawMultiWaterfalls);
      });
    }

    if (specCanvas) {
      specCanvas.addEventListener('mousemove', (e) => {
        const rect = specCanvas.getBoundingClientRect();
        specHover.active = true;
        specHover.cssX = e.clientX - rect.left;
        specHover.cssY = e.clientY - rect.top;
        scheduleRender('tracker-spec-hover', drawSpectrometer);
      });
      specCanvas.addEventListener('mouseleave', () => {
        specHover.active = false;
        if (specCursorReadout) {
          specCursorReadout.textContent = 'Hover cursor on spectrum to inspect frequency & beam power (dB)';
        }
        scheduleRender('tracker-spec-hover', drawSpectrometer);
      });
    }

    if (waterfallPaletteSelect) {
      waterfallPaletteSelect.addEventListener('change', () => {
        waterfallPalette = waterfallPaletteSelect.value || 'cividis';
        if (waterfallColorbar) {
          waterfallColorbar.className = `colorbar-gradient ${waterfallPalette}-bar`;
        }
        scheduleRender('waterfall', drawMultiWaterfalls);
      });
    }

    if (waterfallScaleSelect) {
      waterfallScaleSelect.addEventListener('change', () => {
        waterfallScaleMode = waterfallScaleSelect.value || 'sync';
        scheduleRender('waterfall', drawMultiWaterfalls);
      });
    }

    if (waterfallSizeSelect) {
      waterfallSizeSelect.addEventListener('change', () => {
        const px = parseInt(waterfallSizeSelect.value, 10) || 210;
        waterfallStripHeight = px;
        if (multiWaterfallStack) {
          multiWaterfallStack.style.setProperty('--wf-strip-height', `${px}px`);
        }
        scheduleRender('waterfall', drawMultiWaterfalls);
      });
    }

    if (waterfallBeamSelect) {
      waterfallBeamSelect.addEventListener('change', () => {
        waterfallFilterMode = waterfallBeamSelect.value;
        requestAnimationFrame(drawMultiWaterfalls);
      });
    }

    if (waterfallClearBtn) {
      waterfallClearBtn.addEventListener('click', () => {
        waterfallHistoriesByBeam = {};
        requestAnimationFrame(drawMultiWaterfalls);
      });
    }

    document.querySelectorAll('.btn-expand-panel').forEach(btn => {
      btn.addEventListener('click', () => {
        const targetId = btn.getAttribute('data-expand-target');
        const targetEl = targetId ? document.getElementById(targetId) : null;
        if (!targetEl) return;
        const wasExpanded = targetEl.classList.contains('panel-expanded');
        collapseAllPanels();
        if (!wasExpanded) {
          targetEl.classList.add('panel-expanded');
          btn.classList.add('active');
          btn.textContent = '✕ Collapse';
        }
        scheduleRender('resize-expand', renderActiveTabCanvases);
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && document.querySelector('.panel-expanded')) {
        collapseAllPanels();
        scheduleRender('resize-expand', renderActiveTabCanvases);
      }
    });

    if (skyCanvas) {
      skyCanvas.addEventListener('mousemove', (e) => {
        const rect = skyCanvas.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        const cx = rect.width / 2;
        const cy = rect.height / 2;
        const r = Math.max(20, Math.min(rect.width, rect.height) / 2 - 18);
        const l = (x - cx) / r;
        const m = (cy - y) / r;
        if (cursorCoords) {
          cursorCoords.textContent = `l:${l.toFixed(2)} m:${m.toFixed(2)}`;
        }
      });
    }

    if (btnToggleSteerDrawer && steerDrawer) {
      btnToggleSteerDrawer.addEventListener('click', () => steerDrawer.classList.toggle('hidden'));
    }
    if (btnCloseSteerDrawer && steerDrawer) {
      btnCloseSteerDrawer.addEventListener('click', () => steerDrawer.classList.add('hidden'));
    }

    if (btnModeOverlay && btnModeSmallMult) {
      btnModeOverlay.addEventListener('click', () => {
        trackerSpecMode = 'overlay';
        btnModeOverlay.classList.add('active');
        btnModeSmallMult.classList.remove('active');
        requestAnimationFrame(drawSpectrometer);
      });
      btnModeSmallMult.addEventListener('click', () => {
        trackerSpecMode = 'small-mult';
        btnModeSmallMult.classList.add('active');
        btnModeOverlay.classList.remove('active');
        requestAnimationFrame(drawSpectrometer);
      });
    }

    // Tab 2 Controls (Real-Time RFI Mitigation)
    document.querySelectorAll('#rfi-metric-buttons .btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#rfi-metric-buttons .btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        rfiMetricMode = btn.getAttribute('data-metric');
        requestAnimationFrame(drawRfiSpectrum);
      });
    });

    if (rfiSpectrumCanvas) {
      rfiSpectrumCanvas.addEventListener('mousemove', (e) => {
        const rect = rfiSpectrumCanvas.getBoundingClientRect();
        rfiHover.active = true;
        rfiHover.cssX = e.clientX - rect.left;
        scheduleRender('rfi-spec', drawRfiSpectrum);
      });
      rfiSpectrumCanvas.addEventListener('mouseleave', () => {
        rfiHover.active = false;
        if (rfiHoverReadout) {
          rfiHoverReadout.textContent = 'Hover spectrum to inspect channel power, SK, MAD z-score & flag bits';
        }
        scheduleRender('rfi-spec', drawRfiSpectrum);
      });
    }

    if (formRfiConfig) {
      formRfiConfig.addEventListener('input', () => { rfiFormDirty = true; });
      formRfiConfig.addEventListener('change', () => { rfiFormDirty = true; });
    }
    if (btnRfiApplyConfig) btnRfiApplyConfig.addEventListener('click', applyRfiConfig);
    if (btnRfiResetEma) btnRfiResetEma.addEventListener('click', () => resetRfiEma(null));
    if (btnRfiPrewhiten) btnRfiPrewhiten.addEventListener('click', pushPrewhiteningGains);

    // Tab 3 Controls (SEFD, Sensitivity & Calibration)
    if (calGlobalToggle) {
      calGlobalToggle.addEventListener('change', () => {
        toggleBeamCalibration(null, calGlobalToggle.checked);
      });
    }

    if (formReloadGains) {
      formReloadGains.addEventListener('submit', async (e) => {
        e.preventDefault();
        const path = (calGainsInput ? calGainsInput.value : '').trim();
        if (!path) {
          showToast('Please enter a calibration gains file path', true);
          return;
        }
        try {
          const res = await fetch('/api/calibration/reload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              gains_file: path,
              zero_flagged: !!(calZeroFlagged && calZeroFlagged.checked),
              sync_rfi_notches: !!(calSyncNotches && calSyncNotches.checked)
            })
          });
          const reply = await res.json();
          if (res.ok) {
            showToast(`Reloaded gains${reply.converted ? ' (converted .npz → .npy)' : ''}`);
          } else {
            showToast(reply.detail || 'Failed to hot-reload gains', true);
          }
        } catch (err) {
          showToast(err.message, true);
        }
      });
    }

    if (formTaperConfig) {
      formTaperConfig.addEventListener('input', () => { calTaperDirty = true; });
      formTaperConfig.addEventListener('change', () => { calTaperDirty = true; });
      formTaperConfig.addEventListener('submit', async (e) => {
        e.preventDefault();
        const payload = {
          taper_type: taperTypeSelect ? taperTypeSelect.value : 'cosine_pedestal',
          taper_pedestal: parseFloat(taperPedestalInput ? taperPedestalInput.value : '0.25'),
          normalize_weights: !!(taperNormalizeWeights && taperNormalizeWeights.checked),
          enable_weight_bislc: !!(taperWeightBislc && taperWeightBislc.checked),
          bislc_diagonal_loading: parseFloat(taperBislcLoading ? taperBislcLoading.value : '0.0001')
        };
        try {
          const res = await fetch('/api/taper', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });
          const reply = await res.json();
          if (res.ok) {
            calTaperDirty = false;
            showToast(reply.message || 'Spatial taper updated');
          } else {
            showToast(reply.detail || 'Failed to update taper', true);
          }
        } catch (err) {
          showToast(err.message, true);
        }
      });
    }

    // Tab 4 Controls
    async function toggleAutoDetect() {
      const currentState = (latestAntennaMask && latestAntennaMask.auto_detect_enabled !== undefined)
        ? latestAntennaMask.auto_detect_enabled
        : true;
      const targetState = !currentState;
      try {
        const res = await fetch('/api/antennas/auto_detect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: targetState })
        });
        if (res.ok) {
          if (latestAntennaMask) latestAntennaMask.auto_detect_enabled = targetState;
          handleAntennaMaskUpdate(latestAntennaMask);
          showToast(`Auto-detect ${targetState ? 'enabled' : 'disabled'}`);
        }
      } catch (err) {
        showToast(err.message, true);
      }
    }

    if (btnToggleAutodetect) btnToggleAutodetect.addEventListener('click', toggleAutoDetect);
    if (pillAutodetect) pillAutodetect.addEventListener('click', toggleAutoDetect);

    if (btnUnmaskAll) {
      btnUnmaskAll.addEventListener('click', async () => {
        const res = await fetch('/api/antennas/unmask_all', { method: 'POST' });
        if (res.ok && latestAntennaMask && latestAntennaMask.antennas) {
          latestAntennaMask.antennas.forEach(a => { a.enabled = true; });
          renderArrayGrid();
          drawMasterAntennaSpectrometer();
          showToast('All 64 antennas unmasked');
        }
      });
    }

    if (btnMaskAll) {
      btnMaskAll.addEventListener('click', async () => {
        const antennas = getSortedPhysicalAntennas();
        if (!antennas) return;
        await Promise.all(antennas.map((a, idx) =>
          fetch('/api/antennas/mask', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ antenna_id: getAntennaPhysicalId(a, idx), enabled: false })
          })
        ));
        antennas.forEach(a => { a.enabled = false; a.status = 'MANUAL_MASK'; });
        renderArrayGrid();
        drawMasterAntennaSpectrometer();
        showToast('All 64 antennas masked');
      });
    }

    if (btnInvertMask) {
      btnInvertMask.addEventListener('click', async () => {
        const antennas = getSortedPhysicalAntennas();
        if (!antennas) return;
        await Promise.all(antennas.map((a, idx) =>
          fetch('/api/antennas/mask', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ antenna_id: getAntennaPhysicalId(a, idx), enabled: !a.enabled })
          })
        ));
        antennas.forEach(a => {
          a.enabled = !a.enabled;
          a.status = a.enabled ? 'HEALTHY' : 'MANUAL_MASK';
        });
        renderArrayGrid();
        drawMasterAntennaSpectrometer();
        showToast('Antenna mask inverted');
      });
    }

    if (btnToggleSelectedMask) {
      btnToggleSelectedMask.addEventListener('click', () => {
        const antennas = getSortedPhysicalAntennas();
        const item = antennas ? antennas[selectedAntennaId] : null;
        toggleAntennaMask(selectedAntennaId, !(item ? item.enabled : true));
      });
    }

    if (antMasterCanvas && antMasterHover) {
      antMasterCanvas.addEventListener('mousemove', (e) => {
        const rect = antMasterCanvas.getBoundingClientRect();
        const cssX = e.clientX - rect.left;
        const padL = 44, padR = 18;
        const plotW = rect.width - padL - padR;
        const normX = (cssX - padL) / plotW;
        if (normX >= 0 && normX <= 1) {
          const fMhz = 300.0 + normX * 201.3;
          const { spectrum: spec, freqs } = getAntennaSpectrumInfo(selectedAntennaId, true);
          let bestIdx = 0;
          let bestDist = Infinity;
          for (let i = 0; i < freqs.length; i++) {
            const d = Math.abs(freqs[i] - fMhz);
            if (d < bestDist) { bestDist = d; bestIdx = i; }
          }
          const val = spec[bestIdx];
          const valText = (val === null || val === undefined || !Number.isFinite(val))
            ? 'N/A (SB1 unpopulated)'
            : `${val.toFixed(1)} dB`;
          masterAntennaHoverInfo = { cssX };
          antMasterHover.textContent = `${fMhz.toFixed(2)} MHz | ${valText}`;
          antMasterHover.classList.remove('hidden');
          scheduleRender('ant-master', drawMasterAntennaSpectrometer);
        } else {
          masterAntennaHoverInfo = null;
          antMasterHover.classList.add('hidden');
          scheduleRender('ant-master', drawMasterAntennaSpectrometer);
        }
      });
      antMasterCanvas.addEventListener('mouseleave', () => {
        masterAntennaHoverInfo = null;
        antMasterHover.classList.add('hidden');
        scheduleRender('ant-master', drawMasterAntennaSpectrometer);
      });
    }

    if (btnAntViewCanvas && btnAntViewCards && antennaMaskCanvasWrap && arrayGrid8x8) {
      btnAntViewCanvas.addEventListener('click', () => {
        antViewMode = 'canvas';
        btnAntViewCanvas.classList.add('active');
        btnAntViewCards.classList.remove('active');
        antennaMaskCanvasWrap.classList.remove('hidden');
        arrayGrid8x8.classList.add('hidden');
        scheduleRender('array-grid', renderArrayGrid);
      });
      btnAntViewCards.addEventListener('click', () => {
        antViewMode = 'cards';
        btnAntViewCards.classList.add('active');
        btnAntViewCanvas.classList.remove('active');
        antennaMaskCanvasWrap.classList.add('hidden');
        arrayGrid8x8.classList.remove('hidden');
        scheduleRender('array-grid', renderArrayGrid);
      });
    }

    if (antennaMaskCanvas) {
      function getAntennaTileFromEvent(e) {
        const rect = antennaMaskCanvas.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        const cols = 8, rows = 8, gap = 6;
        const cellW = (rect.width - gap * (cols + 1)) / cols;
        const cellH = (rect.height - gap * (rows + 1)) / rows;
        const col = Math.floor((x - gap) / (cellW + gap));
        const row = Math.floor((y - gap) / (cellH + gap));
        if (col >= 0 && col < cols && row >= 0 && row < rows) {
          return row * cols + col;
        }
        return -1;
      }

      antennaMaskCanvas.addEventListener('mousemove', (e) => {
        const idx = getAntennaTileFromEvent(e);
        if (idx === hoveredAntennaTile) return;
        hoveredAntennaTile = idx;
        const antennas = getSortedPhysicalAntennas();
        if (idx >= 0 && antennas && antennaMaskHoverEl) {
          const ant = antennas[idx];
          if (ant) {
            const st = normalizeAntennaStatus(ant);
            const rawTag = (ant.raw_id !== undefined && ant.raw_id !== null) ? ` (Raw #${ant.raw_id})` : '';
            antennaMaskHoverEl.textContent = `Physical #${String(idx).padStart(2, '0')} [R${Math.floor(idx / 8)}C${idx % 8}]${rawTag} | ${st.badgeText} | Pwr: ${(ant.power_rms || 0).toFixed(2)} LSB² | Clip: ${((ant.clip_fraction || 0) * 100).toFixed(2)}% (Double-click to toggle)`;
            antennaMaskHoverEl.classList.remove('hidden');
          }
        } else if (antennaMaskHoverEl) {
          antennaMaskHoverEl.classList.add('hidden');
        }
        scheduleRender('array-grid', renderArrayGrid);
      });

      antennaMaskCanvas.addEventListener('mouseleave', () => {
        if (hoveredAntennaTile === -1) return;
        hoveredAntennaTile = -1;
        if (antennaMaskHoverEl) antennaMaskHoverEl.classList.add('hidden');
        scheduleRender('array-grid', renderArrayGrid);
      });

      antennaMaskCanvas.addEventListener('click', (e) => {
        const idx = getAntennaTileFromEvent(e);
        if (idx >= 0) {
          selectedAntennaId = idx;
          refreshSelectedAntennaSpectrum();
          scheduleRender('ant-master', drawMasterAntennaSpectrometer);
          scheduleRender('array-grid', renderArrayGrid);
        }
      });

      antennaMaskCanvas.addEventListener('dblclick', (e) => {
        const idx = getAntennaTileFromEvent(e);
        const antennas = getSortedPhysicalAntennas();
        if (idx >= 0 && antennas && antennas[idx]) {
          const ant = antennas[idx];
          toggleAntennaMask(getAntennaPhysicalId(ant, idx), !ant.enabled);
        }
      });
    }
  }

  window.addEventListener('DOMContentLoaded', () => {
    initControls();
    initWebSocket();
    refreshSelectedAntennaSpectrum();
  });
})();
