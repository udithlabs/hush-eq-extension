// Hush Offscreen Audio Engine
// Local-only real-time Web Audio DSP. Never records, buffers to disk, or transmits audio.
// Features three mode-specific procedural artifact engines (telephone copper hiss + carbon
// crackles, lo-fi ferric tape hiss + binaural vinyl dust, and sleep pink rain air).

'use strict';

const sessions = new Map(); // tabId -> session
const tabQueues = new Map(); // tabId -> Promise chain (prevents concurrent start/stop races)
const artifactBufferCache = new Map(); // `${sampleRate}:${profile}` -> { hissBuffer, crackleBuffer }

// Separate standalone Lo-Fi artifacts playback layer (runs independently of tabCapture/EQ)
let standaloneLofi = null;
let standaloneQueue = Promise.resolve();
const STANDALONE_LOFI_GAIN = 1.135; // Matches Lo-Fi Night's +1.1 dB makeup level

function withStandaloneLock(fn) {
  const next = standaloneQueue.then(fn, fn);
  standaloneQueue = next.catch(() => {});
  return next;
}

function getKeepAliveCount() {
  return sessions.size + (standaloneLofi ? 1 : 0);
}

function anySessionHasActiveLofiArtifacts() {
  for (const session of sessions.values()) {
    if (session.artifactProfile === 'lofi' && Boolean(session.params && session.params.lineWarmth)) {
      return true;
    }
  }
  return false;
}

function syncStandaloneLofiYield() {
  if (!standaloneLofi) return;
  const shouldYield = anySessionHasActiveLofiArtifacts();
  standaloneLofi.yielded = shouldYield;
  const target = shouldYield ? 0 : STANDALONE_LOFI_GAIN;
  try {
    const now = standaloneLofi.ctx.currentTime;
    standaloneLofi.masterGain.gain.setTargetAtTime(target, now, 0.03);
  } catch (_) {}
}

async function startStandaloneLofiUnlocked() {
  if (standaloneLofi) {
    syncStandaloneLofiYield();
    return {
      standaloneLofi: true,
      activeCount: sessions.size,
      keepAliveCount: getKeepAliveCount(),
    };
  }

  let ctx = null;
  let hissSource = null;
  let crackleSource = null;
  let fluxLfo = null;

  try {
    ctx = new AudioContext({ latencyHint: 'playback' });
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    const sr = ctx.sampleRate || 48000;
    const { hissBuffer, crackleBuffer } = getArtifactBuffers(ctx, 'lofi');

    hissSource = ctx.createBufferSource();
    hissSource.buffer = hissBuffer;
    hissSource.loop = true;

    const hissGain = ctx.createGain();
    hissGain.gain.value = 0.046;

    crackleSource = ctx.createBufferSource();
    crackleSource.buffer = crackleBuffer;
    crackleSource.loop = true;

    const crackleFluxGain = ctx.createGain();
    crackleFluxGain.gain.value = 1.0;

    fluxLfo = ctx.createOscillator();
    fluxLfo.type = 'sine';
    fluxLfo.frequency.value = 0.11;
    const fluxDepth = ctx.createGain();
    fluxDepth.gain.value = 0.18;
    fluxLfo.connect(fluxDepth);
    fluxDepth.connect(crackleFluxGain.gain);

    const crackleGain = ctx.createGain();
    crackleGain.gain.value = 0.036;

    const artifactHp = ctx.createBiquadFilter();
    artifactHp.type = 'highpass';
    artifactHp.frequency.value = safeFreq(220, sr);
    artifactHp.Q.value = -3.0103;

    const artifactLp = ctx.createBiquadFilter();
    artifactLp.type = 'lowpass';
    artifactLp.frequency.value = safeFreq(3900, sr);
    artifactLp.Q.value = -3.0103;

    // 80% cassette stereo crosstalk width matrix
    const splitter = ctx.createChannelSplitter(2);
    const merger = ctx.createChannelMerger(2);
    const lToL = ctx.createGain();
    const rToL = ctx.createGain();
    const rToR = ctx.createGain();
    const lToR = ctx.createGain();
    lToL.gain.value = 0.9;
    rToL.gain.value = 0.1;
    rToR.gain.value = 0.9;
    lToR.gain.value = 0.1;

    const shouldYield = anySessionHasActiveLofiArtifacts();
    const masterGain = ctx.createGain();
    masterGain.gain.value = shouldYield ? 0 : STANDALONE_LOFI_GAIN;

    const safetyLimiter = ctx.createDynamicsCompressor();
    safetyLimiter.threshold.value = -1.5;
    safetyLimiter.knee.value = 4;
    safetyLimiter.ratio.value = 12;
    safetyLimiter.attack.value = 0.002;
    safetyLimiter.release.value = 0.08;

    hissSource.connect(hissGain);
    hissGain.connect(artifactHp);

    crackleSource.connect(crackleFluxGain);
    crackleFluxGain.connect(crackleGain);
    crackleGain.connect(artifactHp);

    artifactHp.connect(artifactLp);
    artifactLp.connect(splitter);

    splitter.connect(lToL, 0);
    splitter.connect(lToR, 0);
    splitter.connect(rToL, 1);
    splitter.connect(rToR, 1);

    lToL.connect(merger, 0, 0);
    rToL.connect(merger, 0, 0);
    lToR.connect(merger, 0, 1);
    rToR.connect(merger, 0, 1);

    merger.connect(masterGain);
    masterGain.connect(safetyLimiter);
    safetyLimiter.connect(ctx.destination);

    fluxLfo.start();
    hissSource.start();
    crackleSource.start();

    standaloneLofi = {
      ctx,
      hissSource,
      crackleSource,
      fluxLfo,
      masterGain,
      yielded: shouldYield,
    };

    return {
      standaloneLofi: true,
      activeCount: sessions.size,
      keepAliveCount: getKeepAliveCount(),
    };
  } catch (err) {
    try { if (fluxLfo) fluxLfo.stop(); } catch (_) {}
    try { if (hissSource) hissSource.stop(); } catch (_) {}
    try { if (crackleSource) crackleSource.stop(); } catch (_) {}
    try { if (ctx) await ctx.close(); } catch (_) {}
    throw err;
  }
}

