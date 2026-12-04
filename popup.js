// Hush Popup Controller — Arctic Bloom Light/Dark + Real-Time Acoustic Curve

'use strict';

const STORAGE_KEY = 'hush_eq_prefs_v3';
const PREV_STORAGE_KEY = 'hush_eq_prefs_v2';
const LEGACY_STORAGE_KEY = 'hush_eq_prefs_v1';

const ui = {
  root: document.documentElement,
  panel: document.getElementById('panel'),
  statusText: document.getElementById('statusText'),
  themeBtn: document.getElementById('themeBtn'),
  powerBtn: document.getElementById('powerBtn'),
  powerLabel: document.getElementById('powerLabel'),
  canvas: document.getElementById('eqCanvas'),
  presetBtns: Array.from(document.querySelectorAll('.preset-tile')),
  stereoBtns: Array.from(document.querySelectorAll('[data-stereo]')),
  lineBtns: Array.from(document.querySelectorAll('[data-line]')),
  lineWarmthLabel: document.getElementById('lineWarmthLabel'),
  standaloneCard: document.getElementById('standaloneCard'),
  standaloneBtns: Array.from(document.querySelectorAll('[data-standalone-lofi]')),
  presetBlurb: document.getElementById('presetBlurb'),
  notice: document.getElementById('notice'),
  resetBtn: document.getElementById('resetBtn'),
  sliders: {
    softness: document.getElementById('sliderSoftness'),
    bass: document.getElementById('sliderBass'),
    voice: document.getElementById('sliderVoice'),
    stereo: document.getElementById('sliderStereo'),
  },
  values: {
    softness: document.getElementById('valSoftness'),
    bass: document.getElementById('valBass'),
    voice: document.getElementById('valVoice'),
  },
  fills: {
    softness: document.getElementById('fillSoftness'),
    bass: document.getElementById('fillBass'),
    voice: document.getElementById('fillVoice'),
    stereo: document.getElementById('fillStereo'),
  },
  zeros: {
    bass: document.getElementById('zeroBass'),
    voice: document.getElementById('zeroVoice'),
  },
};

const systemPrefersDark =
  window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;

const state = {
  tabId: null,
  tabRestricted: false, // Never store or persist visited URLs
  active: false,
  standaloneLofi: false,
  busy: false,
  theme: systemPrefersDark ? 'dark' : 'light',
  presetId: HushPresets.DEFAULT_PRESET_ID,
  params: { ...HushPresets.PRESETS[HushPresets.DEFAULT_PRESET_ID].params },
  savedByPreset: Object.create(null),
};

const prefersReducedMotion =
  window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const CURVE_POINTS = 104;
const FREQ_MIN = 30;
const FREQ_MAX = 18000;
const DB_MIN = -22;
const DB_MAX = 8.5;
const FREQ_SAMPLES = Array.from({ length: CURVE_POINTS }, (_, i) => {
  const t = i / (CURVE_POINTS - 1);
  return FREQ_MIN * Math.pow(FREQ_MAX / FREQ_MIN, t);
});

let renderedCurve = new Array(CURVE_POINTS).fill(0);
let targetCurve = new Array(CURVE_POINTS).fill(0);
let rafId = null;
let pendingUpdateRaf = null;
let updateInFlight = false;
let needsAnotherUpdate = false;

function isRestrictedUrl(url) {
  if (!url || typeof url !== 'string') return false;
  return /^(chrome|edge|brave|opera|vivaldi|about|view-source|chrome-extension|devtools|javascript):/i.test(
    url.trim()
  );
}

function showNotice(text) {
  if (!text) {
    ui.notice.hidden = true;
    ui.notice.textContent = '';
    return;
  }
  const clean = String(text).slice(0, 180);
  ui.notice.textContent = clean;
  ui.notice.hidden = false;
}

function sendToBackground(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ ...payload, target: 'background' }, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false, error: 'NO_RESPONSE' });
    });
  });
}

function getTabStreamId(tabId) {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
      if (chrome.runtime.lastError || !streamId) {
        reject(new Error(chrome.runtime.lastError?.message || 'Unable to capture tab audio.'));
        return;
      }
      resolve(streamId);
    });
  });
}

