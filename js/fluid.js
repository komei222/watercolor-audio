// GPU stable-fluids solver (WebGL2) with a subtractive watercolor display pass.
// Velocity / pressure / divergence / curl run at a low "sim" resolution;
// the dye (pigment) field runs at a higher resolution for crisp paint edges.
//
// Pipeline per frame: advect velocity -> vorticity confinement -> divergence
// -> Jacobi pressure solve -> gradient subtract (projection) -> advect dye.
// External code injects motion + pigment via splat().

const VERT = `#version 300 es
precision highp float;
in vec2 aPosition;
out vec2 vUv;
out vec2 vL;
out vec2 vR;
out vec2 vT;
out vec2 vB;
uniform vec2 texelSize;
void main () {
  vUv = aPosition * 0.5 + 0.5;
  vL = vUv - vec2(texelSize.x, 0.0);
  vR = vUv + vec2(texelSize.x, 0.0);
  vT = vUv + vec2(0.0, texelSize.y);
  vB = vUv - vec2(0.0, texelSize.y);
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

const ADVECTION = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uVelocity;
uniform sampler2D uSource;
uniform vec2 texelSize;
uniform float dt;
uniform float dissipation;
void main () {
  vec2 coord = vUv - dt * texture(uVelocity, vUv).xy * texelSize;
  vec4 result = texture(uSource, coord);
  outColor = dissipation * result;
}`;

const DIVERGENCE = `#version 300 es
precision highp float;
in vec2 vUv, vL, vR, vT, vB;
out vec4 outColor;
uniform sampler2D uVelocity;
void main () {
  float L = texture(uVelocity, vL).x;
  float R = texture(uVelocity, vR).x;
  float T = texture(uVelocity, vT).y;
  float B = texture(uVelocity, vB).y;
  vec2 C = texture(uVelocity, vUv).xy;
  // free-slip walls: reflect the boundary component
  if (vL.x < 0.0) L = -C.x;
  if (vR.x > 1.0) R = -C.x;
  if (vT.y > 1.0) T = -C.y;
  if (vB.y < 0.0) B = -C.y;
  float div = 0.5 * (R - L + T - B);
  outColor = vec4(div, 0.0, 0.0, 1.0);
}`;

const CURL = `#version 300 es
precision highp float;
in vec2 vUv, vL, vR, vT, vB;
out vec4 outColor;
uniform sampler2D uVelocity;
void main () {
  float L = texture(uVelocity, vL).y;
  float R = texture(uVelocity, vR).y;
  float T = texture(uVelocity, vT).x;
  float B = texture(uVelocity, vB).x;
  float vorticity = R - L - T + B;
  outColor = vec4(0.5 * vorticity, 0.0, 0.0, 1.0);
}`;

const VORTICITY = `#version 300 es
precision highp float;
in vec2 vUv, vL, vR, vT, vB;
out vec4 outColor;
uniform sampler2D uVelocity;
uniform sampler2D uCurl;
uniform float curl;
uniform float dt;
void main () {
  float L = texture(uCurl, vL).x;
  float R = texture(uCurl, vR).x;
  float T = texture(uCurl, vT).x;
  float B = texture(uCurl, vB).x;
  float C = texture(uCurl, vUv).x;
  vec2 force = 0.5 * vec2(abs(T) - abs(B), abs(R) - abs(L));
  force /= length(force) + 1e-4;
  force *= curl * C;
  force.y *= -1.0;
  vec2 vel = texture(uVelocity, vUv).xy;
  vel += force * dt;
  vel = clamp(vel, -1000.0, 1000.0);
  outColor = vec4(vel, 0.0, 1.0);
}`;

const PRESSURE = `#version 300 es
precision highp float;
in vec2 vUv, vL, vR, vT, vB;
out vec4 outColor;
uniform sampler2D uPressure;
uniform sampler2D uDivergence;
void main () {
  float L = texture(uPressure, vL).x;
  float R = texture(uPressure, vR).x;
  float T = texture(uPressure, vT).x;
  float B = texture(uPressure, vB).x;
  float divergence = texture(uDivergence, vUv).x;
  float pressure = (L + R + B + T - divergence) * 0.25;
  outColor = vec4(pressure, 0.0, 0.0, 1.0);
}`;

const GRADIENT_SUBTRACT = `#version 300 es
precision highp float;
in vec2 vUv, vL, vR, vT, vB;
out vec4 outColor;
uniform sampler2D uPressure;
uniform sampler2D uVelocity;
void main () {
  float L = texture(uPressure, vL).x;
  float R = texture(uPressure, vR).x;
  float T = texture(uPressure, vT).x;
  float B = texture(uPressure, vB).x;
  vec2 velocity = texture(uVelocity, vUv).xy;
  velocity -= 0.5 * vec2(R - L, T - B);
  outColor = vec4(velocity, 0.0, 1.0);
}`;