async function stopStandaloneLofiUnlocked() {
  if (!standaloneLofi) {
    return {
      standaloneLofi: false,
      activeCount: sessions.size,
      keepAliveCount: getKeepAliveCount(),
    };
  }
  const activeLayer = standaloneLofi;
  standaloneLofi = null;

  try { activeLayer.fluxLfo.stop(); } catch (_) {}
  try { activeLayer.hissSource.stop(); } catch (_) {}
  try { activeLayer.crackleSource.stop(); } catch (_) {}
  try { await activeLayer.ctx.close(); } catch (_) {}

  return {
    standaloneLofi: false,
    activeCount: sessions.size,
    keepAliveCount: getKeepAliveCount(),
  };
}

function isValidTabId(tabId) {
  return Number.isInteger(tabId) && tabId >= 0;
}

function isValidStreamId(streamId) {
  return typeof streamId === 'string' && streamId.length > 0 && streamId.length <= 512;
}

function isTrustedExtensionSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (sender.tab) return false;
  if (typeof sender.url === 'string') {
    const extRoot = chrome.runtime.getURL('');
    if (!sender.url.startsWith(extRoot)) return false;
  }
  return true;
}

function withTabLock(tabId, fn) {
  const prev = tabQueues.get(tabId) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tracked = next.catch(() => {}).finally(() => {
    if (tabQueues.get(tabId) === tracked) {
      tabQueues.delete(tabId);
    }
  });
  tabQueues.set(tabId, tracked);
  return next;
}

function safeFreq(hz, sampleRate) {
  const nyquistSafe = Math.max(1000, (sampleRate || 48000) * 0.48);
  const n = Number(hz);
  if (!Number.isFinite(n)) return 1000;
  return Math.min(nyquistSafe, Math.max(10, n));
}

// Precomputed WaveShaper curves (zero DC offset, smooth derivatives)
function buildSaturationCurve(type) {
  const n = 4096;
  const curve = new Float32Array(n);

  if (type === 'clean') {
    for (let i = 0; i < n; i++) {
      curve[i] = (i * 2) / (n - 1) - 1;
    }
    return curve;
  }

  if (type === 'vintage_artifacts') {
    // Carbon-mic asymmetric warmth blended with subtle mu=255 quantized companding
    const k = 2.15;
    const asym = 0.06;
    const norm = Math.tanh(k);
    const mu = 255;
    const ln1mu = Math.log(1 + mu);
    const steps = 48;

    for (let i = 0; i < n; i++) {
      const x = (i * 2) / (n - 1) - 1;
      const base = Math.tanh(k * (x + asym * x * x)) / norm;

      const absX = Math.abs(x);
      const sign = x < 0 ? -1 : x > 0 ? 1 : 0;
      const comp = sign * (Math.log(1 + mu * absX) / ln1mu);
      const qComp = Math.round(comp * steps) / steps;
      const expanded = sign * ((Math.pow(1 + mu, Math.abs(qComp)) - 1) / mu);

      const blended = 0.88 * base + 0.12 * expanded;
      curve[i] = Math.max(-1, Math.min(1, blended));
    }
    return curve;
  }

  const k = type === 'vintage' ? 2.15 : 1.65;
  const asym = type === 'vintage' ? 0.06 : 0.045;
  const norm = Math.tanh(k);

  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    const shaped = Math.tanh(k * (x + asym * x * x)) / norm;
    curve[i] = Math.max(-1, Math.min(1, shaped));
  }
  return curve;
}

