  async sim() {
    const look = () => evaluate(`JSON.stringify({ kb: document.documentElement.style.getPropertyValue("--kb"), body: [document.body.className, Math.round(document.body.getBoundingClientRect().height)], inner: innerHeight, vv: Math.round(visualViewport.height), focus: document.activeElement?.id || document.activeElement?.tagName, thumbs: document.querySelectorAll("#attach-thumbs > *").length, startup: !document.getElementById("panel-startup")?.hidden, born: Math.round(performance.timeOrigin), errors: window.__errors })`).catch((e) => "NO ANSWER " + e.message);
    const mem = () => spawnSync("sh", ["-c", "ps axo rss,command | grep WebKit.WebContent | grep -v grep | awk '{if($1>m)m=$1}END{print int(m/1024)}'"]).stdout.toString().trim() + " MB";
    const say = async (what) => { console.log("PROBE", new Date().toISOString().slice(11, 19), what, mem(), await look()); await screenshot(what.replace(/\W+/g, "-")); };
    await waitFor(opened, 180000); await sleep(2000); await say("opened");
    const spot = async (q) => JSON.parse(await evaluate(`(() => { const r = ${q}.getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()`));
    const stack = (why) => { const r = spawnSync("sh", ["-c", "P=$(pgrep -f 'LizardBot.app/LizardBot' | head -1); echo pid $P; ps -o %cpu,rss,stat -p $P; sample $P 1 -mayDie 2>/dev/null | sed -n '/Call graph/,/Thread_.*[^m]$/p' | head -90"]); console.log("STACK", why, "\n" + r.stdout.toString()); };
    console.log("PAGE", await evaluate(`JSON.stringify({ input: (() => { const i = document.getElementById("file-input"), r = i.getBoundingClientRect(); return [getComputedStyle(i).display, r.width, r.height, i.outerHTML]; })() })`));
    await evaluate(`(document.activeElement?.blur(), 1)`); await sleep(1000);
    let taps = 0;
    const real = act; const tapped = async (a) => { const n = ++taps, t = setTimeout(() => stack("20 s after tap " + n), 20000); try { return await real(a); } finally { clearTimeout(t); } };
    for (const round of [1, 2, 3]) {
      if (round > 1) { await tapped({ op: "tap", ...await spot(`document.getElementById("composer-input")`) }); await sleep(1500); await say("typing " + round); }
      await tapped({ op: "tap", ...await spot(`document.getElementById("attach-file-btn")`) }); await sleep(1500);
      await tapped({ op: "label", text: "Photo Library" }); await sleep(5000); await say("library " + round);
      await tapped({ op: "tap", x: 66, y: 378 }); await sleep(800); await tapped({ op: "tap", x: 365, y: 105 });
      for (const s of [1, 2, 4]) { await sleep(s * 1000); await say("picked " + round + " +" + s); }
    }
    spawnSync("pkill", ["-9", "-f", "WebKit.WebContent"]); console.log("PROBE killed");
    for (const s of [300, 700, 1500, 3000, 6000]) { await sleep(s); await screenshot("killed-" + s); }
    console.log("PROBE after the kill", await look());
  },
