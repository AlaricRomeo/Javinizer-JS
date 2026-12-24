/**
 * FlareSolverr client for r18dev-fs scraper
 * Handles Cloudflare protection via FlareSolverr with a persistent session
 */

const cheerio = require('cheerio');

const FLARESOLVERR_URL = process.env.FLARESOLVERR_URL || 'http://localhost:8191';
const SESSION_ID = 'r18dev-fs';

// Minimum gap between two page loads (+ random jitter): bursts get us Cloudflare 1015
const MIN_GAP_MS = 3000;
const JITTER_MS = 1500;
const RATE_LIMIT_WAIT_MS = 10000; // Pause before retrying a 1015-blocked page

let sessionInitialized = false;
let lastFetch = 0;

async function throttle() {
  const wait = lastFetch + MIN_GAP_MS + Math.random() * JITTER_MS - Date.now();
  if (wait > 0) {
    console.error(`[FlareSolverr] Waiting ${(wait / 1000).toFixed(1)}s before next request...`);
    await new Promise(res => setTimeout(res, wait));
  }
  lastFetch = Date.now();
}

async function callFlareSolverr(payload) {
  let response;
  try {
    response = await fetch(`${FLARESOLVERR_URL}/v1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (error) {
    throw new Error(`FlareSolverr not reachable at ${FLARESOLVERR_URL} (${error.message})`);
  }

  if (!response.ok) {
    throw new Error(`FlareSolverr HTTP error: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  if (data.status !== 'ok') {
    throw new Error(`FlareSolverr error: ${data.message || 'Unknown error'}`);
  }
  return data;
}

async function createSession() {
  if (sessionInitialized) return;

  console.error('[FlareSolverr] Creating persistent session...');
  try {
    await callFlareSolverr({ cmd: 'sessions.create', session: SESSION_ID });
    console.error(`[FlareSolverr] Session created: ${SESSION_ID}`);
  } catch (error) {
    // Unreachable FlareSolverr: stop here, the next request would fail anyway
    if (error.message.includes('not reachable')) throw error;
    // Session might already exist, reuse it
    console.error(`[FlareSolverr] Session creation failed (might already exist): ${error.message}`);
  }
  sessionInitialized = true;
}

/**
 * Fetch a page through FlareSolverr and return its body text (the JSON of
 * a JSON page, which the browser wraps in <pre>)
 * @param {string} url - URL to fetch
 * @param {boolean} retried - Already retried after a 1015 block
 * @returns {Promise<string>} Page body text
 */
async function fetchText(url, retried = false) {
  await createSession();
  await throttle();

  console.error(`[FlareSolverr] Fetching ${url}...`);
  const data = await callFlareSolverr({ cmd: 'request.get', url, session: SESSION_ID, maxTimeout: 60000 });
  if (!data.solution) throw new Error('FlareSolverr returned no solution');

  const text = cheerio.load(data.solution.response || '')('body').text().trim();

  // Cloudflare 1015: the site banned us for a while. Wait and retry once,
  // then stop the batch instead of reading every page as "not found".
  if (/error 1015|you are being rate limited/i.test(text)) {
    if (!retried) {
      console.error(`[FlareSolverr] Rate limited (Cloudflare 1015), retrying in ${RATE_LIMIT_WAIT_MS / 1000}s...`);
      await new Promise(res => setTimeout(res, RATE_LIMIT_WAIT_MS));
      return await fetchText(url, true);
    }
    const e = new Error('Rate limited by R18.dev (Cloudflare 1015)');
    e.code = 'RATE_LIMITED';
    throw e;
  }

  console.error('[FlareSolverr] Page fetched successfully');
  return text;
}

async function destroySession() {
  if (!sessionInitialized) return;

  console.error('[FlareSolverr] Destroying session...');
  try {
    await callFlareSolverr({ cmd: 'sessions.destroy', session: SESSION_ID });
    console.error('[FlareSolverr] Session destroyed');
  } catch (error) {
    console.error(`[FlareSolverr] Session destruction failed: ${error.message}`);
  }
  sessionInitialized = false;
}

module.exports = {
  fetchText,
  createSession,
  destroySession
};