const SPLAT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTarget;
uniform float aspectRatio;
uniform vec3 color;
uniform vec2 point;
uniform float radius;
void main () {
  vec2 p = vUv - point.xy;
  p.x *= aspectRatio;
  vec3 splat = exp(-dot(p, p) / radius) * color;
  vec3 base = texture(uTarget, vUv).xyz;
  outColor = vec4(base + splat, 1.0);
}`;

// Subtractive watercolor render. The dye field stores *absorption* (how much
// light each pigment removes from white paper), so overlapping pigments mix
// darker like real paint. Wet-edge darkening + paper grain finish the look.
const DISPLAY = `#version 300 es
precision highp float;
in vec2 vUv, vL, vR, vT, vB;
out vec4 outColor;
uniform sampler2D uDye;
uniform vec2 resolution;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

void main () {
  vec3 c  = texture(uDye, vUv).rgb;
  vec3 l  = texture(uDye, vL).rgb;
  vec3 r  = texture(uDye, vR).rgb;
  vec3 t  = texture(uDye, vT).rgb;
  vec3 b  = texture(uDye, vB).rgb;

  // wet-edge: pigment pools and darkens where its density changes sharply
  float density = (c.r + c.g + c.b) / 3.0;
  float dl = (l.r + l.g + l.b) / 3.0;
  float dr = (r.r + r.g + r.b) / 3.0;
  float dt2 = (t.r + t.g + t.b) / 3.0;
  float db = (b.r + b.g + b.b) / 3.0;
  float edge = abs(dl - dr) + abs(dt2 - db);
  float wet = clamp(edge * 1.6, 0.0, 0.45) * step(0.01, density);

  vec3 absorption = c + wet;

  // paper: warm white with faint granular tooth
  float grain = hash(floor(vUv * resolution * 0.5));
  vec3 paper = vec3(0.975, 0.965, 0.94) - grain * 0.02;

  vec3 color = clamp(paper - absorption, 0.0, 1.0);
  // gentle vignette to keep focus toward the centre
  vec2 q = vUv - 0.5;
  color *= 1.0 - 0.18 * dot(q, q);
  outColor = vec4(color, 1.0);
}`;

const CLEAR = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTexture;
uniform float value;
void main () {
  outColor = value * texture(uTexture, vUv);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(s) + '\n' + src);
  }
  return s;
}

// WebGL2 makes 16F textures linearly filterable in core, but that's NOT
// reported by getExtension('OES_texture_half_float_linear') (a WebGL1-only
// query that returns null here) — so we can't gate on the extension. Instead
// actually render a 2-texel 0->1 gradient sampled at its midpoint: if LINEAR
// filtering works the readback is ~128 (the average); NEAREST/unsupported snaps
// to 0 or 255. Real GPUs pass (smooth); only non-conformant rasterisers fail.
function supportsHalfFloatLinear(gl) {
  let ok = true;
  try {
    const HALF_ONE = 0x3c00; // 1.0 in IEEE half-float
    const src = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, src);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 2, 1, 0, gl.RGBA, gl.HALF_FLOAT,
      new Uint16Array([0, 0, 0, HALF_ONE, HALF_ONE, HALF_ONE, HALF_ONE, HALF_ONE]));

    const dst = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, dst);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dst, 0);

    const prog = gl.createProgram();
    const vs = compile(gl, gl.VERTEX_SHADER, `#version 300 es
in vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }`);
    const fs = compile(gl, gl.FRAGMENT_SHADER, `#version 300 es