const SAT_CURVES = Object.freeze({
  clean: buildSaturationCurve('clean'),
  tape: buildSaturationCurve('tape'),
  vintage: buildSaturationCurve('vintage'),
  vintage_artifacts: buildSaturationCurve('vintage_artifacts'),
});

// Fast deterministic LCG PRNG returning uniform values in (0, 1)
function createPrng(initialSeed) {
  let state = initialSeed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state + 0.5) / 4294967296;
  };
}

function applyOnePoleLowpass(data, cutoffHz, sampleRate) {
  const fc = Math.min(Math.max(cutoffHz, 50), sampleRate * 0.45);
  const rc = 1 / (2 * Math.PI * fc);
  const dt = 1 / sampleRate;
  const alpha = dt / (rc + dt);
  let prev = 0;
  for (let i = 0; i < data.length; i++) {
    prev = prev + alpha * (data[i] - prev);
    data[i] = prev;
  }
}

function applyLoopCrossfade(data, sampleRate) {
  const len = data.length;
  const fadeLen = Math.min(Math.floor(sampleRate * 0.06), Math.floor(len / 4));
  for (let i = 0; i < fadeLen; i++) {
    const t = i / fadeLen;
    data[i] = data[i] * t + data[len - fadeLen + i] * (1 - t);
  }
}

function injectDampedResonance(data, startIdx, amp, freqHz, tauSec, phase, sampleRate) {
  const len = data.length;
  const tauSamples = Math.max(2, tauSec * sampleRate);
  const durSamples = Math.min(Math.ceil(tauSamples * 5), Math.floor(sampleRate * 0.02));
  const omega = (2 * Math.PI * freqHz) / sampleRate;

  for (let k = 0; k < durSamples; k++) {
    const idx = (startIdx + k) % len;
    const env = Math.exp(-k / tauSamples);
    // Smooth 3-sample attack ramp prevents raw 1-sample digital click aliasing
    const attack = k < 3 ? (k + 1) / 3 : 1;
    data[idx] += amp * attack * env * Math.sin(omega * k + phase);
  }
}

