import { FluidSim } from './fluid.js';
import { AudioEngine, NOTE_NAMES } from './audio.js';

// pitch class -> hue around the circle of fifths, so harmonically related notes
// get neighbouring hues (a smoother palette).
const CIRCLE_OF_FIFTHS = [0, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10, 5];
const PC_TO_HUE = new Array(12);
CIRCLE_OF_FIFTHS.forEach((pc, idx) => { PC_TO_HUE[pc] = idx / 12; });

function hsvToRgb(h, s, v) {
  const i = Math.floor(h * 6);
  const f = h * 6 - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);
  switch (i % 6) {
    case 0: return [v, t, p];
    case 1: return [q, v, p];
    case 2: return [p, v, t];
    case 3: return [p, q, v];
    case 4: return [t, p, v];
    default: return [v, p, q];
  }
}

// The dye field stores light absorption, so a desired paint colour C maps to
// absorption (1 - C) * intensity. Colour comes from the note's pitch class
// (the original circle-of-fifths palette).
function paintAbsorption(pc, intensity) {
  const [r, g, b] = hsvToRgb(PC_TO_HUE[pc], 0.72, 0.95);
  return [(1 - r) * intensity, (1 - g) * intensity, (1 - b) * intensity];
}

// Golden-angle ("phyllotaxis"/Vogel spiral) placement: each successive bloom
// lands at the next point of the spiral, so blooms scatter across the canvas
// evenly and organically instead of clustering or repeating.
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));   // ~137.5 degrees
let splatN = 0;
function goldenPoint() {
  const i = splatN++;
  const N = 72;                       // points before the radius pattern recycles
  const k = i % N;
  const r = Math.sqrt((k + 0.5) / N) * 0.42;   // fills the disc evenly, stays on-screen
  const ang = i * GOLDEN_ANGLE;
  return { x: 0.5 + Math.cos(ang) * r, y: 0.5 + Math.sin(ang) * r, ang };
}

// The original (1st-version) placement: 12 fixed anchors on a ring, one per
// pitch class, ordered by the circle of fifths.
function ringPoint(pc, aspect) {
  const idx = CIRCLE_OF_FIFTHS.indexOf(pc);
  const angle = (idx / 12) * Math.PI * 2 - Math.PI / 2;
  const radius = 0.34;
  return { x: 0.5 + (Math.cos(angle) * radius) / aspect, y: 0.5 + Math.sin(angle) * radius, ang: angle };
}

// Presets. Both share the same watercolor rendering; they differ only in where
// the per-note splats land (and where the onset bloom appears). They auto-swap
// every SWITCH_MS so the piece alternates between the two layouts.
const PRESETS = [
  { name: 'spiral', point: (pc, aspect) => goldenPoint(),        onset: () => goldenPoint() },
  { name: 'ring',   point: (pc, aspect) => ringPoint(pc, aspect), onset: () => ({ x: 0.5, y: 0.5, ang: 0 }) },
];
const SWITCH_MS = 15000;
let presetIndex = 0;
let lastSwitch = performance.now();

const canvas = document.getElementById('stage');
const fileInput = document.getElementById('file');
const playBtn = document.getElementById('play');
const resetBtn = document.getElementById('reset');
const seek = document.getElementById('seek');
const chordLabel = document.getElementById('chord');
const notesLabel = document.getElementById('notes');
const timeLabel = document.getElementById('time');
const dropHint = document.getElementById('hint');
const fileName = document.getElementById('filename');

let fluid;
try {
  fluid = new FluidSim(canvas);
} catch (e) {
  document.getElementById('error').textContent = e.message;
  document.getElementById('error').style.display = 'block';
}

const audio = new AudioEngine();
audio.onEnded = () => { playBtn.textContent = '▶'; };

const isCoarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
function resize() {
  // cap DPR harder on touch devices so the fluid sim keeps a smooth framerate
  const dpr = Math.min(window.devicePixelRatio || 1, isCoarse ? 1.5 : 2);
  canvas.width = Math.max(1, Math.floor(canvas.clientWidth * dpr));
  canvas.height = Math.max(1, Math.floor(canvas.clientHeight * dpr));
}
window.addEventListener('resize', resize);
window.addEventListener('orientationchange', resize);
resize();

// --- file loading ---
async function handleFile(file) {
  if (!file) return;
  fileName.textContent = file.name;
  dropHint.style.display = 'none';
  try {
    await audio.load(file);
    seek.max = audio.duration;
    seek.value = 0;
    playBtn.disabled = false;
    audio.play();
    playBtn.textContent = '❚❚';
  } catch (e) {
    fileName.textContent = 'Could not decode: ' + e.message;
  }
}

fileInput.addEventListener('change', (e) => {
  audio.unlock(); // synchronous gesture unlock for iOS, before the async decode
  handleFile(e.target.files[0]);
});

