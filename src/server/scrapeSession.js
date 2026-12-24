// ─────────────────────────────
// Scrape session recorder
// ─────────────────────────────
// Scraping events are only broadcast to the browsers connected at that
// moment. This records the current/last scraping session (its log, and any
// prompt or scraper error still waiting for an answer) so a browser that was
// closed and reopened can rebuild the progress modal and answer it.
//
// It works as an extra pseudo-client: routes broadcast with
// req.wss.clients.forEach(...), and the view returned by createWssView()
// includes the recorder in that iteration, so it receives every event (even
// with no browser connected) and the pending callbacks routes attach to
// each client.

const MAX_LOG = 1000;
const END_EVENTS = new Set(['complete', 'error']);
// Answer-waiting events, resent to a reconnecting browser instead of being replayed
const INTERACTIVE_EVENTS = new Set(['prompt', 'scraperError']);

const session = {
  running: false,
  acknowledged: true, // the user has seen the end of the last session
  log: [],            // [{ event, data }]
  pendingPrompt: null,       // data of the 'prompt' event still waiting for an answer
  pendingScraperError: null  // data of the 'scraperError' event still waiting for an answer
};

const recorder = {
  readyState: 1, // WebSocket.OPEN
  pendingPrompts: {},
  pendingScraperError: null,
  send(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }
    const { event, data } = msg;
    if (!event) return;

    if (!session.running && !END_EVENTS.has(event)) {
      session.running = true;
      session.acknowledged = false;
      session.log = [];
      session.pendingPrompt = null;
      session.pendingScraperError = null;
      recorder.pendingPrompts = {};
      recorder.pendingScraperError = null;
    }

    if (event === 'prompt') session.pendingPrompt = data;
    else if (event === 'promptDone') session.pendingPrompt = null;
    else if (event === 'scraperError') session.pendingScraperError = data;

    if (!INTERACTIVE_EVENTS.has(event)) {
      // Only the text matters for the replay; data like mergedData can be large
      const { message, scraperName, code, reason } = data || {};
      session.log.push({ event, data: { message, scraperName, code, reason } });
      if (session.log.length > MAX_LOG) session.log.splice(0, session.log.length - MAX_LOG);
    }

    if (END_EVENTS.has(event)) {
      session.running = false;
      session.pendingPrompt = null;
      session.pendingScraperError = null;
    }
  }
};

/** Object to hand to routes as req.wss: same clients.forEach API, recorder included */
function createWssView(wss) {
  return {
    clients: {
      forEach(fn) {
        fn(recorder);
        wss.clients.forEach(fn);
      }
    }
  };
}

/** Pending prompt callback, for a browser that connected after the prompt was sent */
function takePromptCallback(promptId) {
  const cb = recorder.pendingPrompts[promptId];
  delete recorder.pendingPrompts[promptId];
  if (session.pendingPrompt && session.pendingPrompt.promptId === promptId) session.pendingPrompt = null;
  return cb;
}

/** Pending scraper-error callback, same idea as takePromptCallback */
function takeScraperErrorCallback() {
  const cb = recorder.pendingScraperError;
  recorder.pendingScraperError = null;
  session.pendingScraperError = null;
  return cb;
}

function getState() {
  return {
    running: session.running,
    acknowledged: session.acknowledged,
    log: session.log,
    pendingPrompt: session.pendingPrompt,
    pendingScraperError: session.pendingScraperError
      ? { scraperName: session.pendingScraperError.scraperName, message: session.pendingScraperError.message }
      : null
  };
}

function acknowledge() {
  if (!session.running) session.acknowledged = true;
}

module.exports = { createWssView, takePromptCallback, takeScraperErrorCallback, getState, acknowledge };