// Synthesizes incommensurate dual-loop buffers (7.31s hiss + 11.87s Poisson crackle -> ~2.4h combined cycle)
function createArtifactBuffers(ctx, profile) {
  const sr = ctx.sampleRate || 48000;
  const safeProfile = profile === 'vintage' || profile === 'lofi' || profile === 'sleep' ? profile : 'vintage';

  // ---- LAYER 1: Continuous Hiss / Hum Bed (7.31s) ----
  const hissLen = Math.max(512, Math.floor(sr * 7.31));
  const hissBuffer = ctx.createBuffer(2, hissLen, sr);
  const seedBase = safeProfile === 'vintage' ? 104729 : safeProfile === 'lofi' ? 224737 : 350377;

  const chCountHiss = safeProfile === 'vintage' ? 1 : 2;
  for (let ch = 0; ch < chCountHiss; ch++) {
    const data = hissBuffer.getChannelData(ch);
    const rand = createPrng(seedBase + ch * 7919);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;

    // Integer-cycle hum frequencies over hissLen so loop boundary has zero phase jump
    const f60 = Math.round(60 * (hissLen / sr)) / (hissLen / sr);
    const f120 = Math.round(120 * (hissLen / sr)) / (hissLen / sr);
    const f180 = Math.round(180 * (hissLen / sr)) / (hissLen / sr);

    for (let i = 0; i < hissLen; i++) {
      const white = rand() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
      b6 = white * 0.115926;

      if (safeProfile === 'vintage') {
        const t = i / sr;
        const hum =
          0.012 * Math.sin(2 * Math.PI * f60 * t) +
          0.022 * Math.sin(2 * Math.PI * f120 * t) +
          0.014 * Math.sin(2 * Math.PI * f180 * t);
        data[i] = pink + hum;
      } else if (safeProfile === 'lofi') {
        // Warm pink base + subtle ferric bias air
        data[i] = pink + 0.018 * white;
      } else {
        data[i] = pink;
      }
    }

    if (safeProfile === 'sleep') {
      applyOnePoleLowpass(data, 1400, sr);
    }
    applyLoopCrossfade(data, sr);
  }

  if (safeProfile === 'vintage') {
    hissBuffer.getChannelData(1).set(hissBuffer.getChannelData(0));
  }

  // ---- LAYER 2: Poisson Damped Micro-Crackle & Dust Bed (11.87s) ----
  const crackleLen = Math.max(512, Math.floor(sr * 11.87));
  const crackleBuffer = ctx.createBuffer(2, crackleLen, sr);
  const cL = crackleBuffer.getChannelData(0);
  const cR = crackleBuffer.getChannelData(1);

  if (safeProfile === 'vintage') {
    // Carbon-granule settling & distant copper switchboard micro-crackles (mono-correlated)
    const rand = createPrng(611953);
    const lambda = 4.2;
    let cursorSec = -Math.log(1 - rand()) / lambda;
    const totalSec = crackleLen / sr;

    while (cursorSec < totalSec) {
      const baseIdx = Math.floor(cursorSec * sr);
      const u = rand();
      const amp = (0.25 + 0.75 * u * u) * 0.55 * (rand() < 0.5 ? 1 : -1);
      const freq = 850 + rand() * 1300;
      const tau = 0.00045 + rand() * 0.00135;
      injectDampedResonance(cL, baseIdx, amp, freq, tau, rand() * Math.PI * 2, sr);

      // 22% chance of a realistic 2-3 carbon-granule micro-cluster (14-38ms apart)
      if (rand() < 0.22) {
        const extras = rand() < 0.65 ? 1 : 2;
        let offsetMs = 0;
        for (let e = 0; e < extras; e++) {
          offsetMs += 14 + rand() * 24;
          const subIdx = (baseIdx + Math.floor((offsetMs / 1000) * sr)) % crackleLen;
          const subU = rand();
          const subAmp = (0.2 + 0.6 * subU * subU) * 0.42 * (rand() < 0.5 ? 1 : -1);
          const subFreq = 900 + rand() * 1200;
          const subTau = 0.0004 + rand() * 0.0011;
          injectDampedResonance(cL, subIdx, subAmp, subFreq, subTau, rand() * Math.PI * 2, sr);
        }
      }

      cursorSec += -Math.log(1 - rand()) / lambda;
    }

    applyOnePoleLowpass(cL, 2500, sr);
    for (let i = 0; i < crackleLen; i++) {
      cL[i] = Math.max(-0.85, Math.min(0.85, cL[i]));
    }
    applyLoopCrossfade(cL, sr);
    cR.set(cL);
  } else if (safeProfile === 'lofi') {
    // Layer A: Independent binaural fine groove surface crackle
    const totalSec = crackleLen / sr;
    const channels = [cL, cR];
    for (let ch = 0; ch < 2; ch++) {
      const rand = createPrng(746773 + ch * 13007);
      const lambdaFine = 9.0;
      let cursorSec = -Math.log(1 - rand()) / lambdaFine;
      const target = channels[ch];
      const other = channels[1 - ch];

      while (cursorSec < totalSec) {
        const idx = Math.floor(cursorSec * sr);
        const u = rand();
        const amp = (0.2 + 0.8 * u * u) * 0.36 * (rand() < 0.5 ? 1 : -1);
        const freq = 1400 + rand() * 1700;
        const tau = 0.0003 + rand() * 0.00055;
        const phase = rand() * Math.PI * 2;
        injectDampedResonance(target, idx, amp, freq, tau, phase, sr);
        // 30% cartridge stereo cross-bleed for organic turntable realism
        injectDampedResonance(other, idx, amp * 0.3, freq, tau, phase, sr);
        cursorSec += -Math.log(1 - rand()) / lambdaFine;
      }
    }

    // Layer B: Shared-center warm dusty vinyl groove thump-ticks
    const dustRand = createPrng(882377);
    const lambdaDust = 1.3;
    let dustCursor = -Math.log(1 - dustRand()) / lambdaDust;
    while (dustCursor < totalSec) {
      const idx = Math.floor(dustCursor * sr);
      const u = dustRand();
      const amp = (0.3 + 0.7 * u * u) * 0.48 * (dustRand() < 0.5 ? 1 : -1);
      const freq = 420 + dustRand() * 540;
      const tau = 0.0014 + dustRand() * 0.0018;
      const phase = dustRand() * Math.PI * 2;
      const pan = 0.8 + dustRand() * 0.2;
      const leftBias = dustRand() < 0.5;
      injectDampedResonance(cL, idx, amp * (leftBias ? 1 : pan), freq, tau, phase, sr);
      injectDampedResonance(cR, idx, amp * (leftBias ? pan : 1), freq, tau, phase, sr);
      dustCursor += -Math.log(1 - dustRand()) / lambdaDust;
    }

    for (const chData of [cL, cR]) {
      applyOnePoleLowpass(chData, 3600, sr);
      for (let i = 0; i < crackleLen; i++) {
        chData[i] = Math.max(-0.85, Math.min(0.85, chData[i]));
      }
      applyLoopCrossfade(chData, sr);
    }
  } else {
    // Sleep ASMR: ultra-soft low-passed distant raindrop velvet (zero 2-6 kHz arousal energy)
    const totalSec = crackleLen / sr;
    const channels = [cL, cR];
    for (let ch = 0; ch < 2; ch++) {
      const rand = createPrng(991961 + ch * 19991);
      const lambdaRain = 2.2;
      let cursorSec = -Math.log(1 - rand()) / lambdaRain;
      const target = channels[ch];

      while (cursorSec < totalSec) {
        const idx = Math.floor(cursorSec * sr);
        const u = rand();
        const amp = (0.25 + 0.75 * u * u) * 0.32 * (rand() < 0.5 ? 1 : -1);
        const freq = 320 + rand() * 500;
        const tau = 0.0018 + rand() * 0.0022;
        injectDampedResonance(target, idx, amp, freq, tau, rand() * Math.PI * 2, sr);
        cursorSec += -Math.log(1 - rand()) / lambdaRain;
      }

      applyOnePoleLowpass(target, 1100, sr);
      for (let i = 0; i < crackleLen; i++) {
        target[i] = Math.max(-0.85, Math.min(0.85, target[i]));
      }
      applyLoopCrossfade(target, sr);
    }
  }

  return { hissBuffer, crackleBuffer };
}