function sanitizeStoredMap(rawMap) {
  const safeMap = Object.create(null);
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
    return safeMap;
  }
  for (const presetId of HushPresets.PRESET_ORDER) {
    if (Object.prototype.hasOwnProperty.call(rawMap, presetId)) {
      safeMap[presetId] = HushPresets.sanitizeParams(rawMap[presetId], presetId);
    }
  }
  return safeMap;
}

function loadPrefs() {
  return new Promise((resolve) => {
    if (!chrome.storage || !chrome.storage.local) {
      resolve({});
      return;
    }
    chrome.storage.local.get([STORAGE_KEY, PREV_STORAGE_KEY, LEGACY_STORAGE_KEY], (data) => {
      if (chrome.runtime && chrome.runtime.lastError) {
        resolve({});
        return;
      }
      if (data && data[STORAGE_KEY] && typeof data[STORAGE_KEY] === 'object') {
        resolve(data[STORAGE_KEY]);
        return;
      }
      const prev = (data && data[PREV_STORAGE_KEY]) || (data && data[LEGACY_STORAGE_KEY]) || {};
      const migrated = {};
      if (prev.theme === 'light' || prev.theme === 'dark') migrated.theme = prev.theme;
      if (HushPresets.hasOwnPreset(prev.lastPresetId)) migrated.lastPresetId = prev.lastPresetId;
      migrated.savedByPreset = sanitizeStoredMap(prev.savedByPreset);
      // Keep legacy data available if the popup closes before any settings are saved.
      resolve(migrated);
    });
  });
}

function savePrefs() {
  if (!chrome.storage || !chrome.storage.local) return;
  if (HushPresets.hasOwnPreset(state.presetId)) {
    state.savedByPreset[state.presetId] = HushPresets.sanitizeParams(state.params, state.presetId);
  }
  const plainSaved = {};
  for (const presetId of HushPresets.PRESET_ORDER) {
    if (state.savedByPreset[presetId]) {
      plainSaved[presetId] = state.savedByPreset[presetId];
    }
  }
  chrome.storage.local.set({
    [STORAGE_KEY]: {
      theme: state.theme === 'dark' ? 'dark' : 'light',
      lastPresetId: HushPresets.hasOwnPreset(state.presetId)
        ? state.presetId
        : HushPresets.DEFAULT_PRESET_ID,
      savedByPreset: plainSaved,
    },
  });
}

function applyTheme(theme) {
  state.theme = theme === 'dark' ? 'dark' : 'light';
  ui.root.dataset.theme = state.theme;
  const nextLabel = state.theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
  ui.themeBtn.setAttribute('aria-label', nextLabel);
  ui.themeBtn.setAttribute('title', nextLabel);
  drawCurve(renderedCurve);
}

function formatDb(v) {
  const rounded = Math.round(v * 10) / 10;
  if (Math.abs(rounded) < 0.05) return '0 dB';
  const sign = rounded > 0 ? '+' : '';
  return `${sign}${rounded.toFixed(1)} dB`;
}

// Native 16px thumb center sits at 8px + frac * (100% - 16px)
function thumbCenterCss(frac) {
  return `calc(8px + (100% - 16px) * ${frac.toFixed(5)})`;
}

function updateSliderVisuals() {
  const { softness, bass, voice, stereo, lineWarmth } = state.params;

  ui.sliders.softness.value = String(softness);
  ui.values.softness.textContent = `${Math.round(softness)}%`;
  const softFrac = softness / 100;
  ui.fills.softness.style.left = '0px';
  ui.fills.softness.style.width = softness <= 0 ? '0px' : thumbCenterCss(softFrac);

  ui.sliders.bass.value = String(bass);
  ui.values.bass.textContent = formatDb(bass);
  updateBipolarFill(ui.fills.bass, ui.zeros.bass, bass, -6, 6);

  ui.sliders.voice.value = String(voice);
  ui.values.voice.textContent = formatDb(voice);
  updateBipolarFill(ui.fills.voice, ui.zeros.voice, voice, -4, 6);

  ui.sliders.stereo.value = String(stereo);
  const stereoFrac = stereo / 100;
  ui.fills.stereo.style.left = '0px';
  ui.fills.stereo.style.width = stereo <= 0 ? '0px' : thumbCenterCss(stereoFrac);

  // Sync Mono / Close / Stereo quick chips with slider value
  for (const btn of ui.stereoBtns) {
    const target = Number(btn.dataset.stereo);
    const isMatch =
      (target === 0 && stereo <= 5) ||
      (target === 25 && stereo >= 15 && stereo <= 40) ||
      (target === 100 && stereo >= 95);
    btn.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
  }

  // Sync Quiet pauses Silent / Warm line pills
  for (const btn of ui.lineBtns) {
    const wantsLine = btn.dataset.line === 'on';
    btn.setAttribute('aria-checked', wantsLine === Boolean(lineWarmth) ? 'true' : 'false');
  }
}

