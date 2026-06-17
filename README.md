# Watercolor · Audio

Upload an audio file and watch it bloom into a WebGL watercolor fluid simulation.
Notes and chords are detected live from the audio and drive colored pigment that
flows, mixes, and stains like real watercolor on paper.

No build step, no dependencies — plain ES modules + WebGL2 + the Web Audio API.

## Run

Serve the folder with any static server (ES modules won't load over `file://`):

```bash
cd watercolor-audio
python3 -m http.server 8731
# then open http://localhost:8731
```

Drop an audio file onto the page (or use **Upload**). `test_chord.wav` is a tiny
C-major → A-minor clip included for a quick first try.

Needs a browser with **WebGL2** + `EXT_color_buffer_float` (all current
Chrome/Edge/Firefox/Safari). If unsupported, an error message is shown.

## How it works

- **`js/audio.js`** — decodes the file, plays it through an `AnalyserNode`, and
  each frame builds a 12-bin **chromagram** from the FFT. A best-fit **chord** is
  found by matching the chroma against major/minor triad templates for all 12
  roots. Also emits an onset (beat) flag from the energy envelope.
- **`js/fluid.js`** — a GPU **stable-fluids** solver (Jos Stam): advect velocity →
  vorticity confinement → divergence → Jacobi pressure solve → projection →
  advect dye. The dye field stores *light absorption*, so the display pass renders
  `paper − absorption`, giving real **subtractive watercolor mixing**, plus
  wet-edge darkening and paper grain.
- **`js/main.js`** — maps music to paint. The 12 pitch classes sit on a ring laid
  out by the **circle of fifths** (so related notes get neighbouring hues). Each
  active note injects colored pigment + a tangential swirl at its anchor, scaled
  by loudness; onsets bloom the chord-root color from the centre.

## Tuning knobs

- Fluid feel: `config` in `fluid.js` (`velocityDissipation`, `dyeDissipation`,
  `curl`) and `SIM_RES` / `DYE_RES` for quality vs. performance.
- Music→paint mapping: splat intensity, radius, and force in `frame()` in
  `main.js`. Palette: `hsvToRgb` saturation/value in `paintAbsorption`.
- Detection: `fftSize`, chroma weighting, and chord template/threshold in
  `audio.js`. Add 7th/sus templates to `TEMPLATES` for richer chord names.