function getArtifactBuffers(ctx, profile) {
  const safeProfile = profile === 'vintage' || profile === 'lofi' || profile === 'sleep' ? profile : 'vintage';
  const key = `${Math.round(ctx.sampleRate || 48000)}:${safeProfile}`;
  if (artifactBufferCache.has(key)) {
    return artifactBufferCache.get(key);
  }
  const buffers = createArtifactBuffers(ctx, safeProfile);
  // Keep cache strictly bounded to a small number of sample rates/profiles
  if (artifactBufferCache.size >= 9) {
    artifactBufferCache.clear();
  }
  artifactBufferCache.set(key, buffers);
  return buffers;
}

function stopArtifactSources(nodes) {
  if (!nodes) return;
  try {
    if (nodes.hissSource) {
      nodes.hissSource.stop();
      nodes.hissSource.disconnect();
      nodes.hissSource = null;
    }
  } catch (_) {
    nodes.hissSource = null;
  }
  try {
    if (nodes.crackleSource) {
      nodes.crackleSource.stop();
      nodes.crackleSource.disconnect();
      nodes.crackleSource = null;
    }
  } catch (_) {
    nodes.crackleSource = null;
  }
}

function mountArtifactSources(ctx, profile, nodes) {
  stopArtifactSources(nodes);
  const { hissBuffer, crackleBuffer } = getArtifactBuffers(ctx, profile);

  const hissSource = ctx.createBufferSource();
  hissSource.buffer = hissBuffer;
  hissSource.loop = true;
  hissSource.connect(nodes.hissGain);

  const crackleSource = ctx.createBufferSource();
  crackleSource.buffer = crackleBuffer;
  crackleSource.loop = true;
  crackleSource.connect(nodes.crackleFluxGain);

  hissSource.start();
  crackleSource.start();

  nodes.hissSource = hissSource;
  nodes.crackleSource = crackleSource;
}