function updateBipolarFill(fillEl, zeroEl, value, min, max) {
  const zeroFrac = (0 - min) / (max - min);
  const valFrac = (value - min) / (max - min);
  zeroEl.style.left = thumbCenterCss(zeroFrac);

  const lowFrac = Math.min(zeroFrac, valFrac);
  const spanFrac = Math.abs(valFrac - zeroFrac);
  fillEl.style.left = thumbCenterCss(lowFrac);
  fillEl.style.width = `calc((100% - 16px) * ${spanFrac.toFixed(5)})`;
}

function computeTargetCurve() {
  return FREQ_SAMPLES.map((f) =>
    HushPresets.evaluateTotalResponseDb(state.params, f, state.presetId)
  );
}

function drawCurve(curveValues) {
  const canvas = ui.canvas;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const isDark = state.theme === 'dark';
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cssW = canvas.clientWidth || 314;
  const cssH = canvas.clientHeight || 58;
  const targetW = Math.round(cssW * dpr);
  const targetH = Math.round(cssH * dpr);

  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);

  const padX = 4;
  const padTop = 6;
  const padBottom = 4;
  const plotW = cssW - padX * 2;
  const plotH = cssH - padTop - padBottom;

  const dbToY = (db) => {
    const clamped = Math.max(DB_MIN - 14, Math.min(DB_MAX + 2, db));
    const norm = (clamped - DB_MIN) / (DB_MAX - DB_MIN);
    return padTop + (1 - norm) * plotH;
  };

  ctx.save();
  ctx.beginPath();
  ctx.rect(padX - 1, padTop - 2, plotW + 2, plotH + 3);
  ctx.clip();

  // Subtle vertical band dividers (250 Hz and 3.4 kHz — exact voice band anchors!)
  const guideFreqs = [250, 3400];
  ctx.strokeStyle = isDark ? 'rgba(185, 202, 232, 0.08)' : 'rgba(40, 97, 255, 0.08)';
  ctx.lineWidth = 1;
  for (const gf of guideFreqs) {
    const normX = Math.log(gf / FREQ_MIN) / Math.log(FREQ_MAX / FREQ_MIN);
    const x = Math.round(padX + normX * plotW) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, padTop);
    ctx.lineTo(x, cssH - padBottom);
    ctx.stroke();
  }

  // 0 dB horizon reference line
  const zeroY = Math.round(dbToY(0)) + 0.5;
  ctx.strokeStyle = isDark ? 'rgba(185, 202, 232, 0.17)' : 'rgba(40, 97, 255, 0.18)';
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  ctx.moveTo(padX, zeroY);
  ctx.lineTo(cssW - padX, zeroY);
  ctx.stroke();
  ctx.setLineDash([]);

  const points = curveValues.map((db, i) => ({
    x: padX + (i / (CURVE_POINTS - 1)) * plotW,
    y: dbToY(db),
  }));

  if (state.active) {
    const fillGrad = ctx.createLinearGradient(padX, padTop, cssW - padX, cssH - padBottom);
    if (isDark) {
      fillGrad.addColorStop(0, 'rgba(126, 230, 255, 0.22)');
      fillGrad.addColorStop(0.5, 'rgba(40, 97, 255, 0.24)');
      fillGrad.addColorStop(1, 'rgba(201, 166, 255, 0.22)');
    } else {
      fillGrad.addColorStop(0, 'rgba(126, 230, 255, 0.34)');
      fillGrad.addColorStop(0.55, 'rgba(40, 97, 255, 0.16)');
      fillGrad.addColorStop(1, 'rgba(201, 166, 255, 0.30)');
    }

    ctx.beginPath();
    ctx.moveTo(points[0].x, cssH - padBottom + 2);
    for (const pt of points) {
      ctx.lineTo(pt.x, pt.y);
    }
    ctx.lineTo(points[points.length - 1].x, cssH - padBottom + 2);
    ctx.closePath();
    ctx.fillStyle = fillGrad;
    ctx.fill();
  }

  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) {
    ctx.lineTo(points[i].x, points[i].y);
  }

  if (state.active) {
    const strokeGrad = ctx.createLinearGradient(padX, 0, cssW - padX, 0);
    if (isDark) {
      strokeGrad.addColorStop(0, '#7ee6ff');
      strokeGrad.addColorStop(0.55, '#5a94ff');
      strokeGrad.addColorStop(1, '#c9a6ff');
    } else {
      strokeGrad.addColorStop(0, '#009ec2');
      strokeGrad.addColorStop(0.5, '#2861ff');
      strokeGrad.addColorStop(1, '#7e5bef');
    }
    ctx.strokeStyle = strokeGrad;
    ctx.lineWidth = 2.25;
  } else {
    ctx.strokeStyle = isDark ? 'rgba(147, 167, 204, 0.55)' : 'rgba(86, 82, 126, 0.44)';
    ctx.lineWidth = 1.6;
  }

  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();

  ctx.restore();
  ctx.restore();
}