['dragover', 'drop'].forEach((evt) =>
  document.body.addEventListener(evt, (e) => { e.preventDefault(); }));
document.body.addEventListener('drop', (e) => {
  const f = e.dataTransfer.files[0];
  if (f && f.type.startsWith('audio')) handleFile(f);
});

playBtn.addEventListener('click', () => {
  audio.unlock();
  audio.toggle();
  playBtn.textContent = audio.isPlaying ? '❚❚' : '▶';
});

resetBtn.addEventListener('click', () => fluid && fluid.reset());

// Scrubbing: pause while dragging, move the playhead, then resume on release.
// (Re-seeking on every 'input' tick churned audio sources and desynced state.)
let isScrubbing = false;
let resumeAfterSeek = false;
seek.addEventListener('input', () => {
  isScrubbing = true;
  if (audio.isPlaying) { resumeAfterSeek = true; audio.pause(); playBtn.textContent = '▶'; }
  audio.seekTo(parseFloat(seek.value));
  if (audio.duration) timeLabel.textContent = `${fmt(audio.currentTime)} / ${fmt(audio.duration)}`;
});
seek.addEventListener('change', () => {
  audio.seekTo(parseFloat(seek.value));
  isScrubbing = false;
  if (resumeAfterSeek) { resumeAfterSeek = false; audio.play(); }
  playBtn.textContent = audio.isPlaying ? '❚❚' : '▶';
});

function fmt(t) {
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

// --- main loop ---
// Original (1st-version) watercolor: each active note paints a small, wispy
// pigment splat with a tangential swirl. Only the placement changed — instead
// of a fixed ring, each splat lands at the next golden-angle position.
let last = performance.now();
let smoothEnergy = 0;

function frame(now) {
  const dt = Math.min((now - last) / 1000, 1 / 30);
  last = now;
  if (!fluid) { requestAnimationFrame(frame); return; }

  const a = audio.analyze();
  smoothEnergy = smoothEnergy * 0.8 + a.energy * 0.2;

  // swap preset every 15s (paint from the old layout fades out as the new flows in)
  if (now - lastSwitch >= SWITCH_MS) {
    lastSwitch = now;
    presetIndex = (presetIndex + 1) % PRESETS.length;
  }
  const preset = PRESETS[presetIndex];

  if (audio.isPlaying) {
    const aspect = canvas.width / canvas.height;
    const drive = Math.min(1, smoothEnergy * 12);
    for (let pc = 0; pc < 12; pc++) {
      const c = a.chroma[pc];
      if (c < 0.22) continue;
      const pt = preset.point(pc, aspect);
      const intensity = c * (0.18 + 0.5 * drive);
      const radius = 0.00008 + 0.00018 * c;
      fluid.splatDye(pt.x, pt.y, paintAbsorption(pc, intensity), radius);

      // tangential swirl + gentle inward bias so the pigment blooms and flows
      const force = (0.6 + 4.5 * drive) * c;
      const vx = Math.cos(pt.ang + Math.PI / 2) * force;
      const vy = Math.sin(pt.ang + Math.PI / 2) * force;
      const ix = (0.5 - pt.x) * 1.2;
      const iy = (0.5 - pt.y) * 1.2;
      fluid.splatVelocity(pt.x, pt.y, vx + ix, vy + iy, 0.0003);
    }

    // onset / beat -> a bloom from the chord root
    if (a.onset && a.chord) {
      const pt = preset.onset();
      const col = paintAbsorption(a.chord.rootPc, 0.55 + 0.4 * Math.min(1, smoothEnergy * 10));
      fluid.splatDye(pt.x, pt.y, col, 0.0009);
      const ang = Math.random() * Math.PI * 2;
      fluid.splatVelocity(pt.x, pt.y, Math.cos(ang) * 6, Math.sin(ang) * 6, 0.0008);
    }
  }

  fluid.step(dt);
  fluid.render();

  // --- HUD ---
  if (a.chord) {
    chordLabel.textContent = a.chord.name;
    chordLabel.style.opacity = (0.45 + 0.55 * a.chord.confidence).toFixed(2);
    chordLabel.style.color = '';   // default ink colour
  } else if (audio.isPlaying) {
    chordLabel.textContent = '—';
    chordLabel.style.opacity = '0.4';
  }
  const active = a.chroma
    .map((v, pc) => ({ v, pc }))
    .filter((o) => o.v > 0.4)
    .sort((x, y) => y.v - x.v)
    .slice(0, 4)
    .map((o) => NOTE_NAMES[o.pc]);
  notesLabel.textContent = active.join('  ');

  if (audio.duration) {
    if (!isScrubbing) seek.value = audio.currentTime;
    timeLabel.textContent = `${fmt(audio.currentTime)} / ${fmt(audio.duration)}`;
  }

  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
