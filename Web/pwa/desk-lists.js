"use strict";
// The sidebar's buttons on a computer (Files, New chat). They are on screen from the first
// frame; mount() moves them into the panel's own chat list once it is there.
(function () {
  if (!document.body.classList.contains("lizard-desk")) return;
  const openFiles = () => globalThis.__botSearch.view("/workspace", true, "");

  function mount(pending) {
    const nav = document.querySelector(".desk-nav");
    if (!nav) return;
    for (const button of document.querySelectorAll("#first-side [data-desk-tool], #first-side #first-new")) {
      button.removeAttribute("aria-busy");
      button.disabled = false;
      button.className = "desk-nav-item";
      button.removeAttribute("aria-current");
      button.onclick = button.id === "first-new"
        ? () => document.getElementById("new-chat-btn")?.click()
        : openFiles;
      nav.appendChild(button);
    }
    if (pending && nav.contains(pending)) openFiles();
  }

  window.__botDeskLists = { mount };
})();
