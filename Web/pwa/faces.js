// The bots' faces: six lizard heads in one flat color, drawn and moved by code (docs/bots.md, "Faces").
// A head is one closed outline of 72 points, each on a spring, so every state grows out of the last
// one. Crest, eyes, tongue and tail are parts with springs of their own. Coordinates: a 512 box.
// app.js draws them (__botTile); bots.inc.js says what each one does (botFaceState).
(() => {
const N = 72, TAU = Math.PI * 2, n1 = (v) => Math.round(v * 10) / 10, mix = (a, b, t) => a + (b - a) * t, clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const nums = (s) => s.match(/-?[\d.]+/g).map(Number), pts = (s) => { const a = nums(s), o = []; for (let i = 0; i < a.length; i += 2) o.push([a[i], a[i + 1]]); return o; };
// A path of cubics -> n points at equal steps along it.
function ring(d, n = N) {
  const p = pts(d), L = [p[0]]; for (let i = 1; i < p.length; i += 3) for (let k = 1; k <= 60; k++) { const t = k / 60, u = 1 - t, [a, b, c, e] = [p[i - 1], p[i], p[i + 1], p[i + 2]]; L.push([0, 1].map((x) => u * u * u * a[x] + 3 * u * u * t * b[x] + 3 * u * t * t * c[x] + t * t * t * e[x])); }
  const at = [0]; for (let i = 1; i < L.length; i++) at.push(at[i - 1] + Math.hypot(L[i][0] - L[i - 1][0], L[i][1] - L[i - 1][1]));
  const out = []; let j = 1; for (let i = 0; i < n; i++) { const s = at[at.length - 1] * i / n; while (at[j] < s) j++; const t = (s - at[j - 1]) / (at[j] - at[j - 1] || 1); out.push([mix(L[j - 1][0], L[j][0], t), mix(L[j - 1][1], L[j][1], t)]); }
  return out;
}
const smooth = (P, closed = true) => { const m = P.length, g = (i) => closed ? P[(i + m) % m] : P[clamp(i, 0, m - 1)]; let d = `M${n1(P[0][0])} ${n1(P[0][1])}`;
  for (let i = 0; i < (closed ? m : m - 1); i++) { const a = g(i - 1), b = g(i), c = g(i + 1), e = g(i + 2); d += `C${n1(b[0] + (c[0] - a[0]) / 6)} ${n1(b[1] + (c[1] - a[1]) / 6)} ${n1(c[0] - (e[0] - b[0]) / 6)} ${n1(c[1] - (e[1] - b[1]) / 6)} ${n1(c[0])} ${n1(c[1])}`; } return closed ? d + "Z" : d; };
const polar = (r, cx = 256, cy = 256) => Array.from({ length: N }, (_, i) => { const a = i / N * TAU; return [cx + r(a) * Math.cos(a), cy + r(a) * Math.sin(a)]; });
const poly = (sides, R, soft, turn = 0) => polar((a) => { const s = TAU / sides, q = ((a + turn) % s + s) % s - s / 2; return mix(R, R * Math.cos(s / 2) / Math.cos(q) * 1.1, soft); });
const soften = (P, k) => { for (; k--;) P = P.map((p, i) => { const a = P[(i + N - 1) % N], b = P[(i + 1) % N]; return [(a[0] + 2 * p[0] + b[0]) / 4, (a[1] + 2 * p[1] + b[1]) / 4]; }); return P; };
const BALLS = [polar(() => 158), soften(poly(3, 196, .62, .52), 26), soften(poly(6, 170, .9), 8), polar((a) => 158 * (1 - .1 * Math.sin(a) * Math.sin(a) + .07 * Math.cos(a)))];
const DOT = polar(() => 40), BAR = ring("M330 130C330 190 306 300 296 330C288 356 224 356 216 330C206 300 182 190 182 130C182 20 330 20 330 130");

// The face is the same in all: near eye, far eye, the thin cut behind the jaw. at = where the near eye sits, s = its size.
const CUT = [pts("123 238 125 253 131 274 146 299 174 325 212 351 252 365 290 372 350 377"), pts("123 238 119 262 124 292 142 321 171 347 206 367 246 380 300 390 364 400")];
const KINDS = {
  gecko: { at: [253, 300], s: 1, box: [4, 24, 447, 374], tipW: 20, tail: 1, spikes: ["136 318 -116 258 132 30 66 128 112 190"], body: "M447 300C447 344 405 374 325 374C285 374 245 373 201 368C120 350 64 300 64 239C64 180 108 139 186 139C235 139 265 149 300 162C350 181 447 240 447 300" },
  chameleon: { at: [255, 368], s: 1, box: [64, 70, 449, 443], tip: [112, 120], body: "M449 372C449 415 410 443 330 443C285 443 250 443 211 441C120 428 62 375 62 305C62 250 96 215 95 165C94 130 72 122 72 96C72 76 92 68 117 70C187 76 228 170 285 221C310 241 345 250 390 289C425 320 449 345 449 372" },
  frilled: { at: [290, 318], s: .83, box: [64, 75, 448, 437], frill: [240, 256, 175], body: "M448 323C448 360 410 379 345 379C270 379 174 340 174 258C174 222 190 205 215 199C260 188 310 199 340 214C400 248 448 285 448 323",
    cut: [pts("212 194 183 226 174 263 184 300 212 332 251 360 302 374 352 380 410 372"), pts("212 194 172 220 160 263 170 305 192 334 226 364 285 384 352 391 420 398")] },
  iguana: { at: [266, 293], s: .93, box: [65, 98, 447, 415], tipW: 9, body: "M447 312C447 346 405 366 330 366C305 366 285 366 272 372C258 394 224 415 185 415C120 415 75 355 75 300C75 250 95 230 98 205C105 165 180 138 245 142C290 145 320 160 345 175C400 212 447 270 447 312",
    spikes: ["327 166 308 108 248 103 258 120 255 145", "258 142 226 94 161 102 180 118 182 150", "185 148 140 120 98 145 117 154 127 178", "130 175 90 168 69 194 97 206 98 228"] },
  bearded: { at: [265, 267], s: .93, box: [66, 128, 447, 388], tipW: 9, low: 1, cut: [pts("146 216 151 246 166 268 189 289 238 318 290 330"), pts("146 216 144 242 154 270 180 302 224 325 290 330")], body: "M447 267C447 300 420 325 380 334C345 342 320 342 292 352C240 362 180 335 140 296C118 275 102 255 102 232C106 190 140 128 222 128C300 128 340 150 390 182C420 210 447 240 447 267",
    spikes: ["154 164 104 203 71 228 78 244 110 252", "103 246 92 262 76 272 88 292 130 298", "126 292 118 310 104 320 118 335 178 335", "172 330 170 348 160 362 186 372 236 354", "231 350 233 370 232 381 256 388 296 356", "290 352 296 372 304 382 334 350 366 324"] },
  horned: { at: [260, 324], s: .93, box: [66, 122, 447, 396], tipW: 20, body: "M447 324C447 366 400 393 325 393C290 393 270 395 228 396C140 385 86 345 86 300C86 265 105 225 150 205C190 187 240 183 275 190C330 203 360 222 390 247C425 280 447 300 447 324",
    spikes: ["266 196 254 155 243 128 234 155 222 196", "202 196 170 176 144 159 152 190 160 222", "146 236 110 241 78 247 96 257 116 268"] },
};
for (const k in KINDS) { const K = KINDS[k], [x0, y0, x1, y1] = K.box, S = Math.min(1.24, 468 / Math.max(x1 - x0, y1 - y0)), cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, f = ([x, y]) => [(x - cx) * S + 256, (y - cy) * S + 256];
  K.S = S * K.s; K.ring = ring(K.body).map(f); K.eye = f(K.at); K.far = f([K.at[0] + 93 * K.s, K.at[1] - 103 * K.s]);
  K.cuts = (K.cut || CUT.map((c) => c.map(([x, y]) => [K.at[0] + (x - 253) * K.s, K.at[1] + (y - 300) * K.s]))).map((c) => c.map(f));
  K.spk = (K.spikes || []).map((s) => pts(s).map(f)); K.fr = K.frill && [...f(K.frill), K.frill[2] * S]; K.w = (K.tipW || 0) * S; const near = (q) => K.ring.reduce((b, p, i) => { const d = Math.hypot(p[0] - q[0], p[1] - q[1]); return d < b[1] ? [i, d] : b; }, [0, 1e9])[0]; K.ride = K.spk.map((P) => near([(P[0][0] + P[4][0]) / 2, (P[0][1] + P[4][1]) / 2])); K.rideFar = near(K.far);
  K.snout = f([x1 - 12, K.at[1] + 22]); }

const SVG = "http://www.w3.org/2000/svg", make = (tag, at, into) => { const e = document.createElementNS(SVG, tag); for (const k in at) e.setAttribute(k, at[k]); into?.append(e); return e; };
let ids = 0;
class LizardHead {
  constructor(host, { kind = "gecko", live = false, seed } = {}) {
    Object.assign(this, { t: 0, state: "idle", since: 0, K: KINDS[kind], kind, x: {}, v: {}, pitch: 0, pv: 0, y: 0, yv: 0, acts: [], small: live ? 0 : 1, live, did: new Set(), next: 1.2, seed: seed ?? (ids * 7919 + 13) });
    const id = "bot-head-" + ++ids, s = this.svg = make("svg", { viewBox: "0 0 512 512" }, host), defs = make("defs", {}, s);
    const m = make("mask", { id: id + "m", maskUnits: "userSpaceOnUse", x: -200, y: -200, width: 912, height: 912 }, defs); make("rect", { x: -200, y: -200, width: 912, height: 912, fill: "#fff" }, m);
    this.e = { cut: make("path", { fill: "#000" }, m), gap: make("path", { fill: "#000", stroke: "#000", "stroke-width": 26, "stroke-linejoin": "round" }, m), clip: make("path", {}, make("clipPath", { id: id + "c" }, defs)) };
    const all = this.e.all = make("g", { fill: "currentColor" }, s), E = this.e, P = (at, into = all) => make("path", at, into);
    E.back = P({}); E.tongue = P({ fill: "none", stroke: "currentColor", "stroke-linecap": "round", "stroke-linejoin": "round" }); const masked = make("g", { mask: `url(#${id}m)` }, all); E.frill = P({}, masked); E.far = make("ellipse", { class: "eye" }, masked); E.spikes = P({ stroke: "currentColor", "stroke-linejoin": "round" }, masked); E.skin = P({}, masked);
    E.near = P({ class: "eye", "stroke-linejoin": "round", "stroke-linecap": "round" }, make("g", { "clip-path": `url(#${id}c)` }, masked)); E.front = P({});
    E.dots = [0, 1, 2].map(() => make("circle", { r: 0 }, all));
    this.p = this.K.ring.map(([x, y]) => [x, y, 0, 0]); this.goal(); for (const k in this.g) { this.x[k] = this.g[k][0]; this.v[k] = 0; } this.draw();
  }
  rand() { this.seed = (this.seed * 16807 + 11) % 2147483647; return this.seed / 2147483647; }
  set(state) { if (state !== this.state) { this.state = state; this.since = this.t; this.did = new Set(); this.acts = []; } return this; }
  act(name, secs) { this.acts.push({ name, from: this.t, to: this.t + (secs || { blink: .13, wink: .5, tongue: .5, look: .9, surprise: .8, shake: .6, nod: .6 }[name] || .5), side: this.rand() < .5 ? -1 : 1 }); }
  doing(name) { const a = this.acts.find((a) => a.name === name); return a && { q: this.t - a.from, u: (this.t - a.from) / (a.to - a.from), side: a.side }; }
  once(at, f) { if (this.t - this.since >= at && !this.did.has(at)) { this.did.add(at); f(); } }
  // Every state says only where things should be: [where, stiffness, damping].
  goal() {
    const q = this.t - this.since, s = this.state, w = (T, p = 0) => Math.sin((this.t / T + p) * TAU), K = this.K;
    const o = { k: 1, rot: 0, x: 0, sy: 1, top: 1, low: 1, eye: 1, far: 1, lx: 0, ly: 0, cut: 1, crest: 1, flare: 0, tongue: 0, tail: 0, dots: 0, bang: 0, farUp: 1 };
    this.to = K.ring; this.ball = 0;
    const shut = () => { o.top = .12; o.low = .12; o.farUp = .25; };
    if (s === "idle" && this.live) { o.sy = 1 + w(3.4) * .012; o.flare = w(3.4, .1) * .05; }
    if (s === "typing") { const c = q % 3.1; if (c < 2.1) { this.to = DOT; Object.assign(o, { eye: 0, far: 0, cut: 0, crest: 0, dots: 1 }); } }
    if (s === "working") { const c = Math.floor(q / .86); this.to = BALLS[c % 4]; this.ball = 1; Object.assign(o, { k: .84, cut: 0, crest: 0, tail: 1, rot: w(1.72) * 9, farUp: .55 }); }
    if (s === "done") { o.flare = q < 1.5 ? .5 * Math.exp(-q) : 0; if (q > .12 && q < 1.7) { o.top = 1; o.low = -.52; o.farUp = .6; } o.rot = this.y < -3 ? -9 : 0; }
    if (s === "alert") { const c = q % 3.4; if (c < 1.9) { this.to = BAR; Object.assign(o, { cut: 0, crest: 0, far: 0, bang: 1, eye: 0, rot: c > .5 && c < 1.1 ? w(.17) * 5 : 0 }); } else { o.flare = .45; o.eye = 1.12; o.rot = c > 2.5 && c < 2.9 ? 8 : 0; } }
    if (s === "listening") { o.rot = -11 + w(1.5) * 2; o.flare = .5 + w(.75) * .14; o.ly = -8; o.lx = 6; o.eye = 1.08; }
    const b = this.doing("blink"), wi = this.doing("wink"), l = this.doing("look"), t = this.doing("tongue"), su = this.doing("surprise"), sh = this.doing("shake"), no = this.doing("nod");
    if (b) shut(); if (wi) { o.top = 1; o.low = -.55; o.rot -= 5; } if (l) { o.lx = l.side * 30; o.ly = l.side * 9; o.rot += l.side * 4; } if (t) { o.tongue = t.u > .15 && t.u < .7 ? 1 : 0; o.x = t.u < .15 ? -14 : 4; o.flare += .15; }
    if (su) { o.eye = 1.25; o.far = 1.2; o.flare = .6; o.sy = 1.07; } if (sh) o.x = Math.sin(sh.q * 34) * 18 * (1 - sh.u); if (no) o.rot += Math.sin(no.u * TAU) * 9;
    const soft = { k: [19, .48], rot: [17, .38], x: [34, .5], sy: [22, .26], top: [62, .9], low: [62, .9], farUp: [44, .8], eye: [24, .5], far: [24, .5], lx: [26, .62], ly: [26, .62], cut: [20, .9], flare: [15, .3], tongue: [46, .62], tail: [9, 1], dots: [24, .55], bang: [22, .42] };
    if (this.home === false) o.cut = 0;
    const g = this.g = {}; for (const k in o) if (k !== "crest") g[k] = [o[k], ...(k === "tail" && !o[k] ? [24, 1] : soft[k])];
    for (let i = 0; i < 7; i++) g["c" + i] = o.crest && this.home !== false ? [1, 25 - i * 2, .36] : [0, 46, 1]; // one after another
    return g;
  }
  step(d) {
    this.t += d; const s = this.state, q = this.t - this.since; this.acts = this.acts.filter((a) => a.to > this.t);
    if (s === "idle" && this.live && this.t > this.next) { const r = this.rand(); this.act(r < .42 ? "blink" : r < .72 ? "look" : r < .86 ? "tongue" : r < .94 ? "nod" : "wink"); if (r < .12) this.twice = this.t + .22; this.next = this.t + 1.1 + this.rand() * 2.4; }
    if (this.twice && this.t > this.twice) { this.twice = 0; this.act("blink"); }
    if ((s === "listening" || s === "alert") && Math.floor(this.t / 2.3) !== Math.floor((this.t - d) / 2.3)) this.act("blink");
    if (s === "working") { const c = q % .86; this.pv += ((c < .62 ? 12.4 : 3) - this.pv) * Math.min(1, d * 9); }
    else { const T = Math.ceil((this.pitch - .5) / TAU) * TAU; this.pv += ((T - this.pitch) * 130 - this.pv * 17) * d; }
    this.pitch += this.pv * d;
    if (s === "done") { this.once(.02, () => { this.v.sy -= 5; }); this.once(.16, () => { this.yv = -900; this.v.sy += 6; }); this.once(.95, () => { this.yv = -480; }); }
    if (s === "alert" && q % 3.4 < d * 1.5) { this.yv = -430; this.v.sy += 4; }
    if ((s === "done" && q > 1.9) || (s === "listening" && q > 1.6)) this.set("idle");
    if (s === "typing" && q % 3.1 >= 2.1 && q % 3.1 < 2.1 + d) this.v.sy += 3;
    if (this.y < 0 || this.yv < 0) { this.yv += 4300 * d; this.y += this.yv * d; if (this.y >= 0) { this.v.sy -= Math.min(5.5, this.yv * .0062); this.v.flare += this.yv * .004; this.y = 0; this.yv = 0; } }
    this.goal(); for (const k in this.g) { const [to, w, z] = this.g[k]; this.v[k] += ((to - this.x[k]) * w * w - 2 * z * w * this.v[k]) * d; this.x[k] += this.v[k] * d; }
    const K0 = this.K.ring, calm = this.to === DOT ? 27 : 22; let far = 0;
    for (let i = 0; i < N; i++) { const p = this.p[i]; far += Math.hypot(K0[i][0] - p[0], K0[i][1] - p[1]) / N; } this.home = far < 42;
    for (let i = 0; i < N; i++) { const p = this.p[i], [tx, ty] = this.to[i], w = calm + 1.6 * Math.sin(i / N * TAU * 2 + 1), c = 2 * (this.to === K0 ? .5 : .74) * w; p[2] += ((tx - p[0]) * w * w - c * p[2]) * d; p[3] += ((ty - p[1]) * w * w - c * p[3]) * d; p[0] += p[2] * d; p[1] += p[3] * d; }
  }
  run(d) { const n = Math.max(1, Math.round(d * 240)); for (let i = 0; i < n; i++) this.step(d / n); this.draw(); }
  tails() { // two tails on one orbit; the near half passes in front of the ball
    const a = this.x.tail, back = [], front = []; if (a < .02) return ["", ""]; const M = 30, len = 3.9 * a, tilt = -.42 + Math.sin(this.t * .9) * .3;
    for (const ph of [0]) { const P = []; for (let i = 0; i <= M; i++) { const u = i / M, th = this.t * 6.4 + ph - len * (1 - u), x = 226 * Math.cos(th), y = 74 * Math.sin(th); P.push([256 + x * Math.cos(tilt) - y * Math.sin(tilt), 256 + x * Math.sin(tilt) + y * Math.cos(tilt), Math.sin(th), 25 * a * Math.pow(u, .8) * (1 + .22 * Math.sin(th))]); }
      let run = []; const flush = (f) => { if (run.length > 1) { const L = [], R = []; run.forEach((p, i) => { const A = run[Math.max(0, i - 1)], B = run[Math.min(run.length - 1, i + 1)], h = Math.hypot(B[0] - A[0], B[1] - A[1]) || 1, nx = -(B[1] - A[1]) / h * p[3], ny = (B[0] - A[0]) / h * p[3]; L.push([p[0] + nx, p[1] + ny]); R.push([p[0] - nx, p[1] - ny]); });
        const e = run[run.length - 1], r = n1(Math.max(.1, e[3])), z = R[R.length - 1]; f.push(smooth(L, false) + `A${r} ${r} 0 0 0 ${n1(z[0])} ${n1(z[1])}` + smooth(R.reverse(), false).replace("M", "L") + "Z"); } };
      P.forEach((p, i) => { const f = p[2] >= 0; if (i && f !== (P[i - 1][2] >= 0)) { run.push(p); flush(f ? back : front); run = []; } run.push(p); }); flush(P[M][2] >= 0 ? front : back); }
    return [back.join(""), front.join("")];
  }
  draw() {
    const X = this.x, K = this.K, E = this.e, S = K.S, sy = clamp(X.sy, .72, 1.3), sx = 1 / Math.sqrt(sy), k = Math.max(0, X.k), A = (e, n, v) => e.setAttribute(n, v), base = 470;
    A(E.all, "transform", `translate(${n1(256 + X.x)} ${n1(base + this.y * .5)}) scale(${(sx).toFixed(3)} ${(sy).toFixed(3)}) translate(0 ${256 - base}) rotate(${X.rot.toFixed(2)}) scale(${k.toFixed(3)}) translate(-256 -256)`);
    const skin = smooth(this.p); A(E.skin, "d", skin); A(E.clip, "d", skin);
    const open = clamp(X.cut, 0, 1), [I, O] = K.cuts, lx = X.lx * .35, mid = (p, i) => [mix(I[i][0], O[i][0], .5) + lx, mix(I[i][1], O[i][1], .5)], a = I.map((p, i) => { const m = mid(p, i); return [mix(m[0], p[0] + lx, open), mix(m[1], p[1], open)]; }), b = O.map((p, i) => { const m = mid(p, i); return [mix(m[0], p[0] + lx, open), mix(m[1], p[1], open)]; });
    A(E.cut, "d", open < .03 ? "" : smooth(a, false) + smooth(b.reverse(), false).replace("M", "L") + "Z");
    // crest
    A(E.spikes, "stroke-width", n1(K.w)); A(E.spikes, "d", K.spk.map((P, i) => { const l = X["c" + i]; if (l < .03) return ""; const c = [(P[0][0] + P[4][0]) / 2, (P[0][1] + P[4][1]) / 2], g = Math.max(0, l * (1 + X.flare * .32)), r = (K.low ? -1 : 1) * (X.flare * .2 - this.v.rot * .0012) + (this.live ? Math.sin(this.t * 2 + i * .8) * .015 : 0), C = Math.cos(r), Z = Math.sin(r), inw = [mix(c[0], 256, .25), mix(c[1], 256, .25)];
      const at = this.p[K.ride[i]], h0 = K.ring[K.ride[i]], mx = at[0] - h0[0], my = at[1] - h0[1], f = ([x, y], e) => { const dx = (x - c[0]) * (e ? Math.min(1, l) : g), dy = (y - c[1]) * (e ? Math.min(1, l) : g); return e ? `${n1(c[0] + dx + mx)} ${n1(c[1] + dy + my)}` : `${n1(c[0] + dx * C - dy * Z + mx)} ${n1(c[1] + dx * Z + dy * C + my)}`; }; return `M${f(P[0], 1)}Q${f(P[1])} ${f(P[2])}Q${f(P[3])} ${f(P[4], 1)}L${n1(inw[0] + mx)} ${n1(inw[1] + my)}Z`; }).join(""));
    if (K.fr) { const [cx, cy, R] = K.fr, l = Math.max(0, mix(.3, 1, X.c0) * (1 + X.flare * .13)); A(E.frill, "d", X.c0 < .05 ? "" : smooth(Array.from({ length: 80 }, (_, i) => { const a = i / 80 * TAU, r = R * l * (1 + (.045 + X.flare * .03) * Math.cos(a * 10 + X.flare * .9 - this.v.rot * .004) + .012 * Math.sin(a * 2 + (this.live ? this.t * 2 : 0))); return [cx + r * Math.cos(a), cy + r * Math.sin(a)]; }))); }
    // eyes on a ball: pitch rolls them over the edge and back
    const big = 1 + this.small * .22, roll = ((this.pitch % TAU) + TAU) % TAU, tumble = clamp(Math.min(roll, TAU - roll) * 2.5, 0, 1), c0 = this.ball ? 1 : tumble, bar = clamp(X.bang, 0, 1);
    let ex = mix(mix(K.eye[0], 268, c0), 262, bar) + X.lx, ey = mix(mix(K.eye[1], 276, c0), 128, bar) + X.ly, es = Math.max(0, X.eye) * big * S, sc = 1;
    if (roll > .01) { const a0 = Math.asin(clamp((ey - 256) / 165, -.9, .9)), a = a0 + roll; ey = 256 + 165 * Math.sin(a); sc = Math.cos(a) / Math.cos(a0); es *= 1 + .35 * Math.max(0, Math.sin(roll)) * (sc > 0 ? 1 : 0); }
    const rx = 58 * es, ry = 36 * es * clamp(sc, 0, 1.2), kx = rx * .5523, t = X.top, l = X.low, H = (h) => `C${n1(-rx)} ${n1(-h * .5523)} ${n1(-kx)} ${n1(-h)} 0 ${n1(-h)}`;
    A(E.near, "d", sc <= .02 || es < .02 ? "" : `M${n1(-rx)} 0${H(ry * t)}C${n1(kx)} ${n1(-ry * t)} ${n1(rx)} ${n1(-ry * t * .5523)} ${n1(rx)} 0C${n1(rx)} ${n1(ry * l * .5523)} ${n1(kx)} ${n1(ry * l)} 0 ${n1(ry * l)}C${n1(-kx)} ${n1(ry * l)} ${n1(-rx)} ${n1(ry * l * .5523)} ${n1(-rx)} 0Z`);
    A(E.near, "stroke-width", n1(clamp(1.1 - (t + l) * .6, 0, 1) * 9 * es)); A(E.near, "transform", `translate(${n1(ex)} ${n1(ey)}) rotate(${n1(17 * (1 - bar))})`);
    const fr = 47 * S * Math.max(0, X.far) * (1 + this.small * .12), dn = (1 - clamp(X.farUp, 0, 1.1)) * 62 * S, up = Math.cos(roll), fp = this.p[K.rideFar], f0 = K.ring[K.rideFar], fx = K.far[0] + fp[0] - f0[0], fy = K.far[1] + fp[1] - f0[1];
    A(E.far, "cx", n1(fx + X.lx * .7 - dn * .35)); A(E.far, "cy", n1(256 + (fy - 256) * (up > 0 ? up : up * .2) + X.ly * .6 + dn)); A(E.far, "rx", n1(fr)); A(E.far, "ry", n1(fr * .97));
    // tongue, tail, dots, badge
    const T = Math.max(0, X.tongue), [sx0, sy0] = K.snout, q = Math.sin(this.t * 38) * 7 * T, tx = sx0 + 70 * T, ty = sy0 + 8 + q; A(E.tongue, "stroke-width", 15); A(E.tongue, "d", T < .05 ? "" : `M${n1(sx0 - 12)} ${n1(sy0)}Q${n1(sx0 + 36 * T)} ${n1(sy0 + 14)} ${n1(tx)} ${n1(ty)}M${n1(tx)} ${n1(ty)}l${n1(22 * T)} ${n1(-14 * T)}M${n1(tx)} ${n1(ty)}l${n1(23 * T)} ${n1(9 * T)}`);
    const [bk, ft] = this.tails(); A(E.back, "d", bk); A(E.front, "d", ft); A(E.gap, "d", ft);
    const wave = (i) => Math.sin((this.t / .9 - i * .17) * TAU); [-1, 1].forEach((d, i) => { A(E.dots[i], "cx", 256 + d * 128 * clamp(X.dots, 0, 1.2)); A(E.dots[i], "cy", n1(256 - 20 * wave(i ? 2 : 0))); A(E.dots[i], "r", n1(40 * Math.max(0, X.dots) * (X.dots > .04 ? 1 : 0))); });
    if (X.dots > .5) A(E.skin, "transform", `translate(0 ${n1(-20 * wave(1) * (X.dots - .5) * 2)})`); else E.skin.removeAttribute("transform");
    A(E.dots[2], "cx", 256); A(E.dots[2], "cy", n1(mix(330, 428, X.bang))); A(E.dots[2], "r", n1(X.bang < .04 ? 0 : 44 * X.bang));
  }
}

// One clock for all the heads. A head is in it only while it moves, so a list at rest draws nothing;
// one that nobody sees waits.
const moving = new Set(), still = matchMedia("(prefers-reduced-motion: reduce)");
let asked = false, last = 0;
const seen = (head) => { const r = head.svg.checkVisibility?.() === false ? null : head.svg.getBoundingClientRect(); return !!r && r.width > 0 && r.bottom > -40 && r.top < innerHeight + 40; };
const ask = () => { if (!asked && moving.size) { asked = true; requestAnimationFrame(tick); } };
function tick(now) {
  asked = false;
  const d = (now - last) / 1000;
  if (d < .012) return ask(); // 60 a second is enough on a 120 Hz screen
  last = now;
  const shown = [...moving].filter((h) => { if (!h.svg.isConnected || still.matches) { moving.delete(h); return false; } return seen(h); });
  for (const h of shown) { h.run(Math.min(d, .034)); if (h.rests()) moving.delete(h); }
  if (shown.length) ask(); else if (moving.size) setTimeout(ask, 400);
}
Object.assign(LizardHead.prototype, {
  rests() { return this.state === "idle" && !this.live && !this.acts.length && !this.y && Math.abs(this.pv) < .02 && Object.keys(this.v).every((k) => Math.abs(this.v[k]) < .02 && Math.abs(this.g[k][0] - this.x[k]) < .02) && this.p.every((p) => Math.abs(p[2]) + Math.abs(p[3]) < 2); },
  wake() { if (!still.matches) { moving.add(this); setTimeout(ask); } return this; }, // once the tile is in the page
  // A tile drawn again goes on where the old one was.
  follow(old) {
    if (!old || old === this || old.kind !== this.kind) return this;
    for (const k of ["t", "state", "since", "pitch", "pv", "y", "yv", "next", "seed"]) this[k] = old[k];
    Object.assign(this, { x: { ...old.x }, v: { ...old.v }, p: old.p.map((p) => [...p]), acts: old.acts.map((a) => ({ ...a })), did: new Set(old.did), home: old.home });
    this.goal(); this.draw();
    return this.rests() ? this : this.wake();
  },
});
window.__botFaces = Object.keys(KINDS);
window.__botHead = (host, kind, how) => new LizardHead(host, { kind: KINDS[kind] ? kind : "gecko", ...how });
})();