function scheduleCurveAnimation(immediate) {
  targetCurve = computeTargetCurve();

  if (immediate || prefersReducedMotion) {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    renderedCurve = targetCurve.slice();
    drawCurve(renderedCurve);
    return;
  }

  if (rafId) return;

  const step = () => {
    let maxDiff = 0;
    for (let i = 0; i < CURVE_POINTS; i++) {
      const diff = targetCurve[i] - renderedCurve[i];
      if (Math.abs(diff) > maxDiff) maxDiff = Math.abs(diff);
      renderedCurve[i] += diff * 0.28;
    }

    if (maxDiff < 0.03) {
      renderedCurve = targetCurve.slice();
      drawCurve(renderedCurve);
      rafId = null;
      return;
    }

    drawCurve(renderedCurve);
    rafId = requestAnimationFrame(step);
  };

  rafId = requestAnimationFrame(step);
}

function renderUi(immediateCurve) {
  const preset = HushPresets.getPreset(state.presetId);
  const isTweaked = !HushPresets.paramsMatchPreset(state.params, preset.id);

  ui.panel.dataset.active = state.active ? 'true' : 'false';
  ui.panel.dataset.lofiOnly = state.standaloneLofi ? 'true' : 'false';
  ui.powerBtn.setAttribute('aria-checked', state.active ? 'true' : 'false');
  ui.powerLabel.textContent = state.active ? 'On' : 'Off';

  if (state.active) {
    ui.statusText.textContent = isTweaked ? 'Active (tweaked)' : 'Active on tab';
  } else if (state.standaloneLofi) {
    ui.statusText.textContent = 'Lo-Fi crackle on (no EQ)';
  } else {
    ui.statusText.textContent = 'Off';
  }

  if (ui.standaloneCard) {
    ui.standaloneCard.dataset.lofiOnly = state.standaloneLofi ? 'true' : 'false';
  }
  for (const btn of ui.standaloneBtns) {
    const wantsOn = btn.dataset.standaloneLofi === 'on';
    btn.setAttribute('aria-checked', wantsOn === state.standaloneLofi ? 'true' : 'false');
  }

  for (const btn of ui.presetBtns) {
    const selected = btn.dataset.preset === preset.id;
    btn.setAttribute('aria-checked', selected ? 'true' : 'false');
  }

  ui.presetBlurb.textContent = preset.blurb;
  if (ui.lineWarmthLabel) {
    ui.lineWarmthLabel.textContent =
      preset.mode === 'vintage'
        ? 'Phone artifacts'
        : preset.mode === 'lofi'
          ? 'Lo-Fi artifacts'
          : 'Sleep rain air';
  }
  ui.resetBtn.disabled = !isTweaked;

  updateSliderVisuals();
  scheduleCurveAnimation(Boolean(immediateCurve));
}

