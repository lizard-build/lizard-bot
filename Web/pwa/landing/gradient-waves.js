// GradientWaves by React Bits (https://reactbits.dev, MIT + Commons Clause),
// ported from the React component to a plain module for this static page.
// Lit satin waves rolling in from a hazy horizon; the light follows the cursor
// and a click raises a swell. WebGL2 only: without it the hero shows a picture.
//
// Lizard draws it in two passes. The waves are soft, so their raymarch, the costly part, runs at a
// fraction of the screen's pixels. The grain is what the eye reads as sharpness, and it is one
// texture read and one hash, so it runs at every pixel. The first frames are timed on the
// visitor's GPU, and the pixel budget (LEVELS) rises only while a frame stays cheap.

import { softwareRenderer } from './software-renderer.js';

const CANVAS = 'gradient-waves-canvas';

const MAX_SWELLS = 4;
const SWELL_SECONDS = 3.2;
const SWELL_GAIN = 2.8;
const SWELL_WIDTH = 8;
const INTRO_SECONDS = 2.6;
const CAMERA_HEIGHT = 30;

// Pixels per frame, from the weakest GPU up: raymarched waves, then the grain over them.
const LEVELS = [
  { waves: 90000, screen: 700000 },
  { waves: 220000, screen: 2100000 },
  { waves: 500000, screen: 5000000 },
  { waves: 900000, screen: 8300000 }
];
const FIRST_LEVEL = 1;
const FPS = 30;
// GPU milliseconds a frame may take. The browser has 16 ms to draw the whole page, and a long draw
// cannot be interrupted, so the background keeps to a quarter of that.
const FRAME_BUDGET = 4;
// Without timer queries (Safari, Firefox) the wait for a fence is timed. About 5 ms of it is the
// queue and the polling, even for an empty frame.
const FENCE_BUDGET = 14;
// The waves stay hidden while the first frames are timed, at most this long.
const CALIBRATION_SECONDS = 0.7;
// A frame still unfinished after this long counts as this slow; the GPU is behind on its work.
const FRAME_TIMEOUT = 250;

const VERTEX = `#version 300 es
in vec2 aPosition;
void main() {
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

const HASH = `
float hash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}`;

const WAVES = `#version 300 es
precision highp float;
uniform vec2 uResolution;
uniform vec4 uTide;
uniform vec2 uFreq;
uniform float uAmplitude;
uniform float uSwell;
uniform float uTurbulence;
uniform float uHeight;
uniform float uFov;
uniform mat3 uView;
uniform float uFogDepth;
uniform float uFar;
uniform float uBrightness;
uniform vec3 uHorizon;
uniform vec3 uWave;
uniform vec3 uCrest;
uniform vec3 uTintFrom;
uniform vec3 uTintTo;
uniform vec3 uSun;
uniform float uRelief;
uniform float uSheen;
uniform float uTop;
uniform float uStride;
uniform vec2 uIntro;
uniform vec3 uSwells[${MAX_SWELLS}];
uniform int uSwellCount;
out vec4 outColor;
${HASH}
float rise(float x) {
  return uIntro.y > 0.0 ? mix(1.0, smoothstep(uIntro.x * 0.45, uIntro.x * 1.6, x), uIntro.y) : 1.0;
}

// The height alone, for the march: half the trigonometry of surface().
float heightAt(vec2 xy) {
  float a = xy.x + uTide.x;
  float mx = a + uSwell * sin((xy.y + a) / 20.0 + uTide.y);
  float my = xy.y - uTide.z + uTurbulence * cos(xy.x / 23.0 + uTide.w);
  float h = (sin(mx * uFreq.x) + sin(my * uFreq.y)) * uAmplitude * rise(xy.x) + uHeight;
  for (int k = 0; k < uSwellCount; k++) {
    vec2 d = (xy - uSwells[k].xy) / vec2(${SWELL_WIDTH.toFixed(1)}, ${(SWELL_WIDTH * 3.5).toFixed(1)});
    h += uSwells[k].z * exp(-dot(d, d));
  }
  return h;
}

