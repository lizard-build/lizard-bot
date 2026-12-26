"use strict";
// /flow/: every made-up account of demo.js, picked in the bar on top.
(function () {
  const row = document.querySelector(".fl-who");
  let who = new URLSearchParams(location.search).get("as");
  if (!BotFlow.WHO[who]) who = "new";
  const demo = window.__flow = BotFlow.mount(document.getElementById("fl-app"), document.getElementById("fl-page"), who);
  row.innerHTML = Object.entries(BotFlow.WHO).map(([id, w]) => `<button type="button" role="radio" data-who="${id}" aria-checked="${id === who}">${w.name}</button>`).join("");
  row.addEventListener("click", (e) => {
    const b = e.target.closest("[data-who]");
    if (!b) return;
    who = b.dataset.who;
    for (const x of row.children) x.setAttribute("aria-checked", x === b);
    history.replaceState(null, "", "?as=" + who);
    demo.again(who);
  });
  document.getElementById("fl-again").addEventListener("click", () => demo.again());
})();
