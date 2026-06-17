// Audio analysis: decode an uploaded file, tap it with an AnalyserNode while it
// plays, and per frame derive a 12-bin chromagram, overall energy, an onset
// flag, and a best-fit chord via triad template matching.

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

// Chord templates (relative semitones from the root).
const TEMPLATES = [
  { suffix: 'maj', notes: [0, 4, 7] },
  { suffix: 'min', notes: [0, 3, 7] },
];

function rms(arr) {
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i] * arr[i];
  return Math.sqrt(s / arr.length);
}

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.analyser = null;
    this.source = null;
    this.buffer = null;
    this.freq = null;          // Float32Array of dB magnitudes
    this.sampleRate = 44100;
    this.startTime = 0;
    this.pauseOffset = 0;
    this.isPlaying = false;
    this.duration = 0;

    // onset tracking
    this._energyHistory = [];
    this._lastOnset = 0;

    this.onEnded = null;
  }

  // Must be called synchronously inside a user gesture (tap/click) BEFORE any
  // await — iOS Safari only lets you create/resume an AudioContext then.
  unlock() {
    if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  }

  async load(file) {
    this.unlock();
    this._stopSource();          // stop any track already playing
    this.isPlaying = false;
    const arrayBuffer = await file.arrayBuffer();
    this.buffer = await this.ctx.decodeAudioData(arrayBuffer);
    this.sampleRate = this.ctx.sampleRate;
    this.duration = this.buffer.duration;
    this.pauseOffset = 0;
    this._energyHistory = [];
    if (this._prevMag) this._prevMag.fill(0);
    this._maxes = {};
  }

  // Build the analyser graph once per context (the BufferSource is the only
  // node recreated per playback, since sources are one-shot).
  _ensureGraph() {
    if (this.analyser) return;
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 16384;            // ~2.7 Hz bins at 44.1k -> good low-note resolution
    this.analyser.smoothingTimeConstant = 0.6;
    this.freq = new Float32Array(this.analyser.frequencyBinCount);
    this._prevMag = new Float32Array(this.analyser.frequencyBinCount);  // for spectral flux
    this.tMix = new Float32Array(this.analyser.fftSize);                // time-domain waveform
    this._maxes = {};                                                  // adaptive normalisers
    this.analyser.connect(this.ctx.destination);
  }

  // Stop and discard the current source. Crucially, clear its onended FIRST so a
  // stale "natural end" callback can't fire after we've moved on (the bug behind
  // seek doubling playback / pause not stopping).
  _stopSource() {
    if (!this.source) return;
    this.source.onended = null;
    try { this.source.stop(); } catch (e) { /* already stopped */ }
    try { this.source.disconnect(); } catch (e) { /* already gone */ }
    this.source = null;
  }

  // Normalise a value to [0,1] against an adaptive running peak (slow decay), so
  // each stream responds to its own dynamics regardless of absolute units.
  _norm(key, value) {
    const prev = this._maxes[key] || 1e-5;
    const m = Math.max(value, prev * 0.997);
    this._maxes[key] = m;
    return m > 1e-5 ? Math.min(1, value / m) : 0;
  }

  play() {
    if (!this.buffer || this.isPlaying) return;
    if (this.ctx.state === 'suspended') this.ctx.resume();
    this._ensureGraph();
    this._stopSource();                       // guard against any orphan source
    const src = this.ctx.createBufferSource();
    src.buffer = this.buffer;
    src.connect(this.analyser);
    src.onended = () => {
      if (this.source !== src) return;        // superseded by a stop/seek -> ignore
      this.source = null;
      this.isPlaying = false;
      this.pauseOffset = 0;
      if (this.onEnded) this.onEnded();
    };
    const offset = this.pauseOffset % this.duration;
    this.source = src;
    src.start(0, offset);
    this.startTime = this.ctx.currentTime - offset;
    this.isPlaying = true;
  }

  pause() {
    if (!this.isPlaying) return;
    this.pauseOffset = this.ctx.currentTime - this.startTime;
    this._stopSource();
    this.isPlaying = false;
  }

  toggle() {
    if (this.isPlaying) this.pause();
    else this.play();
  }

  // Move the playhead. If currently playing, restart cleanly from the new
  // position; if paused, just remember the offset.
  seekTo(seconds) {
    this.pauseOffset = Math.max(0, Math.min(seconds, this.duration || 0));
    if (this.isPlaying) {
      this._stopSource();
      this.isPlaying = false;
      this.play();
    }
  }

  get currentTime() {
    if (this.isPlaying) return this.ctx.currentTime - this.startTime;
    return this.pauseOffset;
  }

  // Returns { chroma:[12], energy, onset, chord:{name,rootPc,quality,confidence}|null }
  analyze() {
    const empty = {
      chroma: new Array(12).fill(0), energy: 0, onset: false, chord: null,
      level: 0, bands: { kick: 0, snare: 0, hihat: 0 },
    };
    if (!this.isPlaying || !this.analyser) return empty;

    this.analyser.getFloatFrequencyData(this.freq);
    const N = this.analyser.fftSize;
    const sr = this.sampleRate;
    const binHz = sr / N;

    const chroma = new Array(12).fill(0);
    let energy = 0;
    const minBin = Math.max(1, Math.floor(55 / binHz));     // ~A1
    const maxBin = Math.min(this.freq.length - 1, Math.floor(4500 / binHz));

    for (let i = minBin; i <= maxBin; i++) {
      const db = this.freq[i];
      if (db < -80) continue;                                // ignore noise floor
      const amp = Math.pow(10, db / 20);                     // dB -> linear amplitude
      const f = i * binHz;
      const midi = 69 + 12 * Math.log2(f / 440);
      const pc = ((Math.round(midi) % 12) + 12) % 12;
      // weight lower octaves a touch less so bass doesn't dominate the chroma
      const w = 1 / (1 + Math.max(0, (220 - f) / 220));
      chroma[pc] += amp * w;
      energy += amp;
    }

    // normalise chroma to its own peak
    let maxC = 0;
    for (let p = 0; p < 12; p++) maxC = Math.max(maxC, chroma[p]);
    if (maxC > 0) for (let p = 0; p < 12; p++) chroma[p] /= maxC;

    // onset detection on a smoothed energy envelope
    const onset = this._detectOnset(energy);

    const chord = this._detectChord(chroma, energy);

    // --- waveform volume (the "sound wave" level) + per-band drum transients ---
    this.analyser.getFloatTimeDomainData(this.tMix);
    const level = this._norm('level', rms(this.tMix));

    // Spectral flux split into frequency bands: kick (low), snare (mid crack),
    // hi-hat (high). A positive jump in a band's magnitude == a transient hit.
    let kick = 0, snare = 0, hihat = 0;
    const fluxHi = Math.min(this.freq.length - 1, Math.floor(14000 / binHz));
    for (let i = 1; i <= fluxHi; i++) {
      const db = this.freq[i];
      const m = db < -90 ? 0 : Math.pow(10, db / 20);
      const d = m - this._prevMag[i];
      this._prevMag[i] = m;
      if (d <= 0) continue;
      const f = i * binHz;
      if (f < 120) kick += d;
      else if (f >= 1500 && f < 6000) snare += d;
      else if (f >= 7000) hihat += d;
    }
    const bands = {
      kick: this._norm('kick', kick),
      snare: this._norm('snare', snare),
      hihat: this._norm('hihat', hihat),
    };

    return { chroma, energy, onset, chord, level, bands };
  }

  _detectOnset(energy) {
    const hist = this._energyHistory;
    hist.push(energy);
    if (hist.length > 43) hist.shift();                      // ~0.7s at 60fps
    if (hist.length < 8) return false;
    let avg = 0;
    for (const e of hist) avg += e;
    avg /= hist.length;
    const now = performance.now();
    const isPeak = energy > avg * 1.45 && energy > 0.001 && (now - this._lastOnset) > 90;
    if (isPeak) this._lastOnset = now;
    return isPeak;
  }

  _detectChord(chroma, energy) {
    if (energy < 0.0008) return null;
    let best = null;
    let bestScore = -Infinity;
    for (let root = 0; root < 12; root++) {
      for (const tpl of TEMPLATES) {
        let inSum = 0, outSum = 0;
        const inSet = new Set(tpl.notes.map((t) => (root + t) % 12));
        for (let p = 0; p < 12; p++) {
          if (inSet.has(p)) inSum += chroma[p];
          else outSum += chroma[p];
        }
        // reward the triad tones, penalise everything else
        const score = inSum / tpl.notes.length - 0.45 * (outSum / 9);
        if (score > bestScore) {
          bestScore = score;
          best = { rootPc: root, quality: tpl.suffix };
        }
      }
    }
    if (!best) return null;
    const confidence = Math.max(0, Math.min(1, bestScore));
    if (confidence < 0.18) return null;
    return {
      name: `${NOTE_NAMES[best.rootPc]} ${best.quality}`,
      rootPc: best.rootPc,
      quality: best.quality,
      confidence,
    };
  }
}
