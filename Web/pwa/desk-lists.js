"use strict";
// The buttons that are on screen from the first frame and live on in the panel: the New chat row
// goes into the panel's own chat list, and on a phone the sections' menu (#rail) to that list.
// mount() moves them once the list is there; `pending` is what was pressed before that.
(function () {
  const desk = document.body.classList.contains("lizard-desk");
  function mount(pending) {
    const rail = document.getElementById("rail");
    if (!desk) document.querySelector(".chat-menu-panel")?.append(rail);
    if (pending?.dataset.go) window.__botSectionsMenu(false);
    rail.querySelector('[data-go="settings"]').removeAttribute("aria-busy");
    const nav = document.querySelector(".desk-nav");
    const fresh = document.getElementById("first-new"), hat = document.getElementById("first-hat");
    if (nav && fresh) {
      fresh.disabled = hat.disabled = false;
      fresh.removeAttribute("aria-current");
      hat.removeAttribute("aria-current");
      fresh.className = "desk-nav-item";
      fresh.onclick = () => document.getElementById("new-chat-btn")?.click();
      // The incognito chat's hat, at the end of the row.
      hat.className = "desk-side-btn desk-new-hat";
      hat.onclick = () => globalThis.__botIncognitoChat.make();
      nav.appendChild(fresh.parentElement);
    }
    const tool = pending?.dataset.deskTool || pending?.dataset.go;
    if (tool === "search") globalThis.__botSearch.open();
    if (tool === "bot") globalThis.__botBots?.create();
    if (tool === "settings") document.getElementById("settings-btn").click();
  }
  window.__botDeskLists = { mount };
})();
