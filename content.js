"use strict";

// Runs in every frame at document_start. It tells the background script that
// this document exists so the background can inject the right CSS into it.
// docId separates one document from the next one loaded in the same frame.
(() => {
  const docId =
    (self.crypto && crypto.randomUUID && crypto.randomUUID()) ||
    String(Date.now()) + Math.random().toString(16).slice(2);

  const announce = () => {
    browser.runtime.sendMessage({ type: "frame-ready", docId }).catch(() => {});
  };

  browser.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "noctalia-refresh") announce();
  });

  announce();
})();