function applyParamsToSession(session, presetId, params, immediate) {
  const dsp = HushPresets.computeDspConfig(params, presetId);
  const { ctx, nodes } = session;
  const sr = ctx.sampleRate || 48000;
  const now = ctx.currentTime;
  const tau = 0.028;

  const setParam = (audioParam, value) => {
    const v = Number(value);
    if (!Number.isFinite(v)) return;
    if (immediate) {
      audioParam.cancelScheduledValues(now);
      audioParam.setValueAtTime(v, now);
    } else {
      audioParam.setTargetAtTime(v, now, tau);
    }
  };

  for (const cfg of dsp.filters) {
    const node = nodes.filters[cfg.id];
    if (!node) continue;
    setParam(node.frequency, safeFreq(cfg.frequency, sr));
    setParam(node.Q, cfg.Q);
    if (cfg.type === 'lowshelf' || cfg.type === 'peaking') {
      setParam(node.gain, cfg.gain);
    }
  }

  if (session.satCurveType !== dsp.saturation.curveType) {
    nodes.satShaper.curve = SAT_CURVES[dsp.saturation.curveType] || SAT_CURVES.clean;
    session.satCurveType = dsp.saturation.curveType;
  }
  setParam(nodes.preSatDrive.gain, dsp.saturation.preDrive);
  setParam(nodes.satTrim.gain, dsp.saturation.postTrim);

  setParam(nodes.wowDepth.gain, dsp.tapeMod.wowDepthSec);
  setParam(nodes.flutterDepth.gain, dsp.tapeMod.flutterDepthSec);

  setParam(nodes.compressor.threshold, dsp.compressor.threshold);
  setParam(nodes.compressor.knee, dsp.compressor.knee);
  setParam(nodes.compressor.ratio, dsp.compressor.ratio);
  setParam(nodes.compressor.attack, dsp.compressor.attack);
  setParam(nodes.compressor.release, dsp.compressor.release);

  const sameGain = 0.5 + 0.5 * dsp.width;
  const crossGain = 0.5 - 0.5 * dsp.width;
  setParam(nodes.lToL.gain, sameGain);
  setParam(nodes.rToL.gain, crossGain);
  setParam(nodes.rToR.gain, sameGain);
  setParam(nodes.lToR.gain, crossGain);

  setParam(nodes.makeup.gain, dsp.makeupLinear);

  // Swap mode-specific artifact buffers cleanly when switching between Phone / Lo-Fi / Sleep
  if (session.artifactProfile !== dsp.artifacts.profile) {
    mountArtifactSources(ctx, dsp.artifacts.profile, nodes);
    session.artifactProfile = dsp.artifacts.profile;
  }
  setParam(nodes.artifactHp.frequency, safeFreq(dsp.artifacts.hpHz, sr));
  setParam(nodes.artifactLp.frequency, safeFreq(dsp.artifacts.lpHz, sr));
  setParam(nodes.hissGain.gain, dsp.artifacts.hissGain);
  setParam(nodes.crackleGain.gain, dsp.artifacts.crackleGain);
  syncStandaloneLofiYield();
}