precision highp float; out vec4 o; uniform sampler2D t;
void main(){ o = texture(t, vec2(0.5, 0.5)); }`);
    gl.attachShader(prog, vs); gl.attachShader(prog, fs);
    gl.bindAttribLocation(prog, 0, 'p');
    gl.linkProgram(prog);
    gl.useProgram(prog);
    gl.uniform1i(gl.getUniformLocation(prog, 't'), 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    gl.viewport(0, 0, 1, 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    const px = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    ok = px[0] > 64 && px[0] < 192;

    gl.deleteTexture(src); gl.deleteTexture(dst);
    gl.deleteFramebuffer(fbo); gl.deleteBuffer(buf);
    gl.deleteShader(vs); gl.deleteShader(fs); gl.deleteProgram(prog);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  } catch (e) {
    ok = true; // probe failed; assume supported (it's WebGL2 core)
  }
  return ok;
}

export class FluidSim {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error('WebGL2 is not available in this browser.');
    this.gl = gl;

    // Float render targets. Desktop usually has EXT_color_buffer_float; iOS /
    // many mobile GPUs only expose the half-float variant — either makes our
    // 16F textures renderable, so accept whichever is present.
    const canFloat = gl.getExtension('EXT_color_buffer_float');
    const canHalfFloat = gl.getExtension('EXT_color_buffer_half_float');
    if (!canFloat && !canHalfFloat) {
      throw new Error("This device can't render to float textures, which the fluid sim needs (no EXT_color_buffer_float / half_float).");
    }
    // Smooth (LINEAR) filtering of our 16F textures where the GPU actually
    // supports it (all real desktop/mobile GPUs) — probed by rendering, since
    // the extension query is unreliable in WebGL2. NEAREST (blocky) only as a
    // last resort on non-conformant software rasterisers.
    this.linearFilter = supportsHalfFloatLinear(gl) ? gl.LINEAR : gl.NEAREST;

    // Mobile GPUs are weaker — run the sim at a lower resolution there.
    const isMobile = (typeof navigator !== 'undefined' &&
      (/Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
       (window.matchMedia && window.matchMedia('(pointer: coarse)').matches)));
    this.isMobile = isMobile;

    // config
    this.SIM_RES = isMobile ? 110 : 160;
    this.DYE_RES = isMobile ? 440 : 640;
    this.PRESSURE_ITERS = isMobile ? 16 : 22;
    this.config = {
      velocityDissipation: 0.985,
      dyeDissipation: 0.992,  // pigment lingers like a stain (original fade rate)
      pressure: 0.8,
      curl: 24,
    };

    this._buildQuad();
    this._buildPrograms();
    this._initFramebuffers();
  }

  _buildQuad() {
    const gl = this.gl;
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  }

  _buildPrograms() {
    const gl = this.gl;
    this.programs = {};
    const make = (frag) => {
      const p = gl.createProgram();
      gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VERT));
      gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, frag));
      gl.bindAttribLocation(p, 0, 'aPosition');
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      const uniforms = {};
      const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < n; i++) {
        const name = gl.getActiveUniform(p, i).name;
        uniforms[name] = gl.getUniformLocation(p, name);
      }
      return { program: p, uniforms };
    };
    this.programs.advection = make(ADVECTION);
    this.programs.divergence = make(DIVERGENCE);
    this.programs.curl = make(CURL);
    this.programs.vorticity = make(VORTICITY);
    this.programs.pressure = make(PRESSURE);
    this.programs.gradient = make(GRADIENT_SUBTRACT);
    this.programs.splat = make(SPLAT);
    this.programs.display = make(DISPLAY);
    this.programs.clear = make(CLEAR);
  }

  _createFBO(w, h, internalFormat, format, type, filter) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, format, type, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.viewport(0, 0, w, h);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return {
      tex, fbo, width: w, height: h,
      texelSizeX: 1 / w, texelSizeY: 1 / h,
      attach(id) { gl.activeTexture(gl.TEXTURE0 + id); gl.bindTexture(gl.TEXTURE_2D, tex); return id; },
    };
  }

  _createDoubleFBO(w, h, internalFormat, format, type, filter) {
    let fbo1 = this._createFBO(w, h, internalFormat, format, type, filter);
    let fbo2 = this._createFBO(w, h, internalFormat, format, type, filter);
    return {
      width: w, height: h, texelSizeX: 1 / w, texelSizeY: 1 / h,
      get read() { return fbo1; },
      set read(v) { fbo1 = v; },
      get write() { return fbo2; },
      set write(v) { fbo2 = v; },
      swap() { const t = fbo1; fbo1 = fbo2; fbo2 = t; },
    };
  }

  _initFramebuffers() {
    const gl = this.gl;
    const s = this.SIM_RES, d = this.DYE_RES;
    const rgba = gl.RGBA16F, rg = gl.RG16F, r = gl.R16F;
    const ln = this.linearFilter, nr = gl.NEAREST;
    this.dye = this._createDoubleFBO(d, d, rgba, gl.RGBA, gl.HALF_FLOAT, ln);
    this.velocity = this._createDoubleFBO(s, s, rg, gl.RG, gl.HALF_FLOAT, ln);
    this.divergence = this._createFBO(s, s, r, gl.RED, gl.HALF_FLOAT, nr);
    this.curlFBO = this._createFBO(s, s, r, gl.RED, gl.HALF_FLOAT, nr);
    this.pressure = this._createDoubleFBO(s, s, r, gl.RED, gl.HALF_FLOAT, nr);
  }

  _blit(target) {
    const gl = this.gl;
    if (target == null) {
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    } else {
      gl.viewport(0, 0, target.width, target.height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    }
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  _use(prog) {
    this.gl.useProgram(prog.program);
    return prog.uniforms;
  }

  // dx, dy in normalised velocity units; color is pigment absorption (vec3)
  splatVelocity(x, y, dx, dy, radius) {
    const gl = this.gl;
    const u = this._use(this.programs.splat);
    gl.uniform2f(u.texelSize, this.velocity.texelSizeX, this.velocity.texelSizeY);
    gl.uniform1i(u.uTarget, this.velocity.read.attach(0));
    gl.uniform1f(u.aspectRatio, this.canvas.width / this.canvas.height);
    gl.uniform2f(u.point, x, y);
    gl.uniform3f(u.color, dx, dy, 0.0);
    gl.uniform1f(u.radius, radius);
    this._blit(this.velocity.write);
    this.velocity.swap();
  }

  splatDye(x, y, color, radius) {
    const gl = this.gl;
    const u = this._use(this.programs.splat);
    gl.uniform2f(u.texelSize, this.dye.texelSizeX, this.dye.texelSizeY);
    gl.uniform1i(u.uTarget, this.dye.read.attach(0));
    gl.uniform1f(u.aspectRatio, this.canvas.width / this.canvas.height);
    gl.uniform2f(u.point, x, y);
    gl.uniform3f(u.color, color[0], color[1], color[2]);
    gl.uniform1f(u.radius, radius);
    this._blit(this.dye.write);
    this.dye.swap();
  }

  step(dt) {
    const gl = this.gl;
    gl.disable(gl.BLEND);
    const sx = this.velocity.texelSizeX, sy = this.velocity.texelSizeY;

    // curl
    let u = this._use(this.programs.curl);
    gl.uniform2f(u.texelSize, sx, sy);
    gl.uniform1i(u.uVelocity, this.velocity.read.attach(0));
    this._blit(this.curlFBO);

    // vorticity confinement
    u = this._use(this.programs.vorticity);
    gl.uniform2f(u.texelSize, sx, sy);
    gl.uniform1i(u.uVelocity, this.velocity.read.attach(0));
    gl.uniform1i(u.uCurl, this.curlFBO.attach(1));
    gl.uniform1f(u.curl, this.config.curl);
    gl.uniform1f(u.dt, dt);
    this._blit(this.velocity.write);
    this.velocity.swap();

    // divergence
    u = this._use(this.programs.divergence);
    gl.uniform2f(u.texelSize, sx, sy);
    gl.uniform1i(u.uVelocity, this.velocity.read.attach(0));
    this._blit(this.divergence);

    // clear pressure (decay)
    u = this._use(this.programs.clear);
    gl.uniform1i(u.uTexture, this.pressure.read.attach(0));
    gl.uniform1f(u.value, this.config.pressure);
    this._blit(this.pressure.write);
    this.pressure.swap();

    // Jacobi pressure solve
    u = this._use(this.programs.pressure);
    gl.uniform2f(u.texelSize, sx, sy);
    gl.uniform1i(u.uDivergence, this.divergence.attach(0));
    for (let i = 0; i < this.PRESSURE_ITERS; i++) {
      gl.uniform1i(u.uPressure, this.pressure.read.attach(1));
      this._blit(this.pressure.write);
      this.pressure.swap();
    }

    // gradient subtract -> divergence-free velocity
    u = this._use(this.programs.gradient);
    gl.uniform2f(u.texelSize, sx, sy);
    gl.uniform1i(u.uPressure, this.pressure.read.attach(0));
    gl.uniform1i(u.uVelocity, this.velocity.read.attach(1));
    this._blit(this.velocity.write);
    this.velocity.swap();

    // advect velocity
    u = this._use(this.programs.advection);
    gl.uniform2f(u.texelSize, sx, sy);
    gl.uniform1i(u.uVelocity, this.velocity.read.attach(0));
    gl.uniform1i(u.uSource, this.velocity.read.attach(0));
    gl.uniform1f(u.dt, dt);
    gl.uniform1f(u.dissipation, this.config.velocityDissipation);
    this._blit(this.velocity.write);
    this.velocity.swap();

    // advect dye (sampled at dye resolution, velocity at sim resolution)
    u = this._use(this.programs.advection);
    gl.uniform2f(u.texelSize, this.dye.texelSizeX, this.dye.texelSizeY);
    gl.uniform1i(u.uVelocity, this.velocity.read.attach(0));
    gl.uniform1i(u.uSource, this.dye.read.attach(1));
    gl.uniform1f(u.dt, dt);
    gl.uniform1f(u.dissipation, this.config.dyeDissipation);
    this._blit(this.dye.write);
    this.dye.swap();
  }

  render() {
    const gl = this.gl;
    const u = this._use(this.programs.display);
    gl.uniform2f(u.texelSize, this.dye.texelSizeX, this.dye.texelSizeY);
    gl.uniform2f(u.resolution, this.dye.width, this.dye.height);
    gl.uniform1i(u.uDye, this.dye.read.attach(0));
    this._blit(null);
  }

  reset() {
    const gl = this.gl;
    for (const fbo of [this.dye.read, this.dye.write, this.velocity.read, this.velocity.write,
                       this.pressure.read, this.pressure.write, this.divergence, this.curlFBO]) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.fbo);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
  }
}
