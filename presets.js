// Shared presets, parameter clamping, and exact W3C Web Audio filter math
// used by both offscreen.js (real-time DSP) and popup.js (live EQ curve scope).

(function (root) {
  'use strict';

  // Exact W3C Web Audio Q values (in dB) for maximally flat Butterworth cascades:
  // 2nd-order (12 dB/oct): Q = 0.7071
  // 4th-order (24 dB/oct): Q1 = 0.5412, Q2 = 1.3066
  // 6th-order (36 dB/oct): Q1 = 0.5176, Q2 = 0.7071, Q3 = 1.9319
  const Q_BUTTER_2 = 20 * Math.log10(Math.SQRT1_2); // -3.0103 dB
  const Q_BUTTER_4_A = 20 * Math.log10(0.5411961);  // -5.3329 dB
  const Q_BUTTER_4_B = 20 * Math.log10(1.3065630);  // +2.3226 dB
  const Q_BUTTER_6_A = 20 * Math.log10(0.5176381);  // -5.7195 dB
  const Q_BUTTER_6_B = Q_BUTTER_2;                  // -3.0103 dB
  const Q_BUTTER_6_C = 20 * Math.log10(1.9318517);  // +5.7195 dB

  const PRESETS = {
    'vintage-phone': {
      id: 'vintage-phone',
      name: 'Vintage Phone',
      mode: 'vintage',
      blurb: '250 Hz–3.4 kHz handset warmth with soft squeeze',
      params: {
        softness: 66,
        bass: 0,
        voice: 2.0,
        stereo: 0,
        lineWarmth: false,
      },
    },
    'sleep-asmr': {
      id: 'sleep-asmr',
      name: 'Sleep ASMR',
      mode: 'sleep',
      blurb: 'ISO 226 warmth, ear relief & anti-startle calm',
      params: {
        softness: 58,
        bass: 2.5,
        voice: 0.5,
        stereo: 100,
        lineWarmth: false,
      },
    },
    'lofi-night': {
      id: 'lofi-night',
      name: 'Lo-Fi Night',
      mode: 'lofi',
      blurb: 'Cassette head bump, tape warmth & soft drift',
      params: {
        softness: 72,
        bass: 3.0,
        voice: -0.5,
        stereo: 80,
        lineWarmth: false,
      },
    },
  };

  const PRESET_ORDER = Object.freeze(['vintage-phone', 'sleep-asmr', 'lofi-night']);
  const DEFAULT_PRESET_ID = 'vintage-phone';

  const LIMITS = Object.freeze({
    softness: Object.freeze({ min: 0, max: 100, step: 1 }),
    bass: Object.freeze({ min: -6, max: 6, step: 0.5 }),
    voice: Object.freeze({ min: -4, max: 6, step: 0.5 }),
    stereo: Object.freeze({ min: 0, max: 100, step: 1 }),
  });

  // Freeze all preset definitions so untrusted callers cannot mutate defaults
  for (const key of Object.keys(PRESETS)) {
    Object.freeze(PRESETS[key].params);
    Object.freeze(PRESETS[key]);
  }
  Object.freeze(PRESETS);

  function hasOwnPreset(presetId) {
    return typeof presetId === 'string' && Object.prototype.hasOwnProperty.call(PRESETS, presetId);
  }

  function clamp(val, min, max, fallback) {
    const fb = Number.isFinite(fallback) ? Math.min(max, Math.max(min, fallback)) : min;
    if (
      val === null ||
      val === undefined ||
      val === '' ||
      typeof val === 'boolean' ||
      typeof val === 'symbol' ||
      typeof val === 'object'
    ) {
      return fb;
    }
    const n = Number(val);
    if (!Number.isFinite(n)) return fb;
    return Math.min(max, Math.max(min, n));
  }

  function getPreset(presetId) {
    return hasOwnPreset(presetId) ? PRESETS[presetId] : PRESETS[DEFAULT_PRESET_ID];
  }

  function sanitizeParams(raw, fallbackId) {
    const base = getPreset(fallbackId).params;
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : base;
    return {
      softness: clamp(
        Object.prototype.hasOwnProperty.call(src, 'softness') ? src.softness : base.softness,
        LIMITS.softness.min,
        LIMITS.softness.max,
        base.softness
      ),
      bass: clamp(
        Object.prototype.hasOwnProperty.call(src, 'bass') ? src.bass : base.bass,
        LIMITS.bass.min,
        LIMITS.bass.max,
        base.bass
      ),
      voice: clamp(
        Object.prototype.hasOwnProperty.call(src, 'voice') ? src.voice : base.voice,
        LIMITS.voice.min,
        LIMITS.voice.max,
        base.voice
      ),
      stereo: clamp(
        Object.prototype.hasOwnProperty.call(src, 'stereo') ? src.stereo : base.stereo,
        LIMITS.stereo.min,
        LIMITS.stereo.max,
        base.stereo
      ),
      lineWarmth: Boolean(
        Object.prototype.hasOwnProperty.call(src, 'lineWarmth') ? src.lineWarmth : base.lineWarmth
      ),
    };
  }

  function paramsMatchPreset(params, presetId) {
    if (!hasOwnPreset(presetId) || !params || typeof params !== 'object') return false;
    const p = PRESETS[presetId];
    return (
      Math.abs(params.softness - p.params.softness) < 0.05 &&
      Math.abs(params.bass - p.params.bass) < 0.05 &&
      Math.abs(params.voice - p.params.voice) < 0.05 &&
      Math.abs(params.stereo - p.params.stereo) < 0.05 &&
      Boolean(params.lineWarmth) === Boolean(p.params.lineWarmth)
    );
  }

  // Translates preset mode + user controls into exact BiquadFilter, saturation,
  // tape wow/flutter, compression, stereo width, and tailored quiet-pause bed.
  function computeDspConfig(rawParams, presetId) {
    const preset = getPreset(presetId);
    const mode = preset.mode;
    const p = sanitizeParams(rawParams, preset.id);
    const width = p.stereo / 100;

    // -------------------------------------------------------------------------
    // MODE 1: VINTAGE PHONE (PSTN Landline / Bluetooth HFP CVSD 8 kHz)
    // -------------------------------------------------------------------------
    if (mode === 'vintage') {
      const hpfHz = 245 * Math.pow(p.bass >= 0 ? 130 / 245 : 355 / 245, Math.abs(p.bass) / 6);
      const lpfHz = 7200 * Math.pow(2250 / 7200, Math.pow(p.softness / 100, 0.88));
      const lowShelfGain = p.bass > 0 ? p.bass * 0.55 : p.bass * 0.35;
      const warmBodyGain = 2.6 + (p.softness / 100) * 0.7;
      const makeupDb = clamp(
        2.6 - 0.25 * Math.max(0, p.voice) - 0.2 * Math.max(0, p.bass) + (p.softness / 100) * 0.9,
        0.5,
        4.5
      );

      return {
        mode,
        filters: [
          { id: 'hp1', type: 'highpass', frequency: hpfHz, Q: Q_BUTTER_4_A, gain: 0 },
          { id: 'hp2', type: 'highpass', frequency: hpfHz, Q: Q_BUTTER_4_B, gain: 0 },
          { id: 'lowShelf', type: 'lowshelf', frequency: 260, Q: 0.707, gain: lowShelfGain },
          { id: 'warmBody', type: 'peaking', frequency: 500, Q: 0.85, gain: warmBodyGain },
          { id: 'voiceMid', type: 'peaking', frequency: 1150, Q: 0.9, gain: p.voice },
          { id: 'midSculpt', type: 'peaking', frequency: 2350, Q: 1.4, gain: -2.6 },
          { id: 'highSculpt', type: 'peaking', frequency: 6500, Q: 1.3, gain: 0 },
          { id: 'lp1', type: 'lowpass', frequency: lpfHz, Q: Q_BUTTER_6_A, gain: 0 },
          { id: 'lp2', type: 'lowpass', frequency: lpfHz, Q: Q_BUTTER_6_B, gain: 0 },
          { id: 'lp3', type: 'lowpass', frequency: lpfHz, Q: Q_BUTTER_6_C, gain: 0 },
        ],
        saturation: p.lineWarmth
          ? { curveType: 'vintage_artifacts', preDrive: 1.52, postTrim: 0.77 }
          : { curveType: 'vintage', preDrive: 1.48, postTrim: 0.78 },
        tapeMod: { wowDepthSec: 0, flutterDepthSec: 0 },
        compressor: { threshold: -26, knee: 18, ratio: 4.8, attack: 0.006, release: 0.14 },
        width,
        makeupDb,
        makeupLinear: Math.pow(10, makeupDb / 20),
        artifacts: {
          enabled: p.lineWarmth,
          profile: 'vintage',
          hissGain: p.lineWarmth ? 0.052 : 0,
          crackleGain: p.lineWarmth ? 0.038 : 0,
          hpHz: 330,
          lpHz: 2650,
        },
      };
    }

    // -------------------------------------------------------------------------
    // MODE 2: SLEEP ASMR (Psychoacoustic Sleep Stability & Binaural Whisper)
    // - ISO 226 quiet-listening low-end warmth (140 Hz shelf + 280 Hz delta blanket)
    // - Ear-canal arousal-zone relief notch (-3.2 dB @ 3.2 kHz) prevents micro-arousals
    // - Targeted whisper sibilance tamer (6.5 kHz) + 24 dB/oct silky high-end melt
    // - 100% pure linear stage (zero distortion) preserves binaural phase cues
    // - Velvety soft-knee Night-Mode compressor catches startling volume jumps
    // - Sleep pink-air bed (60–1800 Hz, completely below arousal band) when Warm line is on
    // -------------------------------------------------------------------------
    if (mode === 'sleep') {
      const hpfHz = p.bass < -1 ? 32 * Math.pow(110 / 32, (-1 - p.bass) / 5) : 32;
      // 24 dB/oct silky LPF: 0% -> 16 kHz, 58% (default) -> ~6.0 kHz, 100% -> 2.8 kHz
      const lpfHz = 16000 * Math.pow(2800 / 16000, p.softness / 100);
      // Ear-canal occlusion resonance relief scales smoothly with Softness (-1.2 dB to -4.2 dB)
      const arousalReliefDb = -(1.2 + (p.softness / 100) * 3.0);
      // Whisper sibilance ("s", "sh", lip click) control at 6.5 kHz
      const sibilanceDb = -(p.softness / 100) * 6.5;
      // Delta-sleep low-mid warmth (50-500 Hz relaxation band)
      const deltaBlanketDb = 1.4 + (p.softness / 100) * 0.9;

      const makeupDb = clamp(
        1.2 - 0.3 * Math.max(0, p.bass) - 0.25 * Math.max(0, p.voice) + (p.softness / 100) * 1.1,
        -2.0,
        3.0
      );

      return {
        mode,
        filters: [
          { id: 'hp1', type: 'highpass', frequency: hpfHz, Q: Q_BUTTER_2, gain: 0 },
          { id: 'hp2', type: 'highpass', frequency: 14, Q: Q_BUTTER_2, gain: 0 },
          { id: 'lowShelf', type: 'lowshelf', frequency: 140, Q: 0.707, gain: p.bass },
          { id: 'warmBody', type: 'peaking', frequency: 280, Q: 0.65, gain: deltaBlanketDb },
          { id: 'voiceMid', type: 'peaking', frequency: 1050, Q: 0.8, gain: p.voice },
          { id: 'midSculpt', type: 'peaking', frequency: 3200, Q: 1.1, gain: arousalReliefDb },
          { id: 'highSculpt', type: 'peaking', frequency: 6500, Q: 1.35, gain: sibilanceDb },
          { id: 'lp1', type: 'lowpass', frequency: lpfHz, Q: Q_BUTTER_4_A, gain: 0 },
          { id: 'lp2', type: 'lowpass', frequency: lpfHz, Q: Q_BUTTER_4_B, gain: 0 },
          { id: 'lp3', type: 'lowpass', frequency: 21500, Q: Q_BUTTER_2, gain: 0 },
        ],
        saturation: { curveType: 'clean', preDrive: 1.0, postTrim: 1.0 },
        tapeMod: { wowDepthSec: 0, flutterDepthSec: 0 },
        compressor: { threshold: -22, knee: 24, ratio: 3.2, attack: 0.014, release: 0.24 },
        width,
        makeupDb,
        makeupLinear: Math.pow(10, makeupDb / 20),
        artifacts: {
          enabled: p.lineWarmth,
          profile: 'sleep',
          hissGain: p.lineWarmth ? 0.048 : 0,
          crackleGain: p.lineWarmth ? 0.022 : 0,
          hpHz: 65,
          lpHz: 1750,
        },
      };
    }

    // -------------------------------------------------------------------------
    // MODE 3: LO-FI NIGHT (1.875 ips Type-I Ferric Cassette Deck Physics)
    // - 24 dB/oct sub-rumble tightness (46 Hz) keeps tape saturation clean
    // - Classic playback-head wavelength "head bump" (+3.4 dB @ 95 Hz)
    // - Warm ferric analog saturation (4x oversampled) BEFORE gap-loss LPF
    // - 24 dB/oct magnetic gap-loss roll-off (72% -> ~4.4 kHz) + 3.6 kHz ear-ease dip
    // - Authentic mechanical Wow (0.55 Hz, ~+-2.5 cents) & Flutter (6.2 Hz, ~+-3 cents)
    // - Warm tape glue compressor (3.4:1 @ -20 dB) + ferric tape hiss bed when Warm line is on
    // -------------------------------------------------------------------------
    const subCutHz = p.bass < 0 ? 46 * Math.pow(120 / 46, -p.bass / 6) : 46;
    const headBumpDb = clamp(2.0 + p.bass * 0.65, -2.5, 6.0);
    const lowShelfDb = p.bass * 0.35;
    // 24 dB/oct gap-loss LPF: 0% -> 13 kHz (clean reel), 72% (default) -> ~4.3 kHz, 100% -> 2.3 kHz
    const gapLossHz = 13000 * Math.pow(2300 / 13000, p.softness / 100);
    // Subtle mechanical pitch drift scales gently with Softness (0.15% WRMS textbook cassette spec)
    const modScale = (0.55 + (p.softness / 100) * 0.65) * (p.lineWarmth ? 1.15 : 1.0);
    const makeupDb = clamp(
      1.1 - 0.3 * Math.max(0, p.bass) - 0.25 * Math.max(0, p.voice) + (p.softness / 100) * 1.1,
      -2.0,
      3.0
    );

    return {
      mode: 'lofi',
      filters: [
        { id: 'hp1', type: 'highpass', frequency: subCutHz, Q: Q_BUTTER_4_A, gain: 0 },
        { id: 'hp2', type: 'highpass', frequency: subCutHz, Q: Q_BUTTER_4_B, gain: 0 },
        { id: 'lowShelf', type: 'lowshelf', frequency: 170, Q: 0.707, gain: lowShelfDb },
        { id: 'warmBody', type: 'peaking', frequency: 95, Q: 1.05, gain: headBumpDb },
        { id: 'voiceMid', type: 'peaking', frequency: 950, Q: 0.85, gain: p.voice },
        { id: 'midSculpt', type: 'peaking', frequency: 3600, Q: 1.15, gain: -2.0 },
        { id: 'highSculpt', type: 'peaking', frequency: 6200, Q: 1.25, gain: -(p.softness / 100) * 3.5 },
        { id: 'lp1', type: 'lowpass', frequency: gapLossHz, Q: Q_BUTTER_4_A, gain: 0 },
        { id: 'lp2', type: 'lowpass', frequency: gapLossHz, Q: Q_BUTTER_4_B, gain: 0 },
        { id: 'lp3', type: 'lowpass', frequency: 21500, Q: Q_BUTTER_2, gain: 0 },
      ],
      saturation: { curveType: 'tape', preDrive: 1.32, postTrim: 0.83 },
      tapeMod: {
        wowDepthSec: 0.0004 * modScale,
        flutterDepthSec: 0.000042 * modScale,
      },
      compressor: { threshold: -20, knee: 16, ratio: 3.4, attack: 0.012, release: 0.16 },
      width,
      makeupDb,
      makeupLinear: Math.pow(10, makeupDb / 20),
      artifacts: {
        enabled: p.lineWarmth,
        profile: 'lofi',
        hissGain: p.lineWarmth ? 0.046 : 0,
        crackleGain: p.lineWarmth ? 0.036 : 0,
        hpHz: 220,
        lpHz: 3900,
      },
    };
  }

  // Exact W3C Web Audio API BiquadFilterNode magnitude (dB) at frequency f.
  function biquadMagDb(filter, freqHz, sampleRate) {
    const fs = sampleRate || 48000;
    const f0 = Math.min(Math.max(filter.frequency, 10), fs * 0.49);
    const w0 = (2 * Math.PI * f0) / fs;
    const cosW0 = Math.cos(w0);
    const sinW0 = Math.sin(w0);
    const A = Math.pow(10, (filter.gain || 0) / 40);

    let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;

    switch (filter.type) {
      case 'lowpass': {
        const alphaQ = sinW0 / (2 * Math.pow(10, (filter.Q ?? 0) / 20));
        b0 = (1 - cosW0) / 2;
        b1 = 1 - cosW0;
        b2 = (1 - cosW0) / 2;
        a0 = 1 + alphaQ;
        a1 = -2 * cosW0;
        a2 = 1 - alphaQ;
        break;
      }
      case 'highpass': {
        const alphaQ = sinW0 / (2 * Math.pow(10, (filter.Q ?? 0) / 20));
        b0 = (1 + cosW0) / 2;
        b1 = -(1 + cosW0);
        b2 = (1 + cosW0) / 2;
        a0 = 1 + alphaQ;
        a1 = -2 * cosW0;
        a2 = 1 - alphaQ;
        break;
      }
      case 'peaking': {
        const Q = Math.max(filter.Q || 0.707, 0.001);
        const alpha = sinW0 / (2 * Q);
        b0 = 1 + alpha * A;
        b1 = -2 * cosW0;
        b2 = 1 - alpha * A;
        a0 = 1 + alpha / A;
        a1 = -2 * cosW0;
        a2 = 1 - alpha / A;
        break;
      }
      case 'lowshelf': {
        const twoSqrtAAlpha = 2 * Math.sqrt(A) * (sinW0 / 2) * Math.sqrt(2);
        b0 = A * ((A + 1) - (A - 1) * cosW0 + twoSqrtAAlpha);
        b1 = 2 * A * ((A - 1) - (A + 1) * cosW0);
        b2 = A * ((A + 1) - (A - 1) * cosW0 - twoSqrtAAlpha);
        a0 = (A + 1) + (A - 1) * cosW0 + twoSqrtAAlpha;
        a1 = -2 * ((A - 1) + (A + 1) * cosW0);
        a2 = (A + 1) + (A - 1) * cosW0 - twoSqrtAAlpha;
        break;
      }
      default:
        return 0;
    }

    const w = (2 * Math.PI * freqHz) / fs;
    const cw = Math.cos(w);
    const sw = Math.sin(w);
    const c2w = Math.cos(2 * w);
    const s2w = Math.sin(2 * w);

    const numRe = b0 + b1 * cw + b2 * c2w;
    const numIm = -b1 * sw - b2 * s2w;
    const denRe = a0 + a1 * cw + a2 * c2w;
    const denIm = -a1 * sw - a2 * s2w;

    const magSq = (numRe * numRe + numIm * numIm) / Math.max(denRe * denRe + denIm * denIm, 1e-20);
    return 10 * Math.log10(Math.max(magSq, 1e-12));
  }

  function evaluateTotalResponseDb(rawParams, freqHz, presetId) {
    const dsp = computeDspConfig(rawParams, presetId);
    let total = 0;
    for (const f of dsp.filters) {
      total += biquadMagDb(f, freqHz);
    }
    return total;
  }

  root.HushPresets = Object.freeze({
    PRESETS,
    PRESET_ORDER,
    DEFAULT_PRESET_ID,
    LIMITS,
    hasOwnPreset,
    getPreset,
    sanitizeParams,
    paramsMatchPreset,
    computeDspConfig,
    evaluateTotalResponseDb,
  });
})(typeof globalThis !== 'undefined' ? globalThis : self);