async function enableEq() {
  if (state.busy || state.tabId == null) return false;

  if (state.tabRestricted) {
    showNotice('Open a site like YouTube or Spotify to turn on Hush.');
    return false;
  }

  state.busy = true;
  showNotice('');

  try {
    const streamId = await getTabStreamId(state.tabId);
    const res = await sendToBackground({
      type: 'START_EQ',
      tabId: state.tabId,
      streamId,
      presetId: state.presetId,
      params: state.params,
    });

    if (!res.ok) {
      throw new Error(res.error || 'Could not start audio processing on this tab.');
    }

    state.active = true;
    savePrefs();
    renderUi(false);
    return true;
  } catch (err) {
    state.active = false;
    const msg = err && err.message ? err.message : String(err);
    if (/cannot capture|not been invoked|permission|active tab/i.test(msg)) {
      showNotice('Open a regular webpage (like YouTube) and try turning Hush on again.');
    } else {
      showNotice(`Could not start Hush: ${msg}`);
    }
    renderUi(false);
    return false;
  } finally {
    state.busy = false;
  }
}

async function disableEq() {
  if (state.busy || state.tabId == null) return;
  state.busy = true;
  showNotice('');

  try {
    const res = await sendToBackground({
      type: 'STOP_EQ',
      tabId: state.tabId,
    });
    if (!res?.ok) {
      throw new Error(res?.error || 'Audio processing did not confirm the stop.');
    }
    state.active = false;
    if (typeof res.standaloneLofi === 'boolean') {
      state.standaloneLofi = res.standaloneLofi;
    }
    renderUi(false);
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    showNotice(`Could not turn off Hush: ${message}`);
  } finally {
    state.busy = false;
  }
}

async function flushParamsToEngine() {
  if (updateInFlight) {
    needsAnotherUpdate = true;
    return;
  }
  if (!state.active || state.busy || state.tabId == null) return;

  updateInFlight = true;
  try {
    do {
      needsAnotherUpdate = false;
      if (!state.active || state.busy || state.tabId == null) break;
      const res = await sendToBackground({
        type: 'UPDATE_EQ',
        tabId: state.tabId,
        presetId: state.presetId,
        params: state.params,
      });

      if (!res.ok && res.error === 'NOT_ACTIVE' && !state.busy) {
        state.active = false;
        await enableEq();
        break;
      }
    } while (needsAnotherUpdate);
  } finally {
    updateInFlight = false;
  }
}

function pushParamsToEngine() {
  if (!state.active || state.tabId == null) return;
  if (pendingUpdateRaf) return;
  pendingUpdateRaf = requestAnimationFrame(() => {
    pendingUpdateRaf = null;
    flushParamsToEngine();
  });
}

// Theme switch
ui.themeBtn.addEventListener('click', () => {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  savePrefs();
});

// Power toggle
ui.powerBtn.addEventListener('click', () => {
  if (state.active) {
    disableEq();
  } else {
    enableEq();
  }
});

// Preset selection with full keyboard radio navigation
ui.presetBtns.forEach((btn, idx) => {
  btn.addEventListener('click', async () => {
    const nextId = btn.dataset.preset;
    if (!HushPresets.hasOwnPreset(nextId)) return;

    state.presetId = nextId;
    const remembered = Object.prototype.hasOwnProperty.call(state.savedByPreset, nextId)
      ? state.savedByPreset[nextId]
      : null;
    state.params = HushPresets.sanitizeParams(
      remembered || HushPresets.PRESETS[nextId].params,
      nextId
    );
    savePrefs();
    renderUi(false);

    if (state.active) {
      await flushParamsToEngine();
    } else {
      await enableEq();
    }
  });

  btn.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const dir = e.key === 'ArrowRight' ? 1 : -1;
    const nextBtn = ui.presetBtns[(idx + dir + ui.presetBtns.length) % ui.presetBtns.length];
    nextBtn.focus();
    nextBtn.click();
  });
});

// Soundstage quick buttons (Mono / Close / Stereo)
for (const btn of ui.stereoBtns) {
  btn.addEventListener('click', async () => {
    state.params.stereo = HushPresets.sanitizeParams(
      { ...state.params, stereo: Number(btn.dataset.stereo) },
      state.presetId
    ).stereo;
    savePrefs();
    renderUi(true);
    if (state.active) {
      await flushParamsToEngine();
    } else if (!state.tabRestricted) {
      await enableEq();
    }
  });
}

