// Draws the bots' faces: twelve flat lizards, each from parts that move by themselves (bots.css).
//   node Web/faces.mjs     writes Web/pwa/faces.js, which app.js reads. Change the lizards here.
import { writeFileSync } from "fs";
const n = (v) => +v.toFixed(1);
// A limb along a line through the points, thick at the start and thin at the end, with a round tip.
function limb(pts, w0, w1, ease = 1) {
  const P = [], at = (i) => pts[Math.max(0, Math.min(pts.length - 1, i))];
  for (let i = 0; i < pts.length - 1; i++) for (let k = 0; k < 8; k++) {
    const t = k / 8, [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    P.push([0, 1].map((x) => .5 * (2 * b[x] + (c[x] - a[x]) * t + (2 * a[x] - 5 * b[x] + 4 * c[x] - d[x]) * t * t + (3 * b[x] - a[x] - 3 * c[x] + d[x]) * t ** 3)));
  }
  P.push(at(pts.length - 1));
  const L = [], R = [];
  P.forEach((p, i) => {
    const a = P[Math.max(0, i - 1)], b = P[Math.min(P.length - 1, i + 1)], h = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, w = (w0 + (w1 - w0) * (i / (P.length - 1)) ** ease) / 2;
    const x = -(b[1] - a[1]) / h * w, y = (b[0] - a[0]) / h * w;
    L.push([p[0] + x, p[1] + y]); R.push([p[0] - x, p[1] - y]);
  });
  const thin = (A) => A.filter((_, i) => i % 4 === 0 || i === A.length - 1);
  const curve = (A) => A.slice(1).map((p, i) => { const a = A[Math.max(0, i - 1)], b = A[i], d = A[Math.min(A.length - 1, i + 2)]; return `C${n(b[0] + (p[0] - a[0]) / 6)} ${n(b[1] + (p[1] - a[1]) / 6)} ${n(p[0] - (d[0] - b[0]) / 6)} ${n(p[1] - (d[1] - b[1]) / 6)} ${n(p[0])} ${n(p[1])}`; }).join("");
  const l = thin(L), r = thin(R).reverse();
  return `<path d="M${n(l[0][0])} ${n(l[0][1])}${curve(l)}A${n(w1 / 2)} ${n(w1 / 2)} 0 0 0 ${n(r[0][0])} ${n(r[0][1])}${curve(r)}A${n(w0 / 2)} ${n(w0 / 2)} 0 0 0 ${n(l[0][0])} ${n(l[0][1])}Z"/>`;
}
const oval = (x, y, a, b = a, turn = 0) => `<ellipse cx="${n(x)}" cy="${n(y)}" rx="${n(a)}" ry="${n(b)}"${turn ? ` transform="rotate(${turn} ${n(x)} ${n(y)})"` : ""}/>`;
// A foot: a short leg and three round toes, as on our lizard.
const foot = (x, y, from = [x - 2, y - 14], w = 9) => limb([from, [x, y - 4], [x, y - 2]], w + 2, w) + [-5.4, 0, 5.4].map((d) => oval(x + d + 1.5, y - (d ? .6 : 0) - .4, 3.5)).join("");
const g = (cls, inner, at) => `<g class="${cls}"${at ? ` style="transform-origin:${at[0]}px ${at[1]}px"` : ""}>${inner}</g>`;
const two = (inner) => g("two", inner);
const spike = (x, y, turn, len, w) => `<path transform="translate(${n(x)} ${n(y)}) rotate(${n(turn)})" d="M${-w} 3Q${n(-w * .55)} ${n(-len * .5)} ${-2.2} ${n(-len + 2)}Q0 ${n(-len - 1.4)} 2.2 ${n(-len + 2)}Q${n(w * .55)} ${n(-len * .5)} ${w} 3Z"/>`;
// The eyes look out of the head to the upper right, as Grok's do.
const eyes = (x, y, s = 1, gap = 14) => g("eyes", [0, gap * s].map((d) => `<g class="eye" style="transform-origin:${n(x + d)}px ${n(y)}px"><rect x="${n(x + d - 3.6 * s)}" y="${n(y - 8.5 * s)}" width="${n(7.2 * s)}" height="${n(17 * s)}" rx="${n(3.6 * s)}" transform="rotate(12 ${n(x + d)} ${n(y)})"/></g>`).join(""), [x + gap * s / 2, y]);
// A lizard's head from the side: a round skull and a soft snout to the right.
const skull = (x, y, s = 1) => `<path d="M${n(x - 27 * s)} ${n(y + 1 * s)}C${n(x - 27 * s)} ${n(y - 17 * s)} ${n(x - 14 * s)} ${n(y - 26 * s)} ${n(x + 1 * s)} ${n(y - 26 * s)}C${n(x + 15 * s)} ${n(y - 26 * s)} ${n(x + 23 * s)} ${n(y - 17 * s)} ${n(x + 29 * s)} ${n(y - 6 * s)}C${n(x + 36 * s)} ${n(y + 5 * s)} ${n(x + 32 * s)} ${n(y + 19 * s)} ${n(x + 18 * s)} ${n(y + 21 * s)}C${n(x + 8 * s)} ${n(y + 23 * s)} ${n(x - 6 * s)} ${n(y + 25 * s)} ${n(x - 14 * s)} ${n(y + 21 * s)}C${n(x - 23 * s)} ${n(y + 17 * s)} ${n(x - 27 * s)} ${n(y + 9 * s)} ${n(x - 27 * s)} ${n(y + 1 * s)}Z"/>`;
const spiral = (cx, cy, r0, r1, from, turns) => Array.from({ length: 13 }, (_, i) => { const t = i / 12, a = (from + turns * 360 * t) * Math.PI / 180, r = r0 + (r1 - r0) * t; return [cx + r * Math.cos(a), cy + r * Math.sin(a)]; });
const lizard = (tail, legs, body, head, at) => tail + g("legs", legs) + g("trunk", body) + g("head", head, at);

// Spikes along an arc round a point: from and to in degrees, 0 is up, clockwise.
const fan = (cx, cy, rx, ry, from, to, count, len, w) => Array.from({ length: count }, (_, i) => { const a = from + (to - from) * i / (count - 1), r = a * Math.PI / 180; return spike(cx + rx * Math.sin(r), cy - ry * Math.cos(r), a, len * (1 - .25 * Math.abs(i / (count - 1) - .5)), w); }).join("");
const LIZARDS = {
  gecko: lizard(
    g("tail", limb([[42, 78], [24, 82], [9, 70], [7, 50], [17, 36], [28, 40]], 20, 9), [36, 78]),
    foot(36, 92) + foot(62, 92, [58, 76]), oval(48, 75, 22, 15, -8),
    skull(62, 41, 1.08) + eyes(63, 36), [54, 62]),
  chameleon: lizard(
    g("tail", limb([[50, 78], [34, 88], ...spiral(20, 68, 18, 5, 80, 1.2)], 14, 6), [42, 80]),
    foot(48, 92) + foot(70, 92, [66, 76]), oval(56, 74, 19, 15, -12),
    `<path d="M37 48C32 26 34 9 42 6C50 4 60 12 72 22L74 40Z" stroke="currentColor" stroke-width="6" stroke-linejoin="round"/>` + skull(63, 44, 1) + eyes(63, 38), [54, 62]),
  frilled: lizard(
    g("tail", limb([[42, 80], [26, 86], [11, 80], [7, 66], [13, 58]], 16, 8), [36, 82]),
    foot(42, 93) + foot(64, 93, [61, 78]), oval(52, 78, 17, 13),
    g("crest", Array.from({ length: 11 }, (_, i) => { const a = (i * 360 / 11 - 90) * Math.PI / 180; return oval(56 + 28 * Math.cos(a), 40 + 26 * Math.sin(a), 10); }).join("") + oval(56, 40, 29, 27), [56, 44]) + eyes(55, 37, 1.05), [54, 66]),
  horned: lizard(
    g("tail", limb([[38, 80], [20, 82], [8, 72], [9, 60]], 20, 9), [32, 79]),
    foot(34, 92) + foot(64, 92, [60, 78]), oval(48, 76, 25, 16),
    g("crest", fan(60, 46, 24, 22, -72, 44, 5, 21, 8), [58, 40]) + skull(60, 46, 1.02) + eyes(61, 41), [52, 64]),
  iguana: lizard(
    g("tail", limb([[42, 80], [24, 86], [8, 78], [5, 62], [12, 54]], 19, 8), [36, 80]),
    foot(38, 92) + foot(63, 92, [60, 76]), oval(48, 76, 22, 15, -14),
    g("crest", fan(59, 43, 25, 22, -112, 8, 7, 14, 7), [50, 44]) + skull(61, 43, 1.04) + eyes(62, 38), [52, 62]),
  basilisk: lizard(
    g("tail", limb([[42, 68], [26, 73], [12, 66], [5, 50], [9, 38]], 16, 8), [36, 67]),
    g("leg-a", limb([[46, 72], [34, 80], [25, 88]], 11, 9) + [-4, 1.5, 7].map((d) => oval(22 + d * .7, 89 + d * .4, 3.5)).join(""), [46, 70]) + g("leg-b", limb([[54, 72], [67, 80], [70, 90]], 11, 9) + [-4, 1.5, 7].map((d) => oval(71 + d, 92, 3.5)).join(""), [54, 70]),
    oval(49, 68, 19, 13, -18) + limb([[60, 68], [75, 72], [83, 67]], 8, 7.5),
    g("crest", `<path d="M44 48C22 40 14 20 24 12C36 5 58 8 72 22L64 40Z" stroke="currentColor" stroke-width="6" stroke-linejoin="round"/>`, [54, 36]) + skull(65, 41, .98) + eyes(66, 36), [54, 58]),
  leopard: lizard(
    g("tail", limb([[44, 81], [28, 84], [14, 74], [11, 58], [18, 50]], 20, 17, .6) + two(oval(13, 60, 3.4) + oval(23, 73, 4)), [38, 80]),
    foot(42, 92) + foot(66, 92, [62, 78]), oval(52, 77, 21, 14),
    skull(61, 43, 1.08) + two(oval(41, 38, 4) + oval(49, 25, 4.6) + oval(63, 20, 3)) + eyes(65, 38), [52, 64]),
  bearded: lizard(
    g("tail", limb([[40, 80], [22, 84], [8, 74], [8, 60], [16, 54]], 17, 8), [34, 78]),
    foot(34, 92) + foot(56, 92, [54, 78]) + g("wave", limb([[60, 79], [77, 83], [89, 76]], 9, 8.5) + [[85.5, 70.5], [91.5, 69], [96, 73.5]].map(([x, y]) => oval(x, y, 3.6)).join(""), [66, 80]), oval(48, 78, 21, 13),
    g("crest", oval(53, 49, 26, 16) + fan(53, 45, 24, 17, 100, 276, 8, 11, 6.5), [52, 48]) + skull(55, 38, 1.02) + eyes(56, 33), [50, 60]),
  komodo: lizard(
    g("tail", limb([[34, 76], [18, 80], [6, 70], [6, 56], [15, 50]], 20, 9), [28, 74]),
    foot(24, 91, [26, 78]) + foot(43, 92, [41, 78]) + foot(64, 92, [62, 78]), oval(44, 75, 27, 14),
    g("tongue", limb([[82, 60], [92, 62], [97, 58]], 4.4, 3.6) + limb([[90, 61.6], [97, 65.6]], 3.8, 3.4), [82, 60]) + skull(62, 47, 1.06) + eyes(63, 42), [48, 66]),
  draco: lizard(
    g("tail", limb([[50, 74], [50, 87], [59, 94], [70, 90], [71, 81]], 13, 7), [50, 76]),
    g("wing-a", `<path d="M46 56C36 42 18 38 5 44C2 46 3 49 6 51C10 56 10 60 9 66C15 64 20 66 23 73C28 68 36 70 44 78Z" stroke="currentColor" stroke-width="4" stroke-linejoin="round"/>`, [46, 66]) + g("wing-b", `<path d="M54 56C64 42 82 38 95 44C98 46 97 49 94 51C90 56 90 60 91 66C85 64 80 66 77 73C72 68 64 70 56 78Z" stroke="currentColor" stroke-width="4" stroke-linejoin="round"/>`, [54, 66]),
    oval(50, 68, 11, 14), oval(50, 32, 28, 25) + eyes(46, 28), [50, 56]),
  hatchling: g("tail", "") + g("head", oval(50, 38, 31, 29) + eyes(46, 33, 1.05), [50, 70]) + g("shell two", `<path d="M15 63L25 55L35 66L45 56L55 66L65 56L75 66L85 58C89 80 73 95 50 95C27 95 11 80 15 63Z" stroke="currentColor" stroke-width="4" stroke-linejoin="round"/>`, [50, 95]),
  skink: g("tail", limb([[82, 74], [60, 71], [42, 74]], 13, 8), [80, 78]) + g("trunk", limb([[34, 56], [17, 60], [11, 74], [22, 87], [50, 89], [78, 87], [86, 78], [76, 72]], 20, 14)) + g("head", skull(54, 38, 1.08) + eyes(56, 33), [40, 58]),
};
// Shapes of one group that stand next to each other become one path.
const path = (s) => s.replace(/<ellipse cx="([^"]+)" cy="([^"]+)" rx="([^"]+)" ry="([^"]+)"\/>/g, (_, x, y, a, b) => `<path d="M${n(x - a)} ${y}a${a} ${b} 0 1 0 ${n(2 * a)} 0a${a} ${b} 0 1 0 ${n(-2 * a)} 0Z"/>`).replace(/<path d="([^"]+)"\/>(?:<path d="([^"]+)"\/>)+/g, (m) => `<path d="${[...m.matchAll(/d="([^"]+)"/g)].map((x) => x[1]).join("")}"/>`).replace(/ -/g, "-").replace(/([ a-zA-Z-])0\.(\d)/g, "$1.$2");
for (const k in LIZARDS) LIZARDS[k] = path(LIZARDS[k]);
const file = new URL("pwa/faces.js", import.meta.url);
writeFileSync(file, "// Made by Web/faces.mjs: change the lizards there.\nwindow.__botFaceParts = {\n" + Object.entries(LIZARDS).map(([k, v]) => `  ${k}: ${JSON.stringify(v).replace(/\\"/g, "'").replace(/^"|"$/g, "`")},\n`).join("") + "};\n");
