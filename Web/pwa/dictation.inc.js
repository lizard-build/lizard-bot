  // ---- dictation (dictation.css, dictation-worker.js, dictation-mic.js) -----------------------------
  // The microphone left of the send button: what is said is written in the message box as it is heard,
  // as in Telegram. A soft light lies on the box's edge and swells with the voice, the microphone is a
  // stop square, each word fades in. After stop an agent the user has signed in to puts the words in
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
  //
  // The light is on, and the box says "Listening…", only while there is sound. The host's log gets a line
  // for each microphone and each recording: how it went, never the words.
  const DICT_LAP = 2600, DICT_PASS = 2300; // ms: the light that crosses the box while an agent works, and its rest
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
    // An agent puts the words in order: the light that crosses the box (botDictationLight) tints each
    // word as it passes.
    let shines = [];
    function sheen() {
      if (STILL.matches) return;
      const w = box.offsetWidth, h = box.offsetHeight, o = box.getBoundingClientRect(), slope = 0.4 * h / 106, plain = getComputedStyle(layer).color;
      for (const el of layer.querySelectorAll(".dict-word:not(.gone)")) {
        const at = el.getBoundingClientRect(), x = at.left + at.width / 2 - o.left + (at.top + at.height / 2 - o.top) * slope;
        shines.push(el.animate([{ offset: 0, color: plain }, { offset: 0.12, color: "#a7f3d0" }, { offset: 0.34, color: plain }, { offset: 1, color: plain }],
          { duration: DICT_LAP, delay: Math.max(0, (x + 150) / (w + 300) * DICT_PASS - 0.12 * DICT_LAP), iterations: Infinity }));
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
      me.began = performance.now();
      draw("");
      watch();
      wake(me);
      const w = engine();
      w.postMessage({ type: "open", base: BOT_SPEECH, langs: LANGS(), words: words() });
      try {
        await microphone(me, w);
      } catch (e) {
        if (!goes(me)) return; // stopped before it was up
        if (me.loud) {
          me.lost = true;
          stop();
          say("The microphone stopped. What you said until then is in the box.");
          return;
        }
        drop("no microphone: " + (e?.silent ? "no sound" : e?.name || e));
        say(e?.name === "NotAllowedError" ? "Lizard Crew may not use the microphone. Allow it in the settings." : e?.name === "NotFoundError" ? "No microphone found."
          : e?.silent ? "No sound from the microphone. Close Lizard Crew, open it and try again." : "The microphone did not start.");
      }
    }
    const goes = (me) => d === me && me.state === "on";
    const tell = (from, since, why) => globalThis.__botHostSay?.({ type: "speechReady", from, ms: Math.round(performance.now() - since), why });
    // How a recording ended, once.
    function told(me, why) {
      if (!me || me.told) return;
      me.told = true;
      tell("recording", me.began, why + (me.dims ? ", screen may lock" : ""));
    }
    // A phone locks its screen after some seconds without a touch, and the recording with it.
    async function wake(me) {
      try {
        const lock = await navigator.wakeLock.request("screen");
        if (goes(me)) me.lock = lock; else lock.release();
      } catch { me.dims = true; }
    }

    // The microphone is on once it is heard, not once it is granted: after a while off screen iOS may
    // hold the page's sound back, and then resume() neither works nor fails. Each try starts anew, the
    // later ones in another way. So it goes too when the sound is lost later: a call, a headset that
    // went. What was said until then stays with the worker.
    async function microphone(me, w) {
      for (let times = 0; times < 5; times++) {
        const asked = performance.now(), tried = [];
        let on = false, grant = 0;
        for (let n = 1; n <= 3 && !on; n++) {
          // The first time the user may be asked, and take their time.
          const first = n === 1 && !times, slow = first ? setTimeout(() => { if (goes(me)) tell("microphone", asked, "not granted yet"); }, 5000) : 0;
          let why = "not granted in time", stream = null;
          try {
            // Plain sound, no filters made for calls: the model does better on it.
            stream = await granted(n > 1 || { echoCancellation: false, noiseSuppression: false, autoGainControl: true }, first ? 0 : 3000);
          } catch (e) {
            if (!me.loud) throw e;
            why = String(e?.name || e);
          } finally { clearTimeout(slow); }
          if (!goes(me)) { stream?.getTracks().forEach((t) => t.stop()); return; }
          if (n === 1) { ready?.(); grant = Math.round(performance.now() - asked); }
          if (stream) why = await hears(me, w, stream, n === 3);
          if (!goes(me)) return;
          if (!why) { tell("microphone", asked, [`try ${n}, granted in ${grant}`, ...tried].join("; ")); on = true; break; }
          tried.push(why);
          // It runs and hears nothing at all: switched off, or it leaves out silence. It may yet come.
          if (n === 3 && me.runs) { tell("microphone", asked, "silent: " + tried.join("; ")); hint("No sound yet"); on = true; break; }
          me.close?.();
          hint("One moment…");
          await new Promise((go) => setTimeout(go, 250)); // iOS lets go of the sound a little later
          if (!goes(me)) return;
        }
        if (!on) { tell("microphone", asked, "no sound: " + tried.join("; ")); break; }
        const gone = await lost(me);
        if (!goes(me)) return;
        tell("microphone", asked, "lost: " + gone);
        me.close?.();
        light.end();
        hint("One moment…");
        await new Promise((go) => setTimeout(go, 250));
        if (!goes(me)) return;
      }
      throw Object.assign(new Error("no sound"), { silent: true });
    }
    // Waits until no sound comes any more, and says why; or until the recording is over.
    async function lost(me) {
      for (let bad = 0, why = ""; ;) {
        await new Promise((go) => setTimeout(go, 300));
        if (!goes(me)) return "";
        why = me.track.readyState !== "live" ? "ended" : me.track.muted ? "muted" : performance.now() - me.came > 600 ? "no pieces" : "";
        // Not at once: a page that was busy gets what waited, and a short sound of the system passes.
        bad = why ? bad + 1 : 0;
        if (bad === 4 || why === "ended") return why;
      }
    }
    // The microphone's stream, or null when it takes longer than `ms` (0: however long).
    function granted(audio, ms) {
      return new Promise((go, no) => {
        let late = false;
        const timer = ms && setTimeout(() => { late = true; go(null); }, ms);
        navigator.mediaDevices.getUserMedia({ audio }).then((stream) => { if (late) stream.getTracks().forEach((t) => t.stop()); go(stream); }, no).finally(() => clearTimeout(timer));
      });
    }
    // One try. "" when there is sound, or else what was there instead.
    async function hears(me, w, stream, session) {
      const track = stream.getAudioTracks()[0], began = performance.now(), is = navigator.audioSession;
      if (session && is) try { is.type = "play-and-record"; } catch {}
      const audio = new (globalThis.AudioContext || globalThis.webkitAudioContext)();
      me.close = () => {
        me.close = me.mic = null;
        me.runs = false;
        stream.getTracks().forEach((t) => t.stop());
        audio.close().catch(() => {});
        if (session && is) try { is.type = "auto"; } catch {}
      };
      me.track = track;
      const mine = me.close, resume = () => { audio.resume().catch(() => {}); };
      let pieces = 0, loud = false, failed = null;
      audio.audioWorklet.addModule("/pwa/dictation-mic.js").then(() => {
        if (me.close !== mine) return;
        const mic = new AudioWorkletNode(audio, "bot-mic", { numberOfOutputs: 1 });
        mic.port.onmessage = ({ data }) => {
          if (d !== me || me.close !== mine) return;
          if (!data) return end(me);
          pieces++;
          me.runs = true;
          me.came = performance.now();
          if (!loud) {
            if (!data.loud) return; // digital silence: a microphone that is on hears something in any room
            loud = me.loud = true;
            me.mic = mic;
            if (me.state === "on") { light.start(button); hint(me.text ? "" : "Listening…"); }
          }
          light.level(data.loud);
          w.postMessage({ type: "sound", x: data.x, loud: data.loud }, [data.x.buffer]);
        };
        audio.createMediaStreamSource(stream).connect(mic).connect(audio.destination);
      }).catch((e) => { failed = e; });
      resume();
      // A call, or another app, took the sound for a while.
      audio.addEventListener("statechange", () => { if (me.close === mine && loud && goes(me) && audio.state !== "running") resume(); });
      // A headset takes a second or two to give sound, once the audio runs.
      while (!loud && !failed && goes(me) && track.readyState === "live" && performance.now() - began < (audio.state === "running" ? 3000 : 1200)) await new Promise((go) => setTimeout(go, 40));
      if (loud) return "";
      return failed ? String(failed.name || failed) : [audio.state, `${pieces} pieces`, track.readyState !== "live" ? track.readyState : track.muted ? "muted" : ""].filter(Boolean).join(" ");
    }
    // All the sound is with the worker.
    function end(me) {
      if (d !== me || me.through) return;
      me.through = true;
      me.close?.();
      worker?.postMessage({ type: "end" });
    }

    function heard(m) {
      if (m.type === "kept") { try { m.ok ? localStorage.setItem(HERE, "1") : localStorage.removeItem(HERE); } catch {} return; }
      if (m.type === "ready") return globalThis.__botHostSay?.({ type: "speechReady", from: m.from, ms: m.ms, why: m.why });
      if (!d) return;
      // The first time the files come from the network. What is said until then is not lost, so nobody
      // has to wait before they speak: only the text comes later.
      if (m.type === "loading") { d.loads = performance.now(); if (d.state === "ends") hint(`Almost ready, ${Math.round(m.part * 100)}%`); return; }
      if (m.type === "words" && d.state === "on") {
        const text = [...m.done, ...m.open].join(" ");
        if (d.mic) hint(text ? "" : "Listening…");
        write(text);
        draw(text, m.done.length);
      }
      if (m.type === "text") {
        try { if (m.lang) localStorage.setItem(NAME, m.lang); } catch {}
        if (m.without) {
          d.lost = true; // it has its word about it
          say(`${new Intl.DisplayNames(["en"], { type: "language" }).of(m.without)} did not load, so the words may be wrong. Check your connection and try again.`);
        }
        ended(m.text, m.lang + (m.without ? " without " + m.without : ""));
      }
      if (m.type === "failed") {
        const text = d.text;
        if (text) return ended(text, "failed: " + m.why);
        drop("failed: " + m.why);
        say(m.net ? "The speech model did not load. Check your connection and try again." : "Could not turn speech into text. Try again.");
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
      const me = d;
      me.lock?.release();
      // The model may still be on its way: the square is back, and a press on it ends the wait.
      setTimeout(() => {
        if (d !== me || me.state !== "ends") return;
        button.classList.add("on");
        name("Stop waiting");
        if (!me.loads) hint("One moment…");
      }, 2500);
      if (!me.mic) return end(me);
      me.mic.port.postMessage("end");
      setTimeout(end, 1000, me); // the audio has come to a stop meanwhile, and does not answer
    }
    // The wait for the last words is given up: those that are there stay.
    function enough() {
      const me = d;
      worker?.postMessage({ type: "drop" });
      // A download that goes on is of use the next time. A worker that says nothing is not.
      if (worker && !(performance.now() - me.loads < 5000)) { worker.terminate(); worker = null; }
      told(me, "the user stopped waiting");
      over();
    }
    async function ended(text, how = "") {
      const me = d;
      me.close?.();
      rest();
      text = text.trim();
      write(text);
      button.classList.remove("on");
      name("Dictate");
      hint("");
      told(me, `${text.length} letters ${how}`.trim() + (me.hid ? ", off screen" : ""));
      if (!text) {
        const long = performance.now() - me.began > 2500;
        over();
        if (me.then === "send") submit();
        else if (long && me.loud && !me.lost) say("No words heard. Try again.");
        return;
      }
      draw(text, Infinity, true);
      me.state = "tidy";
      layer.querySelector(".dict-caret")?.remove();
      light.sweep();
      sheen();
      let better = null;
      try { better = await tidy(text, me.hid); } catch {}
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
      told(d, "sent before its last words");
      over();
      submit();
    }

    // The box is an ordinary one again.
    function over() {
      const me = d;
      d = null;
      me?.lock?.release();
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
    function drop(why = "dropped") {
      const me = d;
      if (!me) return;
      told(me, why);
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
      if (key() !== d.chat || input.value !== d.mine) {
        worker?.postMessage({ type: "drop" });
        told(d, key() !== d.chat ? "another chat" : "typed over");
        over();
      }
      if (note) note.hidden = !input.value;
    }
    function name(text) { button.title = text; button.setAttribute("aria-label", text); button.setAttribute("aria-pressed", String(text === "Stop")); }
    // What the empty box says; "" gives the box its own words back.
    let note = null; // the same over the box, which shows its own words only while it is empty
    function hint(text, me = d) {
      const more = text && text !== "Listening…" ? text : "";
      if (!more) { note?.remove(); note = null; }
      else {
        if (!note) {
          note = document.createElement("div");
          note.className = "dict-note";
          note.setAttribute("role", "status");
          box.parentElement.append(note);
        }
        note.textContent = more;
        note.hidden = !input.value;
      }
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
      else if (button.classList.contains("on")) enough();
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
    // iOS stops the page soon after the app leaves the screen, and its microphone at once: the recording
    // ends there, its words wait in the box. After app.js, which loads a new build then: not with words
    // in the box or on their way.
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden || !d || !box.closest(".lizard-phone")) return;
      d.hid = true;
      if (d.state === "on") stop();
      setTimeout(leave);
    });
    document.addEventListener("keydown", (e) => {
      if (!d || e.isComposing) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (d.state === "on" || d.state === "ends") drop("Escape"); else over(); return; }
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
  // The light on the box: a steady line on its edge and three wide lights that drift along it, a haze
  // outside and a glow inside. They swell with the voice slowly, never with each syllable: light that
  // flickers beside the words takes the eyes off them. Two canvases, one behind the box and one in it,
  // under its text.
  function botDictationLight(box, still) {
    const ROOM = 48; // of the haze, outside the box
    // The brand's green, and what lies next to it on the wheel (DESIGN.md: one green).
    const COLORS = [[16, 185, 129], [40, 200, 175], [16, 185, 129]];
    // Each light's laps a second, where it begins (laps from the microphone), its strength.
    const LIGHTS = [[0.022, 0.04, 1], [-0.018, 0.37, 0.8], [0.015, 0.7, 0.9]];
    const UP = 0.35, DOWN = 1.1; // seconds the light takes to follow the voice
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
      g.scale(1, 1.4 + 2.6 * ny ** 4);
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
      level += (loud - level) * (1 - Math.exp(-dt / (loud > level ? UP : DOWN)));
      const fade = dying ? 1 - (now - dying) / 700 : 1;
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
      const calm = still.matches, lit = [], up = (0.4 + 0.75 * level) * fade;
      for (const [i, [speed, from, power]] of LIGHTS.entries()) {
        const [x, y, nx, ny] = edge(origin + from + (calm ? 0 : speed * t)), c = COLORS[i], p = power * up;
        blob(a, x, y, nx, ny, 40, c, 0.24 * p);
        blob(b, x, y, nx, ny, 46, c, 0.13 * p);
        lit.push([x, y, c, p]);
      }
      // The line on the edge, a little brighter beside each light.
      const line = (style) => { b.strokeStyle = style; b.beginPath(); b.roundRect(0.75, 0.75, w - 1.5, h - 1.5, Math.max(0, r - 0.75)); b.stroke(); };
      b.lineWidth = 1.5;
      line(`rgba(${COLORS[0]},${0.42 * up})`);
      for (const [x, y, c, p] of lit) {
        const f = b.createRadialGradient(x, y, 0, x, y, 170);
        f.addColorStop(0, `rgba(${c.map((v) => v + (255 - v) * 0.2 | 0)},${0.5 * p})`);
        f.addColorStop(1, `rgba(${c},0)`);
        line(f);
      }
      // The start: the light spreads from the microphone.
      if (wave && t < 0.9 && !calm) for (const g of [a, b]) {
        const far = (Math.hypot(Math.max(wave[0], w - wave[0]), h) + 200) * ease(t / 0.9) + 1, f = g.createRadialGradient(...wave, Math.max(0, far - 200), ...wave, far);
        f.addColorStop(0, "#000");
        f.addColorStop(1, "rgba(0,0,0,0)");
        g.globalCompositeOperation = "destination-in";
        g.fillStyle = f;
        g.fillRect(-ROOM, -ROOM, w + ROOM * 2, h + ROOM * 2);
        g.globalCompositeOperation = "lighter";
      }
      // An agent works on the words: a wide, faint light crosses the box, again and again.
      if (sweeping && !calm) {
        const q = ((now - sweeping) % DICT_LAP) / DICT_PASS;
        if (q < 1) {
          const x = -150 + (w + 300) * q, f = b.createLinearGradient(x - 120, 0, x + 120, h * 0.4);
          f.addColorStop(0, "rgba(16,185,129,0)");
          f.addColorStop(0.5, `rgba(40,200,150,${0.15 * fade})`);
          f.addColorStop(1, "rgba(16,185,129,0)");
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
      sweep() { sweeping = performance.now(); loud = 0.3; },
      end() { if (frame && !dying) { dying = performance.now(); loud = 0; } },
    };
  }

  // The dictated text put in order by an agent the user has signed in to (host/src/tidy.rs). Nothing
  // when no host is there, it is too old to know how, or it takes too long: the words stay as they were.
  const botIncognito = () => !!chats.get(activeId)?.incognito;
  // A long text takes an agent longer: about as long as it takes to write it (tidy.rs, wait). `back`: the app
  // was off screen, and its line to the host may need a moment.
  async function botTidy(text, back) {
    for (let i = 0; back && i < 20 && !globalThis.__botConnected?.(); i++) await new Promise((go) => setTimeout(go, 200));
    if (!globalThis.__botSupports?.("tidy")) return null;
    if (text.length > 6000) { globalThis.__botPhone?.toast("Too long to tidy up. The words stay as you said them."); return null; } // tidy.rs, LONGEST
    const m = await globalThis.__botRead({ type: "tidy", text, words: botDictWords(), incognito: botIncognito() }, null, 6000 + 6 * text.length);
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