// The height and its slope along x and y.
vec3 surface(vec2 xy) {
  float a = xy.x + uTide.x;
  float swellPhase = (xy.y + a) / 20.0 + uTide.y;
  float bend = uSwell * cos(swellPhase) / 20.0;
  float mx = a + uSwell * sin(swellPhase);
  float crossPhase = xy.x / 23.0 + uTide.w;
  float my = xy.y - uTide.z + uTurbulence * cos(crossPhase);
  float twist = -uTurbulence * sin(crossPhase) / 23.0;
  float cx = cos(mx * uFreq.x);
  float cy = cos(my * uFreq.y);
  float amp = uAmplitude * rise(xy.x);
  float h = (sin(mx * uFreq.x) + sin(my * uFreq.y)) * amp + uHeight;
  float dx = amp * (uFreq.x * cx * (1.0 + bend) + uFreq.y * cy * twist);
  float dy = amp * (uFreq.x * cx * bend + uFreq.y * cy);
  for (int k = 0; k < uSwellCount; k++) {
    vec2 size = vec2(${SWELL_WIDTH.toFixed(1)}, ${(SWELL_WIDTH * 3.5).toFixed(1)});
    vec2 d = (xy - uSwells[k].xy) / size;
    float bump = uSwells[k].z * exp(-dot(d, d));
    h += bump;
    dx += bump * -2.0 * d.x / size.x;
    dy += bump * -2.0 * d.y / size.y;
  }
  return vec3(h, dx, dy);
}

