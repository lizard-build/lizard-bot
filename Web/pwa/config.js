"use strict";
// Lizard Crew's cloud (/bot/config.js) as the phone's web app uses it: the host knows it is a
// phone (no Mac or Chrome tools), and the panel's texts speak of a phone. Loaded after it.
(function () {
  const cloud = globalThis.__STUDIO_CLOUD__;
  cloud.client = "phone";
  cloud.browserLabel = "Cloud chats can use Chrome on your Mac when Lizard Crew is open there";
  cloud.signInText = "Sign in with Lizard to run your chats. A Lizard sandbox runs the agent and keeps working while your phone sleeps; turn on notifications to hear when it is done.";
})();