async function startSessionUnlocked(tabId, streamId, presetId, rawParams) {
  if (sessions.has(tabId)) {
    await stopSessionUnlocked(tabId, false);
  }

  const preset = HushPresets.getPreset(presetId);
  const params = HushPresets.sanitizeParams(rawParams, preset.id);
  const initialDsp = HushPresets.computeDspConfig(params, preset.id);

  let stream = null;
  let ctx = null;
  let wowLfo = null;
  let flutterLfo = null;
  let fluxLfo = null;
  let artifactNodes = null;

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
        },
      },
      video: false,
    });

    ctx = new AudioContext({ latencyHint: 'playback' });
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    const sr = ctx.sampleRate || 48000;
    const source = ctx.createMediaStreamSource(stream);

    const filters = {};
    for (const cfg of initialDsp.filters) {
      const node = ctx.createBiquadFilter();
      node.type = cfg.type;
      node.frequency.value = safeFreq(cfg.frequency, sr);
      node.Q.value = cfg.Q;
      if (cfg.type === 'lowshelf' || cfg.type === 'peaking') {
        node.gain.value = cfg.gain;
      }
      filters[cfg.id] = node;
    }

    const tapeDelay = ctx.createDelay(0.1);
    tapeDelay.delayTime.value = 0.016;

    wowLfo = ctx.createOscillator();
    wowLfo.type = 'sine';
    wowLfo.frequency.value = 0.55;
    const wowDepth = ctx.createGain();
    wowDepth.gain.value = 0;

    flutterLfo = ctx.createOscillator();
    flutterLfo.type = 'sine';
    flutterLfo.frequency.value = 6.2;
    const flutterDepth = ctx.createGain();
    flutterDepth.gain.value = 0;

    wowLfo.connect(wowDepth);
    wowDepth.connect(tapeDelay.delayTime);
    flutterLfo.connect(flutterDepth);
    flutterDepth.connect(tapeDelay.delayTime);
    wowLfo.start();
    flutterLfo.start();

    const preSatDrive = ctx.createGain();
    const satShaper = ctx.createWaveShaper();
    satShaper.oversample = '4x';
    satShaper.curve = SAT_CURVES[initialDsp.saturation.curveType] || SAT_CURVES.clean;
    const satTrim = ctx.createGain();

    const compressor = ctx.createDynamicsCompressor();
    compressor.channelCount = 2;
    compressor.channelCountMode = 'explicit';

    const splitter = ctx.createChannelSplitter(2);
    const merger = ctx.createChannelMerger(2);
    const lToL = ctx.createGain();
    const rToL = ctx.createGain();
    const rToR = ctx.createGain();
    const lToR = ctx.createGain();

    const makeup = ctx.createGain();

    // Two-layer mode-specific procedural artifacts bus with organic 0.11 Hz Flux breathing
    const hissGain = ctx.createGain();
    hissGain.gain.value = 0;

    const crackleFluxGain = ctx.createGain();
    crackleFluxGain.gain.value = 1.0;

    fluxLfo = ctx.createOscillator();
    fluxLfo.type = 'sine';
    fluxLfo.frequency.value = 0.11;
    const fluxDepth = ctx.createGain();
    fluxDepth.gain.value = 0.18;
    fluxLfo.connect(fluxDepth);
    fluxDepth.connect(crackleFluxGain.gain);
    fluxLfo.start();

    const crackleGain = ctx.createGain();
    crackleGain.gain.value = 0;

    const artifactHp = ctx.createBiquadFilter();
    artifactHp.type = 'highpass';
    artifactHp.frequency.value = safeFreq(initialDsp.artifacts.hpHz, sr);
    artifactHp.Q.value = -3.0103;

    const artifactLp = ctx.createBiquadFilter();
    artifactLp.type = 'lowpass';
    artifactLp.frequency.value = safeFreq(initialDsp.artifacts.lpHz, sr);
    artifactLp.Q.value = -3.0103;

    const safetyLimiter = ctx.createDynamicsCompressor();
    safetyLimiter.threshold.value = -1.5;
    safetyLimiter.knee.value = 4;
    safetyLimiter.ratio.value = 12;
    safetyLimiter.attack.value = 0.002;
    safetyLimiter.release.value = 0.08;

    source.connect(tapeDelay);
    tapeDelay.connect(filters.hp1);
    filters.hp1.connect(filters.hp2);
    filters.hp2.connect(filters.lowShelf);
    filters.lowShelf.connect(filters.warmBody);
    filters.warmBody.connect(filters.voiceMid);
    filters.voiceMid.connect(filters.midSculpt);
    filters.midSculpt.connect(filters.highSculpt);

    filters.highSculpt.connect(preSatDrive);
    preSatDrive.connect(satShaper);
    satShaper.connect(satTrim);

    satTrim.connect(filters.lp1);
    filters.lp1.connect(filters.lp2);
    filters.lp2.connect(filters.lp3);
    filters.lp3.connect(compressor);

    compressor.connect(splitter);

    // Feed artifacts into the stereo width matrix so Mono/Close/Stereo shapes artifacts naturally
    hissGain.connect(artifactHp);
    crackleFluxGain.connect(crackleGain);
    crackleGain.connect(artifactHp);
    artifactHp.connect(artifactLp);
    artifactLp.connect(splitter);

    splitter.connect(lToL, 0);
    splitter.connect(lToR, 0);
    splitter.connect(rToL, 1);
    splitter.connect(rToR, 1);

    lToL.connect(merger, 0, 0);
    rToL.connect(merger, 0, 0);
    lToR.connect(merger, 0, 1);
    rToR.connect(merger, 0, 1);

    merger.connect(makeup);
    makeup.connect(safetyLimiter);
    safetyLimiter.connect(ctx.destination);

    artifactNodes = {
      source,
      tapeDelay,
      wowLfo,
      wowDepth,
      flutterLfo,
      flutterDepth,
      fluxLfo,
      fluxDepth,
      filters,
      preSatDrive,
      satShaper,
      satTrim,
      compressor,
      splitter,
      merger,
      lToL,
      rToL,
      rToR,
      lToR,
      makeup,
      hissSource: null,
      crackleSource: null,
      hissGain,
      crackleFluxGain,
      crackleGain,
      artifactHp,
      artifactLp,
      safetyLimiter,
    };

    mountArtifactSources(ctx, initialDsp.artifacts.profile, artifactNodes);

    const session = {
      stream,
      ctx,
      satCurveType: initialDsp.saturation.curveType,
      artifactProfile: initialDsp.artifacts.profile,
      nodes: artifactNodes,
      presetId: preset.id,
      params,
    };

    applyParamsToSession(session, preset.id, params, true);
    sessions.set(tabId, session);
    syncStandaloneLofiYield();

    const audioTracks = stream.getAudioTracks();
    for (const track of audioTracks) {
      track.onended = () => {
        withTabLock(tabId, async () => {
          if (sessions.get(tabId) === session) {
            await stopSessionUnlocked(tabId, true);
          }
        });
      };
    }

    return {
      active: true,
      presetId: session.presetId,
      params: { ...session.params },
      activeCount: sessions.size,
      standaloneLofi: Boolean(standaloneLofi),
      keepAliveCount: getKeepAliveCount(),
    };
  } catch (err) {
    // Fail-safe cleanup: never leave a tab muted with an orphaned captured stream
    try { if (wowLfo) wowLfo.stop(); } catch (_) {}
    try { if (flutterLfo) flutterLfo.stop(); } catch (_) {}
    try { if (fluxLfo) fluxLfo.stop(); } catch (_) {}
    stopArtifactSources(artifactNodes);
    try {
      if (stream) {
        stream.getTracks().forEach((t) => {
          t.onended = null;
          t.stop();
        });
      }
    } catch (_) {}
    try { if (ctx) await ctx.close(); } catch (_) {}
    throw err;
  }
}