void main() {
  vec2 uv = gl_FragCoord.xy / uResolution - 0.5;
  uv.x *= uResolution.x / uResolution.y;
  uv.y = -uv.y;
  float turn = length(uv);
  vec2 aim = turn > 1e-5 ? uv / turn : vec2(1.0, 0.0);
  turn *= uFov;
  vec3 dir = uView * vec3(-aim.yx * sin(turn), -cos(turn));

  // No wave rises above uTop, so the march starts there. A ray that only reaches that height
  // where the haze has already hidden the waves draws nothing: the sky and the far horizon.
  outColor = vec4(0.0);
  if (dir.z >= 0.0) return;
  vec3 cam = vec3(0.0, 0.0, ${CAMERA_HEIGHT.toFixed(1)});
  float dist = (cam.z - uTop) / -dir.z;
  if (dist > uFar) return;
  for (int i = 0; i < 64; i++) {
    float gap = cam.z + dist * dir.z - heightAt(cam.xy + dist * dir.xy);
    if (abs(gap) < 0.002 * dist + 0.01) break;
    dist += uStride * gap;
    if (dist > uFar) return;
  }

  vec3 field = surface(cam.xy + dist * dir.xy);
  float crest = clamp((field.x - uHeight) / max(2.0 * uAmplitude, 0.001) * 0.5 + 0.5, 0.0, 1.0);
  vec3 body = mix(uWave, uCrest, smoothstep(0.45, 1.0, crest) * 0.5);
  vec3 normal = normalize(vec3(-field.yz * (1.0 + 1.5 * uRelief), 1.0));
  float diffuse = clamp(dot(normal, uSun) * 0.5 + 0.5, 0.0, 1.0);
  float lightness = mix(1.0, diffuse * diffuse * (3.0 - 2.0 * diffuse), uRelief);
  float sheen = pow(clamp(dot(normal, normalize(uSun - dir)), 0.0, 1.0), 14.0) * uSheen * (0.4 + 0.6 * uRelief);
  float rim = pow(1.0 - clamp(dot(normal, -dir), 0.0, 1.0), 3.0);

  float haze = 1.0 - exp(-dist / uFogDepth);
  vec3 lit = mix(uHorizon * 0.18, body, lightness) + uCrest * sheen;
  lit = mix(lit, uHorizon, rim * 0.15 * uRelief);
  // Lizard: a two-colour gradient from the top left to the bottom right tints the waves. The light and
  // the fog keep their shape and take their hue from it.
  vec2 at = gl_FragCoord.xy / uResolution;
  vec3 tint = mix(uTintFrom, uTintTo, (at.x + 1.0 - at.y) * 0.5);
  vec3 col = clamp(mix(lit, uHorizon, smoothstep(0.0, 1.0, haze)) * 0.85 * uBrightness * tint, 0.0, 1.0);
  float alpha = 1.0 - smoothstep(0.35, 1.0, haze);
  // Half a level of noise before the colours are rounded to 8 bits, so the darks do not band.
  outColor = vec4(col * alpha, alpha) + (hash(gl_FragCoord.xy) - 0.5) / 255.0;
}`;

const FINISH = `#version 300 es
precision highp float;
uniform sampler2D uWaves;
uniform vec2 uResolution;
uniform float uSeed;
uniform float uGrain;
uniform float uOpacity;
out vec4 outColor;
${HASH}
void main() {
  // Four reads half a texel out round off the steps a crest gets in the smaller wave buffer.
  vec2 at = gl_FragCoord.xy / uResolution;
  vec2 o = 0.5 / vec2(textureSize(uWaves, 0));
  vec4 waves = 0.25 * (texture(uWaves, at + o) + texture(uWaves, at - o)
    + texture(uWaves, at + vec2(o.x, -o.y)) + texture(uWaves, at + vec2(-o.x, o.y)));
  float grain = (hash(gl_FragCoord.xy + uSeed * 64.0) - 0.5) * uGrain;
  float alpha = clamp(waves.a * (1.0 + grain), 0.0, 1.0);
  outColor = vec4(waves.rgb * (alpha / max(waves.a, 0.004)), alpha) * uOpacity;
}`;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const easeInOut = t => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);

const median = values => [...values].sort((a, b) => a - b)[values.length >> 1];

const rgb = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255);

const rayAt = (point, aspect, s, look) => {
  const uvx = (point[0] - 0.5) * aspect;
  const uvy = point[1] - 0.5;
  const length = Math.hypot(uvx, uvy);
  const turn = s.fov * length;
  let dir = [0, -Math.sin(turn), -Math.cos(turn)];
  const nx = length > 1e-5 ? uvx / length : 1;
  const ny = length > 1e-5 ? uvy / length : 0;
  dir = [nx * dir[0] + ny * dir[1], -ny * dir[0] + nx * dir[1], dir[2]];
  const pitch = s.tilt + look[1];
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  dir = [cp * dir[0] - sp * dir[2], dir[1], sp * dir[0] + cp * dir[2]];
  const cy = Math.cos(look[0]);
  const sy = Math.sin(look[0]);
  dir = [cy * dir[0] - sy * dir[1], sy * dir[0] + cy * dir[1], dir[2]];
  return dir;
};

const groundAt = (point, aspect, s, look) => {
  const dir = rayAt(point, aspect, s, look);
  if (dir[2] > -0.02) return null;
  const travel = (CAMERA_HEIGHT - s.height) / -dir[2];
  return [dir[0] * travel, dir[1] * travel];
};

const stillMedia = '(prefers-reduced-motion: reduce), (hover: none) and (pointer: coarse)';

// Compile without waiting: asking for a shader's status right away holds the page until the driver
// is done, which takes long on Windows. `ready` is polled between frames instead.
function buildPrograms(gl, sources) {
  const parallel = gl.getExtension('KHR_parallel_shader_compile');
  const vertex = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vertex, VERTEX);
  gl.compileShader(vertex);
  const programs = sources.map(source => {
    const fragment = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(fragment, source);
    gl.compileShader(fragment);
    const program = gl.createProgram();
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.bindAttribLocation(program, 0, 'aPosition');
    gl.linkProgram(program);
    gl.deleteShader(fragment);
    return program;
  });
  gl.deleteShader(vertex);
  return {
    ready: () => !parallel || programs.every(p => gl.getProgramParameter(p, parallel.COMPLETION_STATUS_KHR)),
    link: () => programs.map(program => {
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
      const uniforms = {};
      const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < count; i++) {
        const name = gl.getActiveUniform(program, i).name.replace('[0]', '');
        uniforms[name] = gl.getUniformLocation(program, name);
      }
      return { program, u: uniforms };
    })
  };
}

// How long the GPU works on a frame. begin() and end() go around the draw calls; `done` gets the
// milliseconds a few frames later. One measurement at a time.
function gpuTimer(gl, done) {
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  let query = null;
  let sync = null;
  let started = 0;
  const poll = () => {
    if (!sync) return;
    if (gl.isContextLost()) { sync = null; return; }
    if (gl.getSyncParameter(sync, gl.SYNC_STATUS) !== gl.SIGNALED && performance.now() - started < FRAME_TIMEOUT) {
      setTimeout(poll, 1);
      return;
    }
    gl.deleteSync(sync);
    sync = null;
    done(performance.now() - started);
  };
  return {
    budget: ext ? FRAME_BUDGET : FENCE_BUDGET,
    get busy() { return !!(query || sync); },
    begin() {
      started = performance.now();
      if (ext) gl.beginQuery(ext.TIME_ELAPSED_EXT, query = gl.createQuery());
    },
    end() {
      if (ext) return gl.endQuery(ext.TIME_ELAPSED_EXT);
      sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      setTimeout(poll, 1);
    },
    // Called once a frame: query results only change between tasks.
    read() {
      if (!query) return;
      const late = performance.now() - started > FRAME_TIMEOUT;
      const ended = gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE);
      if (!ended && !late) return;
      const broken = ended && gl.getParameter(ext.GPU_DISJOINT_EXT);
      const ms = ended ? gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6 : FRAME_TIMEOUT;
      gl.deleteQuery(query);
      query = null;
      if (!broken) done(ms);
    }
  };
}

// Picks the level. It climbs while frames cost less than half the budget, and once a level proves
// too dear it steps down for good. Late frames count too: a page that stutters gets a lighter
// background whatever the reason. Below the first level the waves stop on the frame they show.
export function levelControl(budget, { first = FIRST_LEVEL, last = LEVELS.length - 1 } = {}) {
  let level = first;
  let ceiling = last;
  let costs = [];
  let gaps = [];
  let elapsed = 0;
  let lateWindows = 0;
  const control = {
    get level() { return level; },
    settled: false,
    stopped: false,
    cost: 0,
    down() {
      costs = [];
      // The lighter level is timed again before it counts as settled.
      control.settled = false;
      if (level === 0) control.stopped = true;
      else ceiling = --level;
    },
    sample(ms) {
      costs.push(ms);
      if (costs.length < 3) return;
      const typical = control.cost = median(costs);
      costs = [];
      // The lightest level may cost half as much again before the waves stop.
      if (typical > (level ? budget : budget * 1.5)) control.down();
      else if (level < ceiling && typical < budget / 2) level++;
      else control.settled = true;
    },
    // Time between two animation frames, in milliseconds. A window is 90 frames or two seconds. A
    // frame is late next to the page's own usual pace, or when it falls under 22 frames a second.
    gap(ms) {
      gaps.push(ms);
      elapsed += ms;
      if (gaps.length < 90 && elapsed < 2000) return;
      const usual = [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 5)];
      const late = gaps.filter(gap => gap > Math.min(usual * 1.7, 45)).length;
      lateWindows = late > gaps.length / 4 ? lateWindows + 1 : 0;
      gaps = [];
      elapsed = 0;
      if (lateWindows < 2) return;
      lateWindows = 0;
      control.down();
    }
  };
  return control;
}

function drawWaves(container, canvas, gl, software, {
  horizonColor = '#5227FF',
  waveColor = '#FF9FFC',
  crestColor = '#FFFFFF',
  tintFrom = '#FFFFFF',
  tintTo = '#FFFFFF',
  speed = 0.4,
  amplitude = 2.5,
  waveScale = 0.6,
  waveRatio = 0.9,
  swell = 35,
  turbulence = 20,
  tilt = 64,
  zoom = 1,
  height = 5.5,
  fogDepth = 15,
  relief = 1,
  lightAngle = 120,
  sheen = 0,
  brightness = 1,
  opacity = 1,
  grain = 0.2,
  start = 0,
  parallaxStrength = 0.5,
  mouseStrength = 0.6,
  // A fixed { waves, screen } budget instead of the measured one (render-hero-waves-poster.mjs).
  level: fixedLevel = null,
  // Called in place of the still picture when the GPU is too slow, with the function that takes the canvas away.
  whenSlow = null
} = {}, onLost = () => {}) {
  const s = {
    amplitude, swell, turbulence, height, relief, sheen, brightness, grain, opacity, speed,
    freq: [waveScale / 7, (waveScale * waveRatio) / 3],
    tilt: (clamp(tilt, 10, 85) * Math.PI) / 180,
    fov: Math.PI / 2.3 / zoom,
    lightAngle: (lightAngle * Math.PI) / 180
  };
  container.appendChild(canvas);
  // Phones and reduced motion get one still frame.
  const stillOnly = () => software || !!fixedLevel || matchMedia(stillMedia).matches;

  const build = buildPrograms(gl, [WAVES, FINISH]);
  let waves = null;
  let finish = null;
  const target = gl.createTexture();
  const frame = gl.createFramebuffer();

  const setup = () => {
    [waves, finish] = build.link();
    if (!waves || !finish) return false;
    gl.bindVertexArray(gl.createVertexArray());
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, target);
    for (const [key, value] of [
      [gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]
    ]) gl.texParameteri(gl.TEXTURE_2D, key, value);
    // What never changes is set once; render() sets the rest.
    const u = waves.u;
    gl.useProgram(waves.program);
    gl.uniform2f(u.uFreq, s.freq[0], s.freq[1]);
    gl.uniform1f(u.uAmplitude, s.amplitude);
    gl.uniform1f(u.uSwell, s.swell);
    gl.uniform1f(u.uTurbulence, s.turbulence);
    gl.uniform1f(u.uHeight, s.height);
    gl.uniform1f(u.uFov, s.fov);
    gl.uniform1f(u.uFogDepth, fogDepth * 5);
    // Past this distance the haze leaves less than half a colour level of the waves.
    gl.uniform1f(u.uFar, fogDepth * 5 * 4);
    gl.uniform1f(u.uBrightness, s.brightness);
    gl.uniform3fv(u.uHorizon, rgb(horizonColor));
    gl.uniform3fv(u.uWave, rgb(waveColor));
    gl.uniform3fv(u.uCrest, rgb(crestColor));
    gl.uniform3fv(u.uTintFrom, rgb(tintFrom));
    gl.uniform3fv(u.uTintTo, rgb(tintTo));
    gl.uniform1f(u.uRelief, s.relief);
    gl.uniform1f(u.uSheen, s.sheen);
    gl.useProgram(finish.program);
    gl.uniform1i(finish.u.uWaves, 0);
    gl.uniform1f(finish.u.uGrain, s.grain);
    return true;
  };

  const swellData = new Float32Array(MAX_SWELLS * 3);
  const state = {
    ready: false,
    level: null,
    width: 0,
    height: 0,
    wavesWidth: 0,
    wavesHeight: 0,
    cssWidth: 0,
    cssHeight: 0,
    time: start,
    clock: 0,
    last: 0,
    lastTick: 0,
    nextFrame: 0,
    frames: 0,
    raf: 0,
    visible: false,
    introAt: -1,
    pointer: [0.5, 0.5],
    inside: false,
    look: [0, 0],
    steer: [0, 0],
    swells: [],
    drawn: false,
    stopped: false
  };
  const timer = gpuTimer(gl, ms => control.sample(ms));
  const control = levelControl(timer.budget);

  // Sizes the canvas and the wave buffer for the current level. Resizing clears the canvas, so it
  // happens only right before a draw.
  const fit = () => {
    const level = fixedLevel || LEVELS[control.level];
    const css = Math.max(1, state.cssWidth * state.cssHeight);
    const ratio = Math.min(fixedLevel ? Infinity : Math.min(window.devicePixelRatio || 1, 2), Math.sqrt(level.screen / css));
    const width = Math.max(1, Math.round(state.cssWidth * ratio));
    const height = Math.max(1, Math.round(state.cssHeight * ratio));
    const share = Math.min(1, Math.sqrt(level.waves / (width * height)));
    const wavesWidth = Math.max(1, Math.round(width * share));
    const wavesHeight = Math.max(1, Math.round(height * share));
    if (width !== state.width || height !== state.height) {
      canvas.width = state.width = width;
      canvas.height = state.height = height;
    }
    if (wavesWidth !== state.wavesWidth || wavesHeight !== state.wavesHeight) {
      state.wavesWidth = wavesWidth;
      state.wavesHeight = wavesHeight;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, wavesWidth, wavesHeight, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
    }
    canvas.dataset.level = fixedLevel ? 'fixed' : control.level;
  };

  const measure = () => {
    state.cssWidth = container.clientWidth;
    state.cssHeight = container.clientHeight;
    state.drawn = false;
    wake();
  };

  const introProgress = still => {
    if (still) return 1;
    return state.introAt < 0 ? 0 : clamp((state.clock - state.introAt) / INTRO_SECONDS, 0, 1);
  };

  const render = still => {
    fit();
    const progress = introProgress(still);
    const shown = Math.min(1, progress / 0.22);
    const crest = 160 * Math.pow(3 / 160, easeInOut(Math.max(0, (progress - 0.1) / 0.9)));
    const settle = clamp((progress - 0.75) / 0.25, 0, 1);
    let peak = 0;
    state.swells.forEach((swell, index) => {
      const age = state.clock - swell.at;
      const envelope = (1 - Math.exp(-age / 0.25)) * Math.pow(1 - age / SWELL_SECONDS, 1.6);
      const lift = s.amplitude * SWELL_GAIN * envelope;
      swellData.set([swell.x - age * 12, swell.y, lift], index * 3);
      peak += lift;
    });
    const slope =
      s.amplitude * (s.freq[0] * (1 + Math.abs(s.swell) / 20) + s.freq[1] * (1 + Math.abs(s.turbulence) / 23));
    const angle = s.lightAngle + state.steer[0] * mouseStrength * 2;
    const altitude = 0.52 - state.steer[1] * mouseStrength * 0.7;
    const pitch = s.tilt + state.look[1];
    const cp = Math.cos(pitch), sp = Math.sin(pitch), cy = Math.cos(state.look[0]), sy = Math.sin(state.look[0]);

    const u = waves.u;
    gl.useProgram(waves.program);
    gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
    gl.viewport(0, 0, state.wavesWidth, state.wavesHeight);
    gl.uniform2f(u.uResolution, state.wavesWidth, state.wavesHeight);
    gl.uniform4f(u.uTide, state.time / 0.13, state.time / 0.81, state.time / 0.2, state.time / 0.71);
    // The camera's pitch, then its turn to the side, in one matrix (column by column).
    gl.uniformMatrix3fv(u.uView, false, [cy * cp, sy * cp, sp, -sy, cy, 0, -cy * sp, -sy * sp, cp]);
    gl.uniform3f(
      u.uSun,
      Math.cos(altitude) * Math.cos(angle),
      Math.cos(altitude) * Math.sin(angle),
      Math.sin(altitude)
    );
    gl.uniform2f(u.uIntro, crest, 1 - settle * settle * (3 - 2 * settle));
    gl.uniform3fv(u.uSwells, swellData);
    gl.uniform1i(u.uSwellCount, state.swells.length);
    gl.uniform1f(u.uTop, Math.min(CAMERA_HEIGHT - 1, s.height + 2 * s.amplitude + peak));
    gl.uniform1f(u.uStride, 0.9 / Math.max(1, (slope + (peak * 0.86) / SWELL_WIDTH) / 1.5));
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.useProgram(finish.program);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, state.width, state.height);
    gl.uniform2f(finish.u.uResolution, state.width, state.height);
    gl.uniform1f(finish.u.uSeed, state.clock % 1);
    gl.uniform1f(finish.u.uOpacity, s.opacity * shown * shown * (3 - 2 * shown));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    state.drawn = true;
  };

  const interval = 1000 / FPS;
  const tick = now => {
    state.raf = 0;
    if (state.stopped || !state.visible || document.hidden || gl.isContextLost()) return;
    if (!state.ready) {
      if (!build.ready()) {
        state.raf = requestAnimationFrame(tick);
        return;
      }
      if (!setup()) {
        stop();
        onLost();
        return;
      }
      state.ready = true;
    }
    const still = stillOnly();
    if (still) {
      if (!state.drawn) render(true);
      return;
    }
    timer.read();
    if (control.stopped && whenSlow) {
      state.stopped = true;
      whenSlow(stop);
      return;
    }
    if (control.stopped) {
      // Too slow even at the lightest level: keep the picture, stop the work. A frame that was
      // never shown (the waves were still fading in) is drawn once more, in full.
      const hidden = introProgress(false) < 1;
      if (hidden || !state.drawn) render(true);
      if (hidden) canvas.animate?.([{ opacity: 0 }, { opacity: 1 }], 600);
      canvas.dataset.level = 'still';
      return;
    }
    if (state.lastTick) control.gap(now - state.lastTick);
    state.lastTick = now;
    state.raf = requestAnimationFrame(tick);
    // Keep the wave speed independent of the display refresh rate.
    if (state.last && now + 1 < state.nextFrame) return;
    // While the level is being picked, a new frame waits for the last one's time. A slow GPU gets
    // six frames to draw at most, never a queue of them.
    if (!control.settled && timer.busy) return;
    state.nextFrame = (!state.last || now - state.nextFrame >= interval ? now : state.nextFrame) + interval;
    const dt = state.last ? Math.min((now - state.last) / 1000, 0.1) : 0;
    state.last = now;
    state.clock += dt;
    if (state.introAt < 0 && (control.settled || state.clock > CALIBRATION_SECONDS)) state.introAt = state.clock;
    state.time += dt * s.speed;

    const aim = state.inside ? state.pointer : [0.5, 0.5];
    const ease = 1 - Math.exp(-dt / 0.45);
    state.look[0] += ((aim[0] - 0.5) * parallaxStrength * 0.35 - state.look[0]) * ease;
    state.look[1] += ((aim[1] - 0.5) * parallaxStrength * 0.18 - state.look[1]) * ease;
    const steerEase = 1 - Math.exp(-dt / 0.6);
    state.steer[0] += (aim[0] - 0.5 - state.steer[0]) * steerEase;
    state.steer[1] += (0.5 - aim[1] - state.steer[1]) * steerEase;
    state.swells = state.swells.filter(swell => state.clock - swell.at < SWELL_SECONDS);

    // Every frame until the level settles, then one a second.
    const timed = !control.settled || (!timer.busy && state.frames % FPS === 0);
    state.frames++;
    if (timed) timer.begin();
    render(false);
    if (timed) timer.end();
  };

  const wake = () => {
    if (state.stopped || state.raf || !state.visible || document.hidden) return;
    state.last = state.lastTick = 0;
    state.raf = requestAnimationFrame(tick);
  };

  const local = event => {
    const rect = container.getBoundingClientRect();
    const x = (event.clientX - rect.left) / Math.max(rect.width, 1);
    const y = (event.clientY - rect.top) / Math.max(rect.height, 1);
    return { x, y, inside: x >= 0 && x <= 1 && y >= 0 && y <= 1 };
  };

  const onMove = event => {
    if (!state.visible) return;
    const point = local(event);
    state.inside = point.inside;
    if (point.inside) state.pointer = [point.x, point.y];
  };

  const onLeave = () => {
    state.inside = false;
  };

  const onDown = event => {
    if (!state.visible || event.button !== 0 || stillOnly()) return;
    if (
      event.target instanceof Element &&
      event.target.closest('a, button, input, textarea, select, label, [role="button"]')
    )
      return;
    const point = local(event);
    if (!point.inside) return;
    const ground = groundAt([point.x, point.y], state.cssWidth / Math.max(state.cssHeight, 1), s, state.look);
    if (!ground) return;
    state.swells.push({ x: ground[0], y: ground[1], at: state.clock });
    if (state.swells.length > MAX_SWELLS) state.swells.shift();
  };

  const visibility = new IntersectionObserver(entries => {
    state.visible = entries.some(entry => entry.isIntersecting);
    wake();
  });
  const sizes = new ResizeObserver(measure);
  const onContextLost = () => {
    if (state.stopped) return;
    stop();
    onLost();
  };
  const stop = () => {
    state.stopped = true;
    cancelAnimationFrame(state.raf);
    visibility.disconnect();
    sizes.disconnect();
    canvas.removeEventListener('webglcontextlost', onContextLost);
    document.removeEventListener('visibilitychange', wake);
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerdown', onDown);
    document.documentElement.removeEventListener('pointerleave', onLeave);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    canvas.remove();
  };
  visibility.observe(container);
  sizes.observe(container);
  canvas.addEventListener('webglcontextlost', onContextLost);
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('pointermove', onMove, { passive: true });
  window.addEventListener('pointerdown', onDown);
  document.documentElement.addEventListener('pointerleave', onLeave);
  return stop;
}

// The waves start once the page has loaded and gone quiet: compiling the shader and drawing the
// first frame are work the hero's text and buttons should not wait behind. The waves fade in
// either way. Where WebGL is missing, has no GPU or loses its context, showPoster() puts a picture
// of the same frame there instead; `usePoster: false` draws that frame whatever it costs.
// Returns a function that stops the waves.
export function initGradientWaves(container, { showPoster = () => {}, usePoster = true, ...options } = {}) {
  let stop = null;
  let cancelled = false;
  let timer = 0;
  let idle = 0;
  const begin = () => {
    if (cancelled) return;
    const canvas = document.createElement('canvas');
    canvas.className = CANVAS;
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      powerPreference: 'low-power'
    });
    // Check the renderer on the same context that draws the waves. Creating
    // a second context just to query the GPU stalls the first demo frames.
    const software = gl && softwareRenderer(gl);
    if (gl && !(software && usePoster)) {
      stop = drawWaves(container, canvas, gl, software, options, showPoster);
      return;
    }
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    if (usePoster) showPoster();
  };
  const afterLoad = () => {
    timer = setTimeout(() => {
      if ('requestIdleCallback' in window) idle = requestIdleCallback(begin, { timeout: 2000 });
      else begin();
    }, 300);
  };
  if (document.readyState === 'complete') afterLoad();
  else window.addEventListener('load', afterLoad, { once: true });
  return () => {
    cancelled = true;
    clearTimeout(timer);
    if (idle) cancelIdleCallback(idle);
    window.removeEventListener('load', afterLoad);
    stop?.();
  };
}
