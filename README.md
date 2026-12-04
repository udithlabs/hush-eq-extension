# Hush — Warm Tab EQ

A lightweight, warm-toned browser equalizer designed for late-night ASMR, voices, and cozy listening on Bluetooth earbuds without losing clean stereo.

## Presets

- **Vintage Phone** — Authentic 250 Hz–3.4 kHz PSTN / Bluetooth HFP brickwall filter (`24/36 dB/oct`), carbon-mic analog saturation, intimate vocal squeeze, and Mono default.
- **Sleep ASMR** — Scientifically tuned for sleep stability: ISO 226 low-volume warmth (`140–280 Hz`), a `3.2 kHz` ear-canal arousal-zone relief notch, `6.5 kHz` whisper sibilance control, velvety `24 dB/oct` high roll-off, pure linear binaural stereo, and soft-knee anti-startle compression.
- **Lo-Fi Night** — Modeled on 1.875 ips Type-I ferric cassette physics: `46 Hz` sub-cut + `95 Hz` playback head bump, asymmetric ferric tape saturation, `24 dB/oct` magnetic gap-loss roll-off, subtle dual-LFO mechanical wow & flutter (`~0.15%` WRMS), and warm tape glue compression.

## Features

- **Arctic Bloom Light & Dark Mode** — Toggle between luminous frosted Arctic Bloom (daylight) and low-glare Midnight Aurora (late-night) with the Sun/Moon button in the header.
- **Mode-Specific Analog Artifacts (`Off` / `On`)** — Toggle subtle, studio-balanced background atmosphere tailored to your active preset:
  - **Phone artifacts** (`Vintage Phone`) — Band-limited copper-line thermal hiss, faint 60/120/180 Hz trunk hum, Poisson carbon-granule micro-crackles, and gentle $\mu$-law companding texture.
  - **Lo-Fi artifacts** (`Lo-Fi Night`) — Ferric cassette tape hiss, binaural vinyl groove surface crackle, warm dust thumps, and slightly enhanced tape drift.
  - **Sleep rain air** (`Sleep ASMR`) — Soothing `-3 dB/oct` pink sleep air with ultra-soft distant raindrop velvet kept completely below the `2–6 kHz` arousal zone.
- **Standalone Lo-Fi Crackle Layer (`Lo-Fi crackle only`)** — Independent background layer that plays warm ferric tape hiss and binaural vinyl crackle even while Hush EQ is turned **Off** (zero tab capture or audio filtering), and automatically yields if `Lo-Fi Night` with artifacts is already active so noise never double-stacks.
- **Simple Controls** — **Softness** (rolls off harsh highs and sibilance), **Bass** (warmth or rumble trim), **Voice** (whispers/vocals forward), and **Soundstage** (`Mono` / `Close` / `Stereo` quick picks + smooth slider).

Double-click any slider to reset just that control to the preset's default.

## Install in Chrome, Edge, or Brave

1. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this folder (`hush-eq-extension`).
4. Pin **Hush** to your toolbar, open YouTube (or any audio tab), and click the icon.

## Privacy & Security

- **Zero network access**: Enforced at the browser level via Manifest V3 CSP (`connect-src 'none'`, `default-src 'self'`). No analytics, telemetry, external fonts, or outbound requests.
- **No browsing history or URLs**: Uses minimal permissions (`activeTab`, `tabCapture`, `offscreen`, `storage`) with zero host permissions and zero injected content scripts. Tab URLs are never stored, logged, or passed to background workers.
- **Real-time audio only**: Tab audio streams purely in memory through Web Audio API nodes to your speakers and is never recorded or written to disk. Capture stops immediately when turned Off or when the tab closes.
- **Local-only preferences**: Only your Light/Dark theme and EQ slider tweaks are saved locally in `chrome.storage.local` (never synced to the cloud).
