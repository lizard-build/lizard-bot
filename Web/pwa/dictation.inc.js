  // ---- dictation (dictation.css, dictation-worker.js, dictation-mic.js) -----------------------------
  // The microphone left of the send button: what is said is written in the message box as it is heard,
  // as in Telegram. Light runs round the box and swells with the voice, the microphone is a stop
  // square, each word comes into focus. After stop an agent the user has signed in to puts the words in
  // order (host/src/tidy.rs), and ↶ takes that back; a message sent before that waits for it. Speech becomes text on this device.
  //
  //   box     the message box; input its textarea, wrap the element around it, button the microphone
  //   key     which chat the box is for: another one ends the dictation
  //   changed the box's text is new (its height, the chat's draft)
  //   submit  sends what is in the box
  //   tidy    (text) => a promise of the better text, or of nothing; ready() goes before it, at the start
  //   words   () => names worth knowing: the chat's title, its folder
  //   langs   () => languages the user writes in, by their chats
  //   say     (text) shows a short message
  const DICT_LAP = 1900, DICT_PASS = 1600; // ms: the light that crosses the box while an agent works, and its rest
  const BOT_SPEECH = globalThis.__botSpeech || "https://crew-speech-3my71.onlizard.com/1/";
  function botDictation({ box, input, wrap, button, send, key, changed, submit, ready, tidy, words, langs, say }) {
    const MIC = '<path d="M128,176a48.05,48.05,0,0,0,48-48V64a48,48,0,0,0-96,0v64A48.05,48.05,0,0,0,128,176ZM96,64a32,32,0,0,1,64,0v64a32,32,0,0,1-64,0Zm40,143.6V232a8,8,0,0,1-16,0V207.6A80.11,80.11,0,0,1,48,128a8,8,0,0,1,16,0,64,64,0,0,0,128,0,8,8,0,0,1,16,0A80.11,80.11,0,0,1,136,207.6Z"/>';
    const BACK = '<path d="M224,128a96,96,0,0,1-94.71,96H128A95.38,95.38,0,0,1,62.1,197.8a8,8,0,0,1,11-11.63A80,80,0,1,0,71.43,71.39a3.07,3.07,0,0,1-.26.25L44.59,96H72a8,8,0,0,1,0,16H24a8,8,0,0,1-8-8V56a8,8,0,0,1,16,0V85.8L60.25,60A96,96,0,0,1,224,128Z"/>';
    const svg = (d) => `<svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">${d}</svg>`;
    button.innerHTML = `<span class="mic-mark">${svg(MIC)}</span><span class="mic-stop"></span>`;
    const STILL = matchMedia("(prefers-reduced-motion: reduce)");
    const NAME = "lizardBot.speechLang", HERE = "lizardBot.speechHere"; // the language spoken last; the files are on this device
    const kept = () => { try { return localStorage.getItem(NAME); } catch { return null; } };

    // The recording, or null. state: "on" (heard), "ends" (the last words are on their way), "tidy".
    let d = null, worker = null, idle = 0, layer = null, back = null;
    const light = botDictationLight(box, STILL);

    // ---- the words over the box ----------------------------------------------------------------
    // A copy of the box's text lies over it, laid out the same, and the box's own text is clear
    // meanwhile: words can come into focus there without the box knowing.
    function cover() {
      if (layer) return;
      layer = document.createElement("div");
      layer.className = "dict-layer";
      layer.setAttribute("aria-hidden", "true");
      const s = getComputedStyle(input);
      for (const p of ["fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "textAlign"]) layer.style[p] = s[p];
      const page = document.createElement("div");
      page.className = "dict-page";
      layer.append(page);
      wrap.append(layer);
      box.classList.add("dictating");
    }
    function uncover() {
      layer?.remove();
      layer = null;
      box.classList.remove("dictating");
    }
    const parts = (text) => text.match(/\s+|\S+/g) || [];
    // Draws `text` (the dictated part): a word that was there stays and glides to its new place, a new
    // one comes into focus, one that is gone goes out of it. Words from `open` on may still change.
    function draw(text, open = Infinity, quick = false) {
      cover();
      const page = layer.firstChild, old = [...page.querySelectorAll(".dict-word")].filter((e) => !e.classList.contains("gone"));
      const was = old.map((e) => e.dataset.w), now = parts(text), at = botKept(was, now.filter((w) => w.trim()));
      const from = d.state === "tidy" || quick ? old.map((e) => e.getBoundingClientRect()) : null;
      const base = page.getBoundingClientRect(), stays = new Set(at.values());
      // A word that stays is never taken out of the page: put back, it would come into focus again.
      for (const e of [...page.childNodes]) if (!stays.has(old.indexOf(e))) e.remove();
      let here = page.firstChild, n = 0, fresh = 0;
      const place = (node) => page.insertBefore(typeof node === "string" ? document.createTextNode(node) : node, here);
      if (d.before) place(d.before);
      for (const w of now) {
        if (!w.trim()) { place(w); continue; }
        let el = old[at.get(n)];
        if (el) here = el.nextSibling;
        else {
          el = document.createElement("span");
          el.className = "dict-word in";
          el.dataset.w = w;
          el.dataset.g = botStray(w);
          el.textContent = w;
          el.style.setProperty("--wait", Math.min(fresh++ * 45, 700) + "ms");
          el.addEventListener("animationend", (e) => { if (e.target === el && e.animationName === "dict-cool") el.classList.remove("in"); });
          place(el);
        }
        el.classList.toggle("open", n >= open);
        n++;
      }
      if (d.state === "on" || d.state === "ends") {
        const caret = document.createElement("span");
        caret.className = "dict-caret";
        place(caret);
      }
      if (d.after) place(d.after);
      if (from && !STILL.matches) {
        old.forEach((el, i) => {
          if (stays.has(i)) {
            const to = el.getBoundingClientRect(), dx = from[i].left - to.left, dy = from[i].top - to.top;
            if (dx || dy) el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 420, easing: "cubic-bezier(0.25, 0.9, 0.3, 1)" });
          } else {
            const ghost = document.createElement("span");
            ghost.className = "dict-word gone";
            ghost.textContent = el.dataset.w;
            ghost.style.left = from[i].left - base.left + "px";
            ghost.style.top = from[i].top - base.top + "px";
            ghost.addEventListener("animationend", () => ghost.remove());
            page.append(ghost);
          }
        });
      }
      follow();
    }
    // An agent puts the words in order: the light that crosses the box (botDictationLight) lights up
    // each word as it passes.
    let shines = [];
    function sheen() {
      if (STILL.matches) return;
      const w = box.offsetWidth, h = box.offsetHeight, o = box.getBoundingClientRect(), slope = 0.4 * h / 106;
      for (const el of layer.querySelectorAll(".dict-word:not(.gone)")) {
        const at = el.getBoundingClientRect(), x = at.left + at.width / 2 - o.left + (at.top + at.height / 2 - o.top) * slope;
        shines.push(el.animate([{ offset: 0.07, color: "#d1fae5", textShadow: "0 0 14px rgba(16, 185, 129, 0.9)" }, { offset: 0.13, color: "#6ee7b7", textShadow: "0 0 12px rgba(16, 185, 129, 0.5)" }, { offset: 0.3, color: "#fff", textShadow: "0 0 12px rgba(16, 185, 129, 0)" }],
          { duration: DICT_LAP, delay: Math.max(0, (x + 110) / (w + 220) * DICT_PASS - 0.07 * DICT_LAP), iterations: Infinity }));
      }
    }
    function dull() { for (const a of shines) a.cancel(); shines = []; }
    function follow() { if (layer) layer.firstChild.style.transform = `translateY(${-input.scrollTop}px)`; }
    input.addEventListener("scroll", follow, { passive: true });

    // Puts the text in the box. The end of what was said stays in sight.
    function write(text) {
      input.value = d.before + text + d.after;
      d.text = text;
      d.mine = input.value;
      changed();
      if (!d.after) input.scrollTop = input.scrollHeight;
      const end = d.before.length + text.length;
      if (document.activeElement === input) input.setSelectionRange(end, end);
    }

    // ---- the recording ---------------------------------------------------------------------------
    // The one spoken last, those of the chats, those of the browser (Safari names only one).
    const LANGS = () => [kept(), ...langs(), ...(navigator.languages || [navigator.language]), "en"].filter(Boolean);
    function engine() {
      clearTimeout(idle);
      if (worker) return worker;
      worker = new Worker("/pwa/dictation-worker.js");
      worker.onmessage = ({ data }) => heard(data);
      worker.onerror = (e) => { e.preventDefault?.(); worker = null; heard({ type: "failed", why: e.message || "Speech recognition did not start." }); };
      return worker;
    }
    // Who has dictated once finds it ready: the model is up while the app is on screen. It takes 60 MB,
    // so it goes some minutes after the app does.
    const away = () => globalThis.__botHidden?.() ?? document.hidden;
    function rest() {
      clearTimeout(idle);
      if (d || !worker && away()) return;
      idle = setTimeout(() => {
        if (d) return;
        if (away()) { worker?.terminate(); worker = null; return; }
        let here = null;
        try { here = localStorage.getItem(HERE); } catch {}
        if (here && !worker) engine().postMessage({ type: "warm", base: BOT_SPEECH, langs: LANGS() });
      }, away() ? 5 * 60_000 : 1500);
    }
    document.addEventListener("visibilitychange", rest);
    addEventListener("rk-chat-view", rest); // the Mac app's window is on screen again (app.js)
    rest();

    async function begin() {
      if (d) return;
      hideBack();
      if (globalThis.__botMac && !globalThis.__botMac.mic) return say("Update the Lizard Crew app to dictate.");
      if (!navigator.mediaDevices?.getUserMedia) return say("This browser has no microphone.");
      const caret = document.activeElement === input ? input.selectionStart : input.value.length;
      const until = document.activeElement === input ? input.selectionEnd : caret;
      const me = d = { state: "on", chat: key(), before: input.value.slice(0, caret), after: input.value.slice(until), whole: input.value, text: "", mine: input.value, hint: input.placeholder };
      if (me.before && !/\s$/.test(me.before)) me.before += " ";
      if (me.after && !/^\s/.test(me.after)) me.after = " " + me.after;
      button.classList.add("on");
      name("Stop");
      draw("");
      light.start(button);
      watch();
      const w = engine();
      w.postMessage({ type: "open", base: BOT_SPEECH, langs: LANGS(), words: words() });
      try {
        // Plain sound, no filters made for calls: the model does better on it.
        const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true } });
        if (d !== me || me.state !== "on") { stream.getTracks().forEach((t) => t.stop()); return; }
        ready?.();
        const audio = new (globalThis.AudioContext || globalThis.webkitAudioContext)();
        me.close = () => { stream.getTracks().forEach((t) => t.stop()); audio.close().catch(() => {}); me.close = null; };
        await audio.audioWorklet.addModule("/pwa/dictation-mic.js");
        await audio.resume();
        if (d !== me || me.state !== "on") return me.close?.();
        const mic = new AudioWorkletNode(audio, "bot-mic", { numberOfOutputs: 1 });
        me.mic = mic;
        mic.port.onmessage = ({ data }) => {
          if (d !== me) return;
          if (!data) { me.close?.(); w.postMessage({ type: "end" }); return; }
          light.level(data.loud);
          if (!me.hears) { me.hears = true; if (me.state === "on" && !me.text) hint("Listening…"); }
          w.postMessage({ type: "sound", x: data.x, loud: data.loud }, [data.x.buffer]);
        };
        audio.createMediaStreamSource(stream).connect(mic).connect(audio.destination);
        // Unplugged, or a call took it: what was said until then stays.
        stream.getAudioTracks()[0].addEventListener("ended", () => { if (d === me && me.state === "on") stop(); });
      } catch (e) {
        if (d !== me || me.state !== "on") return; // stopped before it was up
        drop();
        say(e?.name === "NotAllowedError" ? "Lizard Crew may not use the microphone. Allow it in the settings." : e?.name === "NotFoundError" ? "No microphone found." : "The microphone did not start.");
      }
    }

    function heard(m) {
      if (m.type === "kept") { try { m.ok ? localStorage.setItem(HERE, "1") : localStorage.removeItem(HERE); } catch {} return; }
      if (m.type === "ready") return globalThis.__botHostSay?.({ type: "speechReady", from: m.from, ms: m.ms, why: m.why });
      if (!d) return;
      // The first time the files come from the network. What is said until then is not lost, so nobody
      // has to wait before they speak: only the text comes later.
      if (m.type === "loading") { if (d.state === "ends" && !d.text) hint(`Almost ready, ${Math.round(m.part * 100)}%`); return; }
      if (m.type === "words" && d.state === "on") {
        const text = [...m.done, ...m.open].join(" ");
        if (text) hint("");
        else hint("Listening…");
        write(text);
        draw(text, m.done.length);
      }
      if (m.type === "text") {
        try { if (m.lang) localStorage.setItem(NAME, m.lang); } catch {}
        ended(m.text);
      }
      if (m.type === "failed") {
        const text = d.text;
        if (text) return ended(text);
        drop();
        say("Could not turn speech into text. Try again.");
      }
    }

    // The last words come within a second. then: "send" sends them once the agent is through with them.
    function stop(then) {
      if (!d || d.state !== "on") return;
      d.state = "ends";
      if (then) sendLater();
      button.classList.remove("on");
      name("Dictate");
      light.level(0);
      hint("");
      if (d.mic) d.mic.port.postMessage("end");
      else { d.close?.(); worker?.postMessage({ type: "end" }); }
    }
    async function ended(text) {
      const me = d;
      rest();
      text = text.trim();
      write(text);
      if (!text) { over(); if (me.then === "send") submit(); return; }
      draw(text, Infinity, true);
      me.state = "tidy";
      layer.querySelector(".dict-caret")?.remove();
      light.sweep();
      sheen();
      let better = null;
      try { better = await tidy(text); } catch {}
      if (d !== me) return;
      dull();
      better = better?.trim();
      if (me.then === "send") {
        if (better) write(better);
        over();
        submit();
        return;
      }
      if (better && better !== text) {
        write(better);
        draw(better);
        showBack(me, text, better);
      }
      light.end();
      // The words are drawn over the box until the last one has cooled down.
      me.state = "cools";
      setTimeout(() => { if (d === me) over(); }, 1400);
    }

    // Send was pressed: the message goes when its words are in order.
    function sendLater() {
      d.then = "send";
      if (sends()) send.classList.add("dict-waits");
    }
    // Send was pressed again, or the user goes elsewhere before that: it goes now, as it is.
    function leave() {
      if (d?.then !== "send") return;
      worker?.postMessage({ type: "drop" });
      over();
      submit();
    }

    // The box is an ordinary one again.
    function over() {
      const me = d;
      d = null;
      send.classList.remove("dict-waits");
      cancelAnimationFrame(frame);
      dull();
      uncover();
      button.classList.remove("on");
      name("Dictate");
      if (me && input.dataset.hint !== undefined) hint("", me);
      me?.close?.();
      light.end();
      rest();
    }
    // As if nothing was said.
    function drop() {
      const me = d;
      if (!me) return;
      worker?.postMessage({ type: "drop" });
      if (key() === me.chat) { input.value = me.whole; changed(); }
      over();
    }

    // ---- what else happens meanwhile ---------------------------------------------------------------
    let frame = 0;
    function watch() {
      frame = requestAnimationFrame(watch);
      if (!d) return cancelAnimationFrame(frame);
      // Another chat is in front, or the user writes: the words that are there stay.
      if (key() !== d.chat || input.value !== d.mine) { worker?.postMessage({ type: "drop" }); over(); }
    }
    function name(text) { button.title = text; button.setAttribute("aria-label", text); button.setAttribute("aria-pressed", String(text === "Stop")); }
    // What the empty box says; "" gives the box its own words back.
    function hint(text, me = d) {
      if (text) { input.dataset.hint = ""; input.placeholder = text; }
      else if (me) { delete input.dataset.hint; input.placeholder = me.hint; }
    }

    // ↶, the words as they were said: beside the microphone, or over the box where that has no room (a
    // phone): on the left, or on the right in a new chat, where the agent's button is on the left. It
    // goes with the next letter, or by itself.
    function showBack(me, said, better) {
      hideBack();
      const el = document.createElement("button");
      el.type = "button";
      el.className = "dict-back";
      el.title = "Undo";
      el.setAttribute("aria-label", "Undo");
      el.innerHTML = svg(BACK);
      const mine = me.mine;
      back = { el, timer: setTimeout(hideBack, 12000), watch: setInterval(() => { if (input.value !== mine || key() !== me.chat) hideBack(); }, 200) };
      el.addEventListener("click", () => {
        hideBack();
        if (input.value !== mine) return;
        if (!d) d = { ...me, state: "tidy", close: null };
        const now = d;
        now.state = "tidy";
        draw(better);
        write(said);
        draw(said);
        now.state = "cools";
        watch();
        setTimeout(() => { if (d === now) over(); }, 1000);
      });
      if (!box.closest(".lizard-phone")) { el.classList.add("icon-btn"); button.before(el); return; }
      if (document.getElementById("harness-btn")?.getClientRects().length) el.classList.add("right");
      box.parentElement.append(el);
    }
    function hideBack() {
      if (!back) return;
      clearTimeout(back.timer);
      clearInterval(back.watch);
      const el = back.el;
      back = null;
      el.classList.add("going");
      setTimeout(() => el.remove(), 200);
    }

    // The box keeps the caret (and a phone its keyboard) when the microphone is pressed.
    button.addEventListener("pointerdown", (e) => e.preventDefault());
    button.addEventListener("mousedown", (e) => e.preventDefault());
    button.addEventListener("click", () => {
      if (!d || d.state === "cools") { if (d) over(); begin(); } else if (d.state === "on") stop(); else if (d.state === "tidy") over();
    });
    // Send, by its button or Enter, before the words are in order: it waits for them. Pressed again, it
    // sends what is there. The button is "stop" while an agent works and nothing is typed on a phone, or
    // always on a computer: not ours then.
    const sends = () => !send.classList.contains("busy") || send.classList.contains("phone-draft");
    const sent = (e) => {
      if (d.state === "cools") return over();
      e.stopImmediatePropagation();
      e.preventDefault();
      if (d.state === "on") stop("send"); else if (d.then === "send") leave(); else sendLater();
    };
    document.addEventListener("click", (e) => { if (d && sends() && e.target?.closest?.("#send-btn")) sent(e); }, true);
    // iOS stops the page soon after the app leaves the screen. After app.js, which loads a new build
    // then: not with words in the box.
    document.addEventListener("visibilitychange", () => { if (document.hidden && box.closest(".lizard-phone")) setTimeout(leave); });
    document.addEventListener("keydown", (e) => {
      if (!d || e.isComposing) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (d.state === "on" || d.state === "ends") drop(); else over(); return; }
      if (e.key === "Enter" && !e.shiftKey && (e.target === input || e.target === button)) sent(e);
    }, true);
    name("Dictate");
    return { begin, stop, drop, leave, get state() { return d?.state || ""; } };
  }

  // Which of the old words the new text keeps: new index -> old index (the longest run in order).
  function botKept(a, b) {
    const n = a.length, m = b.length, out = new Map();
    let s = 0;
    while (s < n && s < m && a[s] === b[s]) { out.set(s, s); s++; }
    if (s === n || s === m) return out;
    const w = m - s + 1, t = new Uint16Array((n - s + 1) * w);
    for (let i = n - s - 1; i >= 0; i--) for (let j = m - s - 1; j >= 0; j--) {
      t[i * w + j] = a[s + i] === b[s + j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
    }
    for (let i = 0, j = 0; i < n - s && j < m - s;) {
      if (a[s + i] === b[s + j]) out.set(s + j++, s + i++);
      else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) i++; else j++;
    }
    return out;
  }
  // The stray letters a word comes out of.
  function botStray(w) {
    const from = /[\u0400-\u04ff]/.test(w) ? "абвгдежзиклмнопрстухцчшэюя" : "abcdefghijklmnopqrstuvwxyz";
    return [...w].map((c) => /[\p{L}\p{N}]/u.test(c) ? from[Math.random() * from.length | 0] : c).join("");
  }

  // The light on the box: lights that run round its edge both ways, set out from the microphone and
  // swell with the voice; a haze outside, a glint on the edge, a glow inside. Two canvases, one behind
  // the box and one in it, under its text.
  function botDictationLight(box, still) {
    const ROOM = 48; // of the haze, outside the box
    // The brand's green, and what lies next to it on the wheel (DESIGN.md: one green).
    const COLORS = [[16, 185, 129], [10, 160, 122], [150, 240, 205], [16, 185, 129], [40, 200, 175], [16, 185, 129]];
    // Each light's laps a second, how long after the start it comes, its head start in laps, its strength.
    const LIGHTS = [[0.085, 0, 0.3, 1], [-0.07, 0, -0.27, 0.95], [0.05, 0.12, 0.14, 0.7], [-0.045, 0.16, -0.12, 0.75], [0.11, 0.3, 0.42, 0.55], [-0.1, 0.34, -0.45, 0.5]];
    let out = null, inn = null, frame = 0, born = 0, dying = 0, loud = 0, level = 0, sweeping = 0, origin = 0, wave = null, last = 0, w = 0, h = 0, r = 0, scale = 1;

    // A point on the box's edge and which way is out: t runs once around for 0…1, clockwise from the
    // middle of the right side.
    function edge(t) {
      const a = w - 2 * r, b = h - 2 * r, q = Math.PI * r / 2, all = 2 * (a + b) + 4 * q;
      let s = (t - Math.floor(t)) * all;
      const arc = (cx, cy, from, part) => { const g = from + part * Math.PI / 2; return [cx + r * Math.cos(g), cy + r * Math.sin(g), Math.cos(g), Math.sin(g)]; };
      if (s < b / 2) return [w, h / 2 + s, 1, 0];
      if ((s -= b / 2) < q) return arc(w - r, h - r, 0, s / q);
      if ((s -= q) < a) return [w - r - s, h, 0, 1];
      if ((s -= a) < q) return arc(r, h - r, Math.PI / 2, s / q);
      if ((s -= q) < b) return [0, h - r - s, -1, 0];
      if ((s -= b) < q) return arc(r, r, Math.PI, s / q);
      if ((s -= q) < a) return [r + s, 0, 0, -1];
      if ((s -= a) < q) return arc(w - r, r, Math.PI * 1.5, s / q);
      return [w, r + (s - q), 1, 0];
    }
    function nearest(x, y) {
      let best = 0, d = Infinity;
      for (let i = 0; i < 160; i++) { const p = edge(i / 160), q = (p[0] - x) ** 2 + (p[1] - y) ** 2; if (q < d) { d = q; best = i / 160; } }
      return best;
    }
    function fit() {
      const nw = box.offsetWidth, nh = box.offsetHeight, nr = Math.min(parseFloat(getComputedStyle(box).borderTopLeftRadius) || 0, nh / 2);
      if (nw === w && nh === h && nr === r) return;
      w = nw; h = nh; r = nr;
      scale = Math.min(devicePixelRatio || 1, 2);
      for (const [c, room] of [[out, ROOM], [inn, 0]]) {
        c.width = Math.round((w + room * 2) * scale);
        c.height = Math.round((h + room * 2) * scale);
        c.style.width = w + room * 2 + "px";
        c.style.height = h + room * 2 + "px";
      }
    }
    // A soft light, longer along the top and the bottom than at the sides, where it has little room.
    function blob(g, x, y, nx, ny, size, [cr, cg, cb], a) {
      g.save();
      g.translate(x, y);
      g.rotate(Math.atan2(ny, nx));
      g.scale(1, 1 + 1.6 * ny ** 4);
      const f = g.createRadialGradient(0, 0, 0, 0, 0, size);
      f.addColorStop(0, `rgba(${cr},${cg},${cb},${a})`);
      f.addColorStop(0.45, `rgba(${cr},${cg},${cb},${a * 0.4})`);
      f.addColorStop(1, `rgba(${cr},${cg},${cb},0)`);
      g.fillStyle = f;
      g.fillRect(-size, -size, size * 2, size * 2);
      g.restore();
    }
    const ease = (t) => 1 - (1 - Math.min(1, Math.max(0, t))) ** 3;
    function paint(now) {
      frame = requestAnimationFrame(paint);
      const t = (now - born) / 1000, dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      // Up at once with the voice, down slowly.
      level += (loud - level) * (1 - Math.exp(-dt / (loud > level ? 0.05 : 0.28)));
      const fade = dying ? 1 - (now - dying) / 550 : 1;
      if (fade <= 0) return clear();
      fit();
      const a = out.getContext("2d"), b = inn.getContext("2d");
      a.setTransform(scale, 0, 0, scale, ROOM * scale, ROOM * scale);
      a.clearRect(-ROOM, -ROOM, w + ROOM * 2, h + ROOM * 2);
      b.setTransform(scale, 0, 0, scale, 0, 0);
      b.clearRect(0, 0, w, h);
      a.globalCompositeOperation = b.globalCompositeOperation = "lighter";
      b.save();
      b.beginPath();
      b.roundRect(0, 0, w, h, r);
      b.clip();
      const calm = still.matches, lit = [];
      LIGHTS.forEach(([speed, late, run, power], i) => {
        const age = t - late;
        if (age < 0) return;
        const at = origin + (calm ? i / LIGHTS.length : run * ease(age / 1.5) + speed * age);
        lit.push([edge(at), COLORS[i], power * Math.min(1, age / 0.25) * fade]);
      });
      const up = 0.38 + 0.62 * level;
      for (const [[x, y, nx, ny], c, p] of lit) {
        blob(a, x, y, nx, ny, 22 + 22 * level, c, 0.42 * up * p);
        blob(b, x, y, nx, ny, 34 + 34 * level, c, 0.26 * up * p);
      }
      // The glint: the edge drawn once per light, bright only beside it.
      b.lineWidth = 2.5;
      for (const [[x, y], c, p] of lit) {
        const f = b.createRadialGradient(x, y, 0, x, y, 70 + 50 * level), k = Math.min(1, 0.6 + 0.5 * level) * p;
        f.addColorStop(0, `rgba(${c.map((v) => v + (255 - v) * 0.45 | 0)},${k})`);
        f.addColorStop(0.3, `rgba(${c},${k * 0.7})`);
        f.addColorStop(1, `rgba(${c},0)`);
        b.strokeStyle = f;
        b.beginPath();
        b.roundRect(0.5, 0.5, w - 1, h - 1, Math.max(0, r - 0.5));
        b.stroke();
      }
      // The start: a ring of light from the microphone over the box.
      const p = t / 0.85;
      if (wave && p < 1 && !calm) {
        const far = Math.hypot(Math.max(wave[0], w - wave[0]), h) * ease(p) + 1, f = b.createRadialGradient(wave[0], wave[1], Math.max(0, far - 90), wave[0], wave[1], far);
        f.addColorStop(0, "rgba(16,185,129,0)");
        f.addColorStop(0.8, `rgba(60,210,165,${0.3 * (1 - p)})`);
        f.addColorStop(1, "rgba(150,240,205,0)");
        b.fillStyle = f;
        b.fillRect(0, 0, w, h);
      }
      // An agent works on the words: a slanted sheet of light crosses the box, again and again.
      if (sweeping && !calm) {
        const q = ((now - sweeping) % DICT_LAP) / DICT_PASS;
        if (q < 1) {
          const x = -110 + (w + 220) * q, f = b.createLinearGradient(x - 90, 0, x + 16, h * 0.4);
          f.addColorStop(0, "rgba(16,185,129,0)");
          f.addColorStop(0.75, `rgba(16,185,129,${0.2 * fade})`);
          f.addColorStop(0.95, `rgba(170,245,215,${0.26 * fade})`);
          f.addColorStop(1, "rgba(170,245,215,0)");
          b.fillStyle = f;
          b.fillRect(0, 0, w, h);
        }
      }
      b.restore();
    }
    // The box grows by a line: the light follows in the same frame.
    const grown = new ResizeObserver(() => { if (frame) { cancelAnimationFrame(frame); paint(performance.now()); } });
    function clear() {
      cancelAnimationFrame(frame);
      grown.disconnect();
      frame = dying = sweeping = 0;
      out?.remove();
      inn?.remove();
      out = inn = null;
      box.classList.remove("dict-lit");
      box.parentElement?.classList.remove("dict-lit");
    }
    return {
      start(from) {
        clear();
        w = h = r = 0;
        out = document.createElement("canvas");
        inn = document.createElement("canvas");
        out.className = "dict-haze";
        inn.className = "dict-glow";
        box.parentElement.insertBefore(out, box);
        box.prepend(inn);
        box.classList.add("dict-lit");
        box.parentElement.classList.add("dict-lit");
        fit();
        const b = box.getBoundingClientRect(), m = from.getBoundingClientRect();
        wave = [m.left + m.width / 2 - b.left, m.top + m.height / 2 - b.top];
        origin = nearest(...wave);
        loud = level = 0;
        born = last = performance.now();
        frame = requestAnimationFrame(paint);
        grown.observe(box);
      },
      // A quiet voice is 0.01, a loud one 0.2.
      level(v) { loud = Math.min(1, Math.max(0, (Math.log10(v + 1e-4) + 2.2) / 1.5)); },
      sweep() { sweeping = performance.now(); loud = 0.15; },
      end() { if (frame && !dying) { dying = performance.now(); loud = 0; } },
    };
  }

  // The dictated text put in order by an agent the user has signed in to (host/src/tidy.rs). Nothing
  // when no host is there, it is too old to know how, or it takes too long: the words stay as they were.
  const botIncognito = () => !!chats.get(activeId)?.incognito;
  async function botTidy(text) {
    if (!globalThis.__botSupports?.("tidy")) return null;
    const m = await globalThis.__botRead({ type: "tidy", text, words: botDictWords(), incognito: botIncognito() }, null, 6000);
    return m?.text || null;
  }
  // The microphone is on: the agent starts now, to be up when the words are.
  function botTidyReady() {
    if (globalThis.__botSupports?.("tidy")) globalThis.__botHostSay({ type: "tidyReady", incognito: botIncognito() });
  }
  // Names the words may be about: the chat's title and its folder.
  function botDictWords() {
    const chat = chats.get(activeId), folder = String(chat?.cwd || "").split("/").filter(Boolean).pop() || "";
    return ["Lizard", "Claude Code", "Codex", "GitHub", folder.replace(/[-_]+/g, " "), chat?.title || ""].filter(Boolean).join(" ").slice(0, 400);
  }
  // What the user writes in, by the letters of their chats' titles and drafts. Latin letters say little.
  function botDictLangs() {
    const text = [...chats.values(), ...history.slice(0, 40)].map((c) => (c.title || "") + " " + (c.draft || "")).join(" ").toLowerCase();
    const LETTERS = [["ru", /[ыэё]/g], ["uk", /[іїєґ]/g], ["ja", /[\u3040-\u30ff]/g], ["ko", /[\uac00-\ud7af]/g], ["zh", /[\u4e00-\u9fff]/g], ["fa", /[پچژگ]/g],
      ["ar", /[\u0620-\u064a]/g], ["he", /[\u05d0-\u05ea]/g], ["el", /[\u03b1-\u03c9]/g], ["th", /[\u0e00-\u0e7f]/g], ["hi", /[\u0900-\u097f]/g], ["ka", /[\u10d0-\u10ff]/g], ["hy", /[\u0561-\u0587]/g]];
    return LETTERS.map(([lang, re]) => [lang, (text.match(re) || []).length]).filter(([, n]) => n > 2).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([lang]) => lang);
  }
