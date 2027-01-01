  // ---- Lizard Crew: the sign beside the working line (Web/pwa/working-line.inc.js) -------------
  // build.sh puts this into Studio's chat.js, inside its scope. 48 equal dots on a small canvas: a
  // ball while the agent thinks, and a sign for each thing it does (a lens, an eye, a pencil…). What
  // moves in a sign is the work. From one to the next the dots fly, each at its own pace.
  const botWork = (() => {
    const { sin, cos, exp, abs, min, max, hypot, floor, sqrt, PI } = Math, TAU = PI * 2, N = 48;
    const clamp = (v, a = 0, b = 1) => min(b, max(a, v)), ease = (v) => v * v * (3 - 2 * v), fr = (v) => ((v % 1) + 1) % 1;
    const wave = (v, p = 2) => (0.5 + 0.5 * sin(v)) ** p, near = (z) => clamp(z * 0.5 + 0.5);
    const still = matchMedia("(prefers-reduced-motion: reduce)");
    // --control-primary, and the light a lit dot goes to.
    const GREEN = [16, 185, 129], LIT = [167, 243, 208];
    const color = (k, [dim, lit]) => `rgb(${dim.map((v, i) => Math.round(v + (lit[i] - v) * k))})`;

    // The ball: dots spread evenly over a sphere, seen from a little above.
    const fib = (n) => Array.from({ length: n }, (_, i) => { const y = 1 - 2 * (i + 0.5) / n, r = sqrt(1 - y * y), f = i * 2.399963; return [cos(f) * r, y, sin(f) * r]; });
    const BALL = fib(N), front = (z) => clamp((z + 0.22) / 0.34);
    const turnX = ([x, y, z], a) => [x, y * cos(a) - z * sin(a), y * sin(a) + z * cos(a)];
    const turnY = ([x, y, z], a) => [x * cos(a) + z * sin(a), y, z * cos(a) - x * sin(a)];
    const ball = (p, a) => turnX(turnY(p, -a), 0.42);

    // The signs, -1 to 1 both ways. GAP is between two dots, BODY the light of what stands still.
    const GAP = 0.3, BODY = 0.42;
    function along(pts, n) { // n dots at even steps on a line through pts
      const len = [0];
      for (let i = 1; i < pts.length; i++) len.push(len[i - 1] + hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      return Array.from({ length: n }, (_, k) => {
        const d = len[len.length - 1] * k / (n - 1);
        let i = 1;
        while (i < pts.length - 1 && len[i] < d) i++;
        const u = (d - len[i - 1]) / (len[i] - len[i - 1]);
        return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * u, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * u];
      });
    }
    const LID = along(Array.from({ length: 41 }, (_, i) => { const x = -1 + i / 20; return [x * 0.98, -0.62 * (1 - x * x)]; }), 9);
    const SEVEN = [[0, 0], ...Array.from({ length: 6 }, (_, k) => [cos(k * TAU / 6) * 0.27, sin(k * TAU / 6) * 0.27])];
    const PROMPT = along([[-0.82, -0.62], [-0.14, 0], [-0.82, 0.62]], 7);
    const LINES = [6, 4, 6, 3], TEXT = LINES.flatMap((n, l) => Array.from({ length: n }, (_, q) => [q, l]));
    const PENCIL = [[0, [0]], [0.27, [-0.5, 0.5]], [0.54, [-1, 0, 1]], [0.81, [-1, 0, 1]], [1.16, [-1, 0, 1]]];
    const ARROW = [[0, 0], [0, 0.29], [0, 0.58], [0, 0.87], [0, 1.16], [0.27, 0.27], [0.54, 0.54], [0.81, 0.81], [0.27, 0.93], [0.52, 0.86], [0.66, 1.14], [0.26, 0.6]];
    const CHECK = [];
    for (let a = 0; a < 6; a++) for (let b = 0; b < 2; b++) CHECK.push([a, b]);
    for (let a = 0; a < 2; a++) for (let b = -2; b < 0; b++) CHECK.push([a, b]);
    const hops = (v, n) => { const i = floor(v * n); return i + ease(clamp((v * n - i - 0.62) / 0.38)); }; // rests, then goes on
    const pulse = (t, a, b) => clamp(t / a) * clamp((b - t) / a);

    // Each puts its dots with p(x, y, light, shown). s.t is its time in seconds, s.a the ball's turn.
    const SIGNS = {
      // A lens goes over things; what it finds lights up.
      search(s, p) {
        const a = s.t * 1.5, x = -0.17 + 0.13 * cos(a), y = -0.17 + 0.13 * sin(a);
        for (let k = 0; k < 11; k++) { const f = k / 11 * TAU + PI / 4 + TAU / 22; p(x + cos(f) * 0.54, y + sin(f) * 0.54, 0.35 + 0.6 * wave(f - s.t * 3, 4)); }
        for (let k = 0; k < 3; k++) { const d = (0.54 + GAP * (k + 0.75)) * 0.7071; p(x + d, y + d, BODY); }
        const T = s.t * 0.9, j = floor(T);
        p(x + 0.17 * cos(j * 2.4), y + 0.17 * sin(j * 2.4), 1, pulse(fr(T), 0.18, 0.85));
      },
      // An eye goes along a line, jumps back, blinks.
      read(s, p) {
        const T = s.t * 0.42, f = fr(T), x = f < 0.86 ? -0.36 + 0.72 * hops(f / 0.86, 4) / 4 : 0.36 - 0.72 * ease((f - 0.86) / 0.14);
        const open = 1 - 0.9 * exp(-(((fr(T * 0.5) - 0.965) / 0.018) ** 2));
        LID.forEach(([u, v], i) => { p(u, v * open, BODY); if (i && i < 8) p(u, -v * open, BODY); });
        for (const [u, v] of SEVEN) p(x + u, v * open * 0.96, 1);
      },
      // The globe turns.
      web(s, p) {
        const R = 0.94;
        for (let g = 0; g < 16; g++) { const f = g / 16 * TAU + TAU / 32; p(cos(f) * R, sin(f) * R, 0.2 + 0.8 * wave(f - s.t * 2.2, 3)); }
        for (let g = 0; g < 16; g++) { const f = g / 16 * TAU + s.a; p(sin(f) * R * 0.98, 0, BODY, clamp((cos(f) - 0.34) * 5)); }
        for (let g = 0; g < 16; g++) { const f = (g >> 2) / 4 * TAU + s.a, y = [-0.64, -0.33, 0.33, 0.64][g & 3], z = cos(f); p(sin(f) * sqrt(1 - y * y) * R, y * R, BODY + 0.3 * z, clamp((z - 0.34) * 5)); }
      },
      // A list gets ticked off.
      plan(s, p) {
        const T = fr(s.t * 0.27) * 4.4, all = 1 - clamp((T - 4) * 3.5);
        for (let l = 0; l < 3; l++) {
          const y = (l - 1) * 0.7, k = ease(clamp((T - l - 0.55) * 5)) * all, now = T > l - 0.1 && T < l + 0.75;
          p(-0.76, y + 0.12 * k, k > 0.5 || now ? 1 : 0);
          p(-0.76 - 0.18 * k, y - 0.02 * k, 1, k);
          p(-0.76 + 0.2 * k, y - 0.12 * k, 1, k);
          for (let q = 0; q < 4; q++) p(-0.12 + q * GAP, y, now ? 0.35 + 0.65 * wave(s.t * 7 - q * 1.1, 2) : k > 0.5 ? -0.3 : BODY);
        }
      },
      // A pencil goes over a line and leaves it lit.
      edit(s, p) {
        const f = fr(s.t * 0.4), draws = f < 0.8, back = (f - 0.8) * 5;
        const x = -0.84 + 0.8 * (draws ? f / 0.8 : 1 - ease(back)), y = 0.44 + (draws ? 0.07 * sin(s.t * 17) : -0.1 * sin(back * PI));
        PENCIL.forEach(([d, row], r) => { for (const e of row) p(x + 0.7 * d + 0.1785 * e, y - 0.714 * d + 0.175 * e, r % 4 ? BODY : 1); });
        for (let k = -3; k < 4; k++) p(k * GAP, 0.82, !draws ? 1 - 1.3 * clamp(back) : k * GAP < x + 0.12 ? 1 : -0.3);
      },
      // Text comes out, the caret in front of it.
      write(s, p) {
        const n = TEXT.length, h = fr(s.t * 0.26) * (n + 5), all = clamp((n + 5 - h) / 1.2), m = min(n - 1, floor(h));
        TEXT.forEach(([q, l], i) => p(-0.82 + q * GAP, (l - 1.5) * 0.46, clamp(1.1 - (h - i) / 5, 0.3), i < h - 0.2 ? all : 0));
        const [q, l] = TEXT[m], x = -0.76 + min(q + clamp(h - m), LINES[l]) * GAP, on = h < n || fr(s.t * 1.6) < 0.55;
        for (const e of [-1, 0, 1]) p(x, (l - 1.5) * 0.46 + e * 0.2, 1, on ? all : 0);
      },
      // A prompt with its cursor.
      run(s, p) {
        const f = fr(s.t * 0.75) * 11, on = fr(s.t * 1.5) < 0.58;
        PROMPT.forEach(([x, y], i) => p(x + 0.05 * sin(s.t * 4.7), y, 0.4 + 0.75 * exp(-(((f - 2 - i) / 1.4) ** 2))));
        for (let k = 0; k < 3; k++) p(0.22 + k * GAP, 0.62, 1, on ? 1 : 0.12);
      },
      // One hands work to three and hears back.
      agents(s, p) {
        const f = fr(s.t * 0.42), u = f < 0.5 ? ease(f * 2) : 1 - ease(f * 2 - 1), at = (c) => exp(-(((u - c) / 0.22) ** 2));
        for (const [x, y] of SEVEN) p(x, -0.62 + y, BODY + 0.6 * at(0));
        for (const k of [-1, 0, 1]) {
          p(k * 0.4, -0.06, BODY - 0.2);
          p(k * 0.62 * u, -0.3 + 0.62 * u, 1, clamp(min(u, 1 - u) * 8));
          const y = 0.66 + 0.045 * sin(s.t * 5 + k * 2.1), light = max(BODY - 0.1 + 0.65 * at(1), wave(s.t * 4 - k * 2.1, 3) * (1 - at(0)));
          for (const c of [-1, 1]) for (const d of [-1, 1]) p(k * 0.77 + c * 0.135, y + d * 0.135, light);
        }
      },
      // A pointer comes in and clicks.
      click(s, p) {
        const f = fr(s.t * 0.6), leaves = f > 0.85 ? (f - 0.85) / 0.15 : 0, far = (1 - ease(clamp(f / 0.3))) * (1 - leaves) + leaves;
        const press = exp(-(((f - 0.38) / 0.05) ** 2)), q = 1 - 0.14 * press, e = clamp((f - 0.38) / 0.4);
        ARROW.forEach(([x, y], k) => p(-0.34 + 0.2 * far + x * q, -0.4 + 0.16 * far + y * q, k ? 0.5 + 0.5 * press : 1));
        for (let k = 0; k < 4; k++) for (const u of [0, 1]) {
          const b = PI * (0.98 + k * 0.225), r = 0.27 + 0.24 * u + 0.06 * e;
          p(-0.34 + cos(b) * r, -0.4 + sin(b) * r, 1, f > 0.38 ? clamp((e * 4 - u) * 2) * clamp((1 - e) * 3) : 0);
        }
      },
      // Lines pressed into one from both sides.
      compact(s, p) {
        const q = ease(clamp(sin(fr(s.t * 0.62) * PI) * 1.25));
        for (const e of [-1, 1]) {
          for (let k = -2; k <= 2; k++) p(k * 0.22, e * (0.58 + abs(k) * 0.2 - q * 0.18), 1);
          for (let k = 0; k < 6; k++) p((k - 2.5) * GAP, e * 0.2 * (1 - q), 0.2 + 0.8 * q);
        }
      },
      done(s, p) { for (const [a, b] of CHECK) p((a + b - 2) * 0.2376, (b - a + 1.9) * 0.2376, 0.6 + 0.4 * wave(s.t * 2.4 - a * 0.7 + b * 0.4, 2)); },
    };
    const NAMES = ["think", ...Object.keys(SIGNS)];
    // All 48 of a sign: x, y, how near, how lit, how much it shows. What it has no use for waits on the ball, unseen.
    function dots(name, s) {
      const list = [], sway = 0.26 * sin(s.t * 0.9);
      if (name === "think") return BALL.map((b) => { const [x, y, z] = ball(b, s.a); return [x, y, z, wave(b[1] * 4 - s.t * 2.6, 3), front(z)]; });
      SIGNS[name](s, (x, y, light, shown = 1) => { const [u, v, z] = turnY([x, y, 0], sway), k = 1 + z * 0.18; list.push([u * k, v * k, 0.6 + z * 0.6, light, shown]); });
      while (list.length < N) list.push([...ball(BALL[list.length], s.a), -0.5, 0]);
      return list;
    }
    function draw(m) {
      const { c, s, size } = m, dpr = min(3, devicePixelRatio || 1), R = size * 0.45;
      if (m.canvas.width !== Math.round(size * dpr)) m.canvas.width = m.canvas.height = Math.round(size * dpr);
      const all = Array.from({ length: N }, () => [0, 0, 0, 0, 0]);
      for (const name of NAMES) {
        if (max(s.fast[name], s.slow[name]) < 0.004) continue;
        dots(name, s).forEach((d, i) => { const k = s.fast[name] + (s.slow[name] - s.fast[name]) * ((i * 0.618) % 1); for (let j = 0; j < 5; j++) all[i][j] += d[j] * k; });
      }
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, size, size);
      for (const [x, y, z, light, shown] of all.filter((d) => d[4] > 0.03).sort((a, b) => a[2] - b[2])) {
        const d = near(z);
        c.globalAlpha = clamp(shown) * clamp((0.2 + 0.85 * d) * (0.5 + 0.5 * light));
        c.fillStyle = color(clamp(light * 1.2 - 0.3) * d, m.colors);
        c.beginPath();
        c.arc(size / 2 + x * R, size / 2 + y * R, size * 0.047 * (0.62 + 0.52 * d) * (1 + 0.12 * clamp(light)), 0, TAU);
        c.fill();
      }
    }

    // One loop for every line on screen: 60 frames a second while dots fly, 30 while a sign goes on.
    // A line out of sight (another chat's, scrolled away, the app in the background) costs nothing.
    const live = new Map(); // its canvas -> the mark
    let frame = 0;
    const eyes = new IntersectionObserver((list) => { for (const x of list) { const m = live.get(x.target); if (m) m.seen = x.isIntersecting; } wake(); });
    function tick(now) {
      frame = 0;
      for (const m of live.values()) {
        if (!m.canvas.isConnected) { eyes.unobserve(m.canvas); live.delete(m.canvas); continue; }
        const { s } = m, since = now - m.at;
        if (!m.seen || since < (s.slow[m.sign] > 0.99 ? 30 : 14)) continue;
        const dt = min(0.05, since / 1000);
        m.at = now;
        let turn = 0;
        for (const name of NAMES) {
          const to = name === m.sign ? 1 : 0;
          s.fast[name] += (to - s.fast[name]) * (1 - exp(-dt * 7));
          s.slow[name] += (to - s.slow[name]) * (1 - exp(-dt * 3.6));
          turn += s.fast[name] * (name === "think" ? 0.8 : name === "web" ? 0.7 : 0.5);
        }
        s.t += dt;
        s.a += dt * turn;
        draw(m);
      }
      wake();
    }
    function wake() {
      if (frame || still.matches) return;
      for (const m of live.values()) if (m.seen) { frame = requestAnimationFrame(tick); return; }
    }
    return {
      // As big as asks.css has it: a computer's text is smaller. The board has its own (sections.inc.js).
      make({ size = document.body.classList.contains("lizard-desk") ? 20 : 26, colors = [GREEN, LIT] } = {}) {
        const canvas = document.createElement("canvas"), only = () => Object.fromEntries(NAMES.map((name) => [name, name === "think" ? 1 : 0]));
        canvas.setAttribute("aria-hidden", "true");
        return { canvas, c: canvas.getContext("2d"), size, colors, sign: "think", seen: true, at: 0, s: { t: 0, a: 0, fast: only(), slow: only() } };
      },
      show(m, sign) {
        const fresh = !live.has(m.canvas) || m.sign !== sign;
        m.sign = m.canvas.dataset.sign = sign;
        if (!live.has(m.canvas)) { live.set(m.canvas, m); m.seen = true; eyes.observe(m.canvas); }
        // Less motion asked for: the sign stands still, at a moment that shows it whole.
        if (still.matches && fresh) { for (const name of NAMES) m.s.fast[name] = m.s.slow[name] = name === sign ? 1 : 0; m.s.t = 1.4; draw(m); }
        wake();
      },
    };
  })();

  // Which sign goes with a tool. An MCP server's tool goes by the verb in its name.
  const BOT_SIGNS = { Bash: "run", BashOutput: "run", KillShell: "run", Monitor: "run", TaskOutput: "run", TaskStop: "run", Read: "read", Skill: "read", ReadMcpResourceTool: "read", Write: "write", Edit: "edit", NotebookEdit: "edit",
    Glob: "search", Grep: "search", ToolSearch: "search", ListMcpResourcesTool: "search", WebSearch: "web", WebFetch: "web", Task: "agents", Agent: "agents", SendMessage: "agents", TodoWrite: "plan", ExitPlanMode: "plan", EnterPlanMode: "plan" };
  const BOT_SIGN_VERBS = [["search", "search|find|query|list|ls|grep"], ["run", "shell|exec|execute|run|applescript|eval|evaluate|deploy|invoke"], ["web", "navigate|open|goto|reload|back|forward"],
    ["read", "read|get|fetch|show|view|screenshot|snapshot|observe|info|logs?|text|dom"], ["edit", "edit|update|set|rename|patch"], ["write", "write|create|type|fill|comment|send|post|add"]].map(([sign, verbs]) => [sign, new RegExp(`(?:^|_)(?:${verbs})(?:_|$)`, "i")]);
  function botSign(name) {
    const tool = /^mcp__.+?__(.+)$/.exec(name || "")?.[1];
    if (!tool) return BOT_SIGNS[name] || "click";
    return BOT_SIGN_VERBS.find(([, verbs]) => verbs.test(tool.replace(/([a-z])([A-Z])/g, "$1_$2").replace(/-/g, "_")))?.[0] || "click";
  }

  // renderTurnStatus has put the words in: the sign beside them, and new words fade in.
  function botWorkLine(chat, node, word) {
    const mark = chat.botMark ||= botWork.make(), spark = node.querySelector(".ts-spark");
    if (mark.canvas.parentNode !== spark) spark.replaceChildren(mark.canvas);
    node.classList.remove("bot-done");
    botWork.show(mark, chat.compacting ? "compact" : chat.botStarting ? "think" : chat.botShown?.sign || "think");
    botWorkSays(node, word);
  }
  function botWorkSays(node, word) {
    if (node.botSaid && node.botSaid !== word.textContent) word.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, easing: "ease-out" });
    node.botSaid = word.textContent;
  }

  // The time and the tokens. Of the time only the digit that changes moves: it rolls up and the next
  // one comes from below. The tokens count up to where they are.
  const BOT_ROLL = { duration: 440, easing: "cubic-bezier(.3,.7,.2,1)" };
  function botWorkMeta(node, secs, tokens) {
    const m = node.botMeta ||= { time: el("span", "bot-time"), tokens: el("span"), secs: -9, shown: 0, to: 0, at: 0, frame: 0 };
    if (m.time.parentNode !== node) node.replaceChildren(m.time, m.tokens);
    // Out of sight nothing moves, and neither does a time that jumps: a new turn, a chat opened again.
    const moves = node.isConnected && !document.hidden && !matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (secs !== m.secs) botRoll(m.time, formatElapsed(secs).replace(/ (?=\d[hms])/g, " 0"), moves && secs > m.secs && secs - m.secs < 3);
    m.secs = secs;
    m.to = tokens;
    if (!moves || !m.shown || tokens < m.shown) botTokens(m, tokens);
    else if (tokens !== m.shown && !m.frame) { m.at = performance.now(); m.frame = requestAnimationFrame((now) => botCount(m, now)); }
  }
  // Each character has its place, counted from the end: 9s to 10s adds one on the left.
  function botRoll(time, text, rolls) {
    const chars = [...text].reverse(), cells = [...time.children].reverse();
    while (cells.length > chars.length) cells.pop().remove();
    chars.forEach((ch, i) => {
      let cell = cells[i];
      if (!cell) {
        cell = el("span", "bot-digit");
        cell.append(el("span", "", ch));
        time.prepend(cell);
        if (rolls) cell.animate([{ width: "0", opacity: 0 }, { width: cell.offsetWidth + "px", opacity: 1 }], { duration: 320, easing: "ease-out" });
        return;
      }
      const now = cell.firstChild, old = now.textContent;
      if (old === ch) return;
      for (const a of cell.getAnimations({ subtree: true })) a.cancel();
      delete cell.dataset.old;
      now.textContent = ch;
      if (!rolls) return;
      cell.dataset.old = old; // asks.css draws it, so the line's text is only what is true now
      cell.animate([{ opacity: 1, transform: "none" }, { opacity: 1, transform: "translateY(-88%)" }], { ...BOT_ROLL, pseudoElement: "::before" });
      now.animate([{ transform: "translateY(88%)" }, { transform: "none" }], BOT_ROLL).onfinish = () => { delete cell.dataset.old; };
    });
  }
  function botTokens(m, n) {
    m.shown = n;
    const text = n ? ` · ${Math.round(n).toLocaleString()} tokens` : "";
    if (m.tokens.textContent !== text) m.tokens.textContent = text;
  }
  function botCount(m, now) {
    m.frame = 0;
    if (now - m.at >= 70) {
      const next = m.to - (m.to - m.shown) * Math.exp(-Math.min(200, now - m.at) / 130);
      m.at = now;
      botTokens(m, !m.tokens.isConnected || m.to - next < 1 ? m.to : next);
    }
    if (m.shown !== m.to) m.frame = requestAnimationFrame((at) => botCount(m, at));
  }

  // A turn that ended well leaves a check for a moment. One that was stopped, or failed, leaves
  // nothing: the chat says why on its own.
  const BOT_DONE_MS = 1800;
  function botWorkEnded(chat, result) {
    const good = result && !result.is_error && result.result !== "Stopped." && (!result.subtype || result.subtype === "success");
    chat.botDoneAt = good && chat.id === activeId && chat.statusEl?.isConnected && chat.statusEl.classList.contains("running") ? Date.now() : 0;
  }
  // True: the line is the check now, and renderTurnStatus leaves it alone.
  function botWorkDone(chat) {
    const at = chat.botDoneAt, node = chat.statusEl, word = node?.querySelector(".ts-word");
    if (!at) return false;
    if (chat.turnRunning || chat.permCards.size || !node.isConnected || !word || Date.now() - at > BOT_DONE_MS + 1000) { chat.botDoneAt = 0; return false; }
    if (node.classList.contains("bot-done")) return true;
    node.classList.remove("running");
    node.classList.add("bot-done");
    word.textContent = "Done";
    botWorkSays(node, word);
    botWork.show(chat.botMark, "done");
    setTimeout(async () => {
      const mine = () => chat.botDoneAt === at && node.isConnected;
      if (!mine()) return;
      // It takes its height with it. A phone keeps the sent message in place by what stands under it
      // (phone.js) and works that out once, when the line is gone: there it only fades.
      const gap = parseFloat(getComputedStyle(node.parentNode).rowGap) || 0, folds = !document.body.classList.contains("lizard-phone");
      const from = { opacity: 1, height: node.offsetHeight + "px", marginTop: getComputedStyle(node).marginTop }, to = { opacity: 0, height: folds ? "0px" : from.height, marginTop: folds ? -gap + "px" : from.marginTop };
      node.style.minHeight = "0";
      await node.animate([from, to], { duration: 220, easing: "ease-in-out", fill: "forwards" }).finished.catch(() => {});
      for (const a of node.getAnimations()) a.cancel();
      node.style.minHeight = "";
      if (!mine()) return;
      chat.botDoneAt = 0;
      renderTurnStatus(chat);
    }, BOT_DONE_MS);
    return true;
  }