// Quiet pauses toggle (Silent vs Warm line)
ui.lineBtns.forEach((btn, idx) => {
  btn.addEventListener('click', async () => {
    state.params.lineWarmth = btn.dataset.line === 'on';
    savePrefs();
    renderUi(true);
    if (state.active) {
      await flushParamsToEngine();
    } else if (!state.tabRestricted) {
      await enableEq();
    }
  });

  btn.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const nextBtn = ui.lineBtns[(idx + 1) % ui.lineBtns.length];
    nextBtn.focus();
    nextBtn.click();
  });
});

// Standalone Lo-Fi artifacts layer toggle (plays independently, even when EQ is Off)
ui.standaloneBtns.forEach((btn, idx) => {
  btn.addEventListener('click', async () => {
    const wantOn = btn.dataset.standaloneLofi === 'on';
    showNotice('');
    const res = await sendToBackground({
      type: 'SET_STANDALONE_LOFI',
      enabled: wantOn,
      tabId: state.tabId,
      tabEqActive: state.active,
    });
    if (res && res.ok) {
      state.standaloneLofi = Boolean(res.standaloneLofi);
    } else if (res && res.error) {
      showNotice(`Could not update Lo-Fi layer: ${res.error}`);
    }
    renderUi(true);
  });

  btn.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const nextBtn = ui.standaloneBtns[(idx + 1) % ui.standaloneBtns.length];
    nextBtn.focus();
    nextBtn.click();
  });
});

// Slider tweaking
for (const [key, sliderEl] of Object.entries(ui.sliders)) {
  sliderEl.addEventListener('input', () => {
    state.params = HushPresets.sanitizeParams(
      { ...state.params, [key]: Number(sliderEl.value) },
      state.presetId
    );
    savePrefs();
    renderUi(true);
    if (state.active) {
      pushParamsToEngine();
    }
  });

  sliderEl.addEventListener('change', () => {
    if (!state.active && !state.busy && !state.tabRestricted) {
      enableEq();
    }
  });

  sliderEl.addEventListener('dblclick', () => {
    const factory = HushPresets.getPreset(state.presetId).params;
    state.params[key] = factory[key];
    savePrefs();
    renderUi(false);
    if (state.active) {
      flushParamsToEngine();
    }
  });
}

// Reset preset
ui.resetBtn.addEventListener('click', () => {
  const factory = HushPresets.getPreset(state.presetId).params;
  state.params = { ...factory };
  savePrefs();
  renderUi(false);
  if (state.active) {
    flushParamsToEngine();
  }
});

// Initialize popup state
async function init() {
  const [tabs, prefs] = await Promise.all([
    chrome.tabs.query({ active: true, currentWindow: true }),
    loadPrefs(),
  ]);

  const activeTab = tabs && tabs[0];
  state.tabId = activeTab && Number.isInteger(activeTab.id) ? activeTab.id : null;
  // Privacy: check URL restriction once and immediately discard the tab URL string
  state.tabRestricted = isRestrictedUrl(activeTab ? activeTab.url : '');

  if (prefs.theme === 'light' || prefs.theme === 'dark') {
    applyTheme(prefs.theme);
  } else {
    applyTheme(systemPrefersDark ? 'dark' : 'light');
  }

  state.savedByPreset = sanitizeStoredMap(prefs.savedByPreset);

  const preferredPreset = HushPresets.hasOwnPreset(prefs.lastPresetId)
    ? prefs.lastPresetId
    : HushPresets.DEFAULT_PRESET_ID;

  state.presetId = preferredPreset;
  state.params = HushPresets.sanitizeParams(
    state.savedByPreset[preferredPreset] || HushPresets.PRESETS[preferredPreset].params,
    preferredPreset
  );

  if (state.tabId != null) {
    const live = await sendToBackground({
      type: 'GET_TAB_STATE',
      tabId: state.tabId,
    });

    if (live && live.ok) {
      state.standaloneLofi = Boolean(live.standaloneLofi);
      if (live.active) {
        state.active = true;
        if (HushPresets.hasOwnPreset(live.presetId)) {
          state.presetId = live.presetId;
        }
        if (live.params) {
          state.params = HushPresets.sanitizeParams(live.params, state.presetId);
        }
      }
    }
  }

  if (!state.active && state.tabRestricted) {
    showNotice('Open a site like YouTube or Spotify to turn on Hush.');
  }

  renderUi(true);
  requestAnimationFrame(() => {
    ui.root.dataset.ready = 'true';
  });
}

init();
