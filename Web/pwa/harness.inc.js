  // Only hosts that advertise the ACP bridge can receive Grok or Gemini messages.
  // Older ones interpret an unknown agent as Claude.
  function botAcp(id) { return id === "grok" || id === "gemini"; }
  function botAcpReady(agents) {
    for (const id of ["grok", "gemini"]) {
      harnessReady[id] = Array.isArray(agents) && agents.includes(id);
      harnessChecked[id] = true;
      agentInstalled[id] = harnessReady[id];
    }
    if (els.harnessMenu && menuIsOpen(els.harnessMenu)) renderHarnessMenu();
  }

  function botAcpComposer(chat) {
    const acp = botAcp(chat.harness);
    document.body.classList.toggle("bot-acp", acp);
    els.modelBtn.disabled = acp;
    els.modelBtn.title = acp ? harnessLabel(chat.harness) + " uses its default model" : "Model";
    if (acp) {
      chat.model = "default";
      chat.mode = "default";
      chat.effort = null;
    }
  }

  function botAcpLogin(chat, auto) {
    const provider = harnessLabel(chat.harness);
    const gemini = chat.harness === "gemini";
    // Grok's CLI also signs in with a Grok account (`grok login --device-auth` on the host).
    const account = chat.harness === "grok";
    chat.loginCard?.remove();
    const card = chat.loginCard = el("div", "login-card waiting");
    card._auto = auto;
    const title = el("div", "login-title-row");
    card._icon = el("span", "login-icon");
    card._icon.innerHTML = HARNESS_ICON(chat.harness, 16);
    title.append(card._icon, el("span", "login-title", "Connect " + provider));
    card._status = el("div", "login-status", account
      ? "Sign in with your Grok account or paste an API key. This sandbox stores it, and anyone with access to the sandbox can use it."
      : "This sandbox stores the key. Anyone with access to the sandbox can use it.");
    const open = el("button", account ? "rc-copy" : "login-open", "Get an API key");
    open.type = "button";
    open.onclick = () => chrome.tabs.create({ url: gemini ? "https://aistudio.google.com/apikey" : "https://console.x.ai/" });
    let actions = open;
    if (account) {
      const signIn = el("button", "login-open", "Sign in with Grok");
      signIn.type = "button";
      signIn.onclick = () => {
        if (chat.loginCard !== card || signIn.disabled) return;
        if (!connected || !harnessReady.grok || !post({ type: "authLogin", id: chat.id })) {
          card._status.textContent = "Reconnect to the sandbox and try again.";
          return;
        }
        signIn.disabled = true;
        card._status.textContent = "Starting sign-in…";
      };
      actions = el("div", "rc-actions");
      actions.append(signIn, open);
    }
    const row = el("form", "login-row");
    const input = el("input", "login-input");
    input.type = "password";
    input.autocomplete = "off";
    input.placeholder = provider + " API key";
    input.setAttribute("aria-label", input.placeholder);
    input.required = true;
    const submit = el("button", "login-submit", "Save");
    submit.type = "submit";
    row.append(input, submit);
    row.onsubmit = (e) => {
      e.preventDefault();
      if (chat.loginCard !== card || !input.value.trim() || submit.disabled) return;
      if (!connected || !harnessReady[chat.harness] || !post({ type: "acpKey", id: chat.id, key: input.value.trim() })) {
        card._status.textContent = "Reconnect to the sandbox and try again.";
        return;
      }
      input.value = "";
      submit.disabled = true;
    };
    const cancel = el("button", "login-fallback", "Cancel");
    cancel.type = "button";
    cancel.onclick = () => {
      input.value = "";
      chat.loginCard = null;
      card.remove();
      if (auto) chat.queue = chat.queue.filter((q) => !q.silent);
    };
    card.append(title, card._status, actions, row, cancel);
    card._controls = [actions, row, cancel];
    append(chat, card);
    if (chat.id === activeId) input.focus({ preventScroll: true });
  }