async function stopSessionUnlocked(tabId, notifyBackground) {
  const session = sessions.get(tabId);
  if (!session) {
    return {
      active: false,
      activeCount: sessions.size,
      standaloneLofi: Boolean(standaloneLofi),
      keepAliveCount: getKeepAliveCount(),
    };
  }
  sessions.delete(tabId);
  syncStandaloneLofiYield();

  try { session.nodes.wowLfo.stop(); } catch (_) {}
  try { session.nodes.flutterLfo.stop(); } catch (_) {}
  try { session.nodes.fluxLfo.stop(); } catch (_) {}
  stopArtifactSources(session.nodes);

  try {
    session.stream.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
  } catch (_) {}

  try {
    await session.ctx.close();
  } catch (_) {}

  if (notifyBackground) {
    chrome.runtime
      .sendMessage({
        target: 'background',
        type: 'SESSION_ENDED',
        tabId,
      })
      .catch(() => {});
  }

  return {
    active: false,
    activeCount: sessions.size,
    standaloneLofi: Boolean(standaloneLofi),
    keepAliveCount: getKeepAliveCount(),
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object' || message.target !== 'offscreen') {
    return false;
  }

  if (!isTrustedExtensionSender(sender)) {
    sendResponse({ ok: false, error: 'UNTRUSTED_SENDER' });
    return false;
  }

  (async () => {
    try {
      switch (message.type) {
        case 'START_EQ': {
          if (!isValidTabId(message.tabId)) {
            sendResponse({ ok: false, error: 'INVALID_TAB_ID' });
            return;
          }
          if (!isValidStreamId(message.streamId)) {
            sendResponse({ ok: false, error: 'INVALID_STREAM_ID' });
            return;
          }
          const result = await withTabLock(message.tabId, () =>
            startSessionUnlocked(
              message.tabId,
              message.streamId,
              message.presetId,
              message.params
            )
          );
          sendResponse({ ok: true, ...result });
          break;
        }
        case 'UPDATE_EQ': {
          if (!isValidTabId(message.tabId)) {
            sendResponse({ ok: false, error: 'INVALID_TAB_ID' });
            return;
          }
          const result = await withTabLock(message.tabId, async () => {
            const session = sessions.get(message.tabId);
            if (!session) {
              return { ok: false, error: 'NOT_ACTIVE' };
            }
            const nextPresetId = HushPresets.hasOwnPreset(message.presetId)
              ? message.presetId
              : session.presetId;
            session.presetId = nextPresetId;
            session.params = HushPresets.sanitizeParams(message.params, nextPresetId);
            applyParamsToSession(session, session.presetId, session.params, false);
            return {
              ok: true,
              active: true,
              presetId: session.presetId,
              params: { ...session.params },
              activeCount: sessions.size,
              standaloneLofi: Boolean(standaloneLofi),
              keepAliveCount: getKeepAliveCount(),
            };
          });
          sendResponse(result);
          break;
        }
        case 'STOP_EQ': {
          if (!isValidTabId(message.tabId)) {
            sendResponse({ ok: false, error: 'INVALID_TAB_ID' });
            return;
          }
          const result = await withTabLock(message.tabId, () =>
            stopSessionUnlocked(message.tabId, false)
          );
          sendResponse({ ok: true, ...result });
          break;
        }
        case 'SET_STANDALONE_LOFI': {
          const wantEnabled = Boolean(message.enabled);
          const result = await withStandaloneLock(() =>
            wantEnabled ? startStandaloneLofiUnlocked() : stopStandaloneLofiUnlocked()
          );
          sendResponse({ ok: true, ...result });
          break;
        }
        case 'GET_TAB_STATE': {
          if (!isValidTabId(message.tabId)) {
            sendResponse({ ok: false, error: 'INVALID_TAB_ID' });
            return;
          }
          const session = sessions.get(message.tabId);
          if (!session) {
            sendResponse({
              ok: true,
              active: false,
              activeCount: sessions.size,
              standaloneLofi: Boolean(standaloneLofi),
              keepAliveCount: getKeepAliveCount(),
            });
          } else {
            sendResponse({
              ok: true,
              active: true,
              presetId: session.presetId,
              params: { ...session.params },
              activeCount: sessions.size,
              standaloneLofi: Boolean(standaloneLofi),
              keepAliveCount: getKeepAliveCount(),
            });
          }
          break;
        }
        default:
          sendResponse({ ok: false, error: 'UNKNOWN_COMMAND' });
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: err && err.message ? err.message : String(err),
        keepAliveCount: getKeepAliveCount(),
      });
    }
  })();

  return true;
});
