  // The end of the first run (Web/pwa/first-run/real.js): the empty chat, on the AI that was just
  // connected, with the first task in the composer. The user sends it.
  globalThis.__botWelcome = (ai, text) => {
    botNewChat();
    if (ai && chats.get(activeId)?.harness !== ai) botChooseHarness(chats.get(activeId), ai);
    const chat = chats.get(activeId);
    if (text && chat) {
      chat.draft = els.input.value = text;
      autosize();
      syncComposer();
      savePrefsSoon();
    }
    els.input.focus({ preventScroll: true });
  };

