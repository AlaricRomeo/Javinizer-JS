/**
 * Shared real-browser session for scrapers behind Cloudflare, where the user
 * solves the challenge by hand when it doesn't pass on its own.
 *
 * The scraper runs as a short-lived child process (one per scrape), but the
 * browser outlives it: Chrome is spawned detached with a DevTools port, and
 * its endpoint is saved in browser-state.json (in the scraper's folder) so the
 * next scrape reconnects to the same, already-past-Cloudflare window instead
 * of launching a new one. A detached watchdog (browser-watchdog.js) kills it
 * after IDLE_MS of inactivity — past that, Cloudflare would challenge again.
 */

const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { loadConfig } = require('../../src/core/config');
const { desktopEnv } = require('../../src/core/serviceManager');

const WATCHDOG_SCRIPT = path.join(__dirname, 'browser-watchdog.js');
const CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 6 hours
const IDLE_MS = 10 * 60 * 1000; // Close the shared browser after 10 min unused
const MAX_OPS = 80; // Max page loads per session
// Minimum gap between two page loads (+ random jitter), across processes:
// bursts get us Cloudflare 1015.
const MIN_GAP_MS = 3000;
const JITTER_MS = 1500;
const RATE_LIMIT_WAIT_MS = 10000; // Pause before retrying a 1015-blocked page
const AUTO_PASS_WAIT_MS = 10000; // A real browser often passes the challenge on its own

/**
 * Runs in the page. Generic blockers: 'ratelimit' (Cloudflare 1015) and
 * 'cloudflare' (challenge page), else null. Sites add their own on top.
 */
function cloudflareBlocker() {
  if (/error 1015|you are being rate limited/i.test(document.body ? document.body.innerText : '')) return 'ratelimit';
  if (/just a moment|attention required/i.test(document.title || '')) return 'cloudflare';
  if (document.querySelector('#challenge-form, #challenge-running, .cf-turnstile, iframe[src*="challenges.cloudflare.com"]')) return 'cloudflare';
  return null;
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function killPid(pid) {
  if (!isAlive(pid)) return;
  try {
    process.kill(pid, process.platform === 'win32' ? 'SIGTERM' : 'SIGKILL');
    console.error('[Browser] Browser process killed');
  } catch (e) {
    console.error(`[Browser] Could not kill browser process: ${e.message}`);
  }
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })
  ]).finally(() => clearTimeout(timer));
}

function getExecutablePath() {
  try {
    const cfg = loadConfig();
    if (cfg.browserPath) return cfg.browserPath;
  } catch (_) {}
  return process.env.PUPPETEER_EXECUTABLE_PATH || puppeteer.executablePath();
}

/**
 * @param {object} opts
 * @param {string} opts.dir - Scraper folder: holds browser-data/ and browser-state.json
 * @param {string} opts.tag - Log prefix, e.g. 'JavLibrary Scrape'
 * @param {string} opts.siteName - Site name for error messages, e.g. 'JavLibrary'
 * @param {string} opts.homeUrl - Page opened at session start to check the Cloudflare state
 * @param {string} opts.promptKey - i18n key of the "solve it in the browser" prompt
 * @param {Function} [opts.siteBlocker] - Runs in the page after the Cloudflare
 *   checks: returns a site-specific blocker name, or null when the page is usable
 */
function createCfBrowser({ dir, tag, siteName, homeUrl, promptKey, siteBlocker }) {
  const USER_DATA_DIR = path.join(dir, 'browser-data');
  const STATE_FILE = path.join(dir, 'browser-state.json');

  let browser = null;
  let sessionPage = null; // Keep the same page/tab alive
  let ops = 0; // Session usage counter

  function cleanStaleLocks() {
    if (!fs.existsSync(USER_DATA_DIR)) return;
    for (const lockFile of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      const lockPath = path.join(USER_DATA_DIR, lockFile);
      try {
        if (fs.existsSync(lockPath)) {
          fs.rmSync(lockPath, { force: true });
          console.error(`[${tag}] Removed stale lock: ${lockFile}`);
        }
      } catch (_) {}
    }
  }

  function cleanOldCache() {
    if (!fs.existsSync(USER_DATA_DIR)) return;
    try {
      const ageMs = Date.now() - fs.statSync(USER_DATA_DIR).mtimeMs;
      if (ageMs <= CACHE_MAX_AGE_MS) {
        // Cache is fresh but might have stale locks from crashed browser
        cleanStaleLocks();
        return;
      }
      console.error(`[${tag}] Cache is older than 6h, cleaning...`);
      try {
        fs.rmSync(USER_DATA_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        console.error(`[${tag}] Cache cleaned`);
      } catch (rmError) {
        console.error(`[${tag}] Could not remove cache: ${rmError.message}`);
        cleanStaleLocks();
      }
    } catch (error) {
      console.error(`[${tag}] Error checking cache: ${error.message}`);
    }
  }

  function readState() {
    try {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
    } catch (_) {
      return null;
    }
  }

  function writeState(patch) {
    const next = { ...(readState() || {}), ...patch };
    try {
      fs.writeFileSync(STATE_FILE, JSON.stringify(next), 'utf-8');
    } catch (e) {
      console.error(`[Browser] Could not write browser state: ${e.message}`);
    }
  }

  function removeState() {
    try { fs.rmSync(STATE_FILE, { force: true }); } catch (_) {}
  }

  /**
   * Wait until at least MIN_GAP_MS (+ jitter) passed since the last page load,
   * also one done by a previous scraper process (tracked in the state file).
   */
  async function throttle() {
    const last = (readState() || {}).lastFetch || 0;
    const wait = last + MIN_GAP_MS + Math.random() * JITTER_MS - Date.now();
    if (wait > 0) {
      console.error(`[${tag}] Waiting ${(wait / 1000).toFixed(1)}s before next request...`);
      await new Promise(res => setTimeout(res, wait));
    }
    writeState({ lastFetch: Date.now() });
  }

  /**
   * Spawn a detached Chrome with a DevTools port, independent from this
   * process's lifetime (puppeteer.launch() would kill it on exit).
   * @returns {Promise<{pid: number, wsEndpoint: string}>}
   */
  async function launchDetachedChrome() {
    const portFile = path.join(USER_DATA_DIR, 'DevToolsActivePort');
    try { fs.rmSync(portFile, { force: true }); } catch (_) {}

    const args = [
      `--user-data-dir=${USER_DATA_DIR}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
      '--disable-features=IsolateOrigins,site-per-process',
      '--disable-infobars',
      '--window-size=1920,1080',
      'about:blank'
    ];

    // As a service there is no graphical session in the environment: borrow it
    // from the user's systemd manager, or go headless when there is none at all
    const env = desktopEnv();
    if (process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) args.unshift('--headless=new');

    const child = spawn(getExecutablePath(), args, { detached: true, stdio: 'ignore', env });
    child.unref();

    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Browser exited during launch (code ${child.exitCode})`);
      try {
        const [port, wsPath] = fs.readFileSync(portFile, 'utf-8').split('\n').map(l => l.trim());
        if (port && wsPath) return { pid: child.pid, wsEndpoint: `ws://127.0.0.1:${port}${wsPath}` };
      } catch (_) {}
      await new Promise(res => setTimeout(res, 200));
    }

    killPid(child.pid);
    throw new Error('Browser launch timeout after 30s');
  }

  function startWatchdog(pid) {
    const child = spawn(process.execPath, [WATCHDOG_SCRIPT, String(pid), STATE_FILE, String(IDLE_MS)], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref();
  }

  /**
   * Connect to the shared browser, reusing the running one when it's still
   * within IDLE_MS, otherwise launching a fresh one.
   * @returns {Promise<boolean>} true if a new browser was launched
   */
  async function initBrowser() {
    if (browser && browser.isConnected()) return false;

    let launched = false;
    const state = readState();

    if (state && isAlive(state.pid)) {
      if (Date.now() - (state.lastUsed || 0) < IDLE_MS) {
        try {
          browser = await withTimeout(
            puppeteer.connect({ browserWSEndpoint: state.wsEndpoint, defaultViewport: null }),
            10000,
            'Connect timeout'
          );
          console.error('[Browser] Reusing already open browser');
        } catch (e) {
          console.error(`[Browser] Could not reuse open browser (${e.message}), relaunching...`);
          killPid(state.pid);
        }
      } else {
        console.error('[Browser] Open browser idle too long, relaunching...');
        killPid(state.pid);
      }
    }

    if (!browser) {
      removeState();
      cleanOldCache();

      console.error('[Browser] Launching browser...');
      const { pid, wsEndpoint } = await launchDetachedChrome();
      browser = await withTimeout(
        puppeteer.connect({ browserWSEndpoint: wsEndpoint, defaultViewport: null }),
        10000,
        'Connect timeout'
      );
      writeState({ pid, wsEndpoint });
      startWatchdog(pid);
      launched = true;
    }

    writeState({ lastUsed: Date.now(), busyPid: process.pid });

    browser.on('disconnected', () => {
      console.error('[Browser] Browser disconnected unexpectedly');
      browser = null;
      sessionPage = null;
      ops = 0;
    });

    console.error('[Browser] Browser ready with persistent session');
    return launched;
  }

  /** What's blocking the page, if anything (see cloudflareBlocker/siteBlocker) */
  async function detectBlocker(page) {
    try {
      return await page.evaluate(cloudflareBlocker) ||
        (siteBlocker ? await page.evaluate(siteBlocker) : null);
    } catch (_) {
      return 'unknown';
    }
  }

  /**
   * Wait for interactive user confirmation via WebSocket
   * Sends a prompt message to stdout and waits for response on stdin
   */
  async function waitForUserConfirmation(message) {
    return new Promise((resolve) => {
      // Send prompt message to stdout (will be intercepted by ScraperManager)
      console.log(`__PROMPT__:${JSON.stringify({ type: 'confirm', message })}`);

      const onData = (data) => {
        try {
          const response = JSON.parse(data.toString().trim());
          cleanup();
          resolve(response.response === true);
        } catch (error) {
          console.error(`[Browser] Error parsing response: ${error.message}`);
          cleanup();
          resolve(false);
        }
      };

      // Poll the page: as soon as it's usable, go on without waiting for
      // the click and tell the UI to close the dialog.
      const poll = setInterval(async () => {
        if (!sessionPage || await detectBlocker(sessionPage) !== null) return;
        cleanup();
        console.error(`[Browser] ${siteName} page detected, continuing automatically`);
        console.log('__PROMPT_DONE__');
        resolve(true);
      }, 2000);

      const cleanup = () => {
        clearInterval(poll);
        process.stdin.removeListener('data', onData);
        process.stdin.pause();
      };

      process.stdin.on('data', onData);
      process.stdin.resume();
    });
  }

  async function askUserToUnblock() {
    // Give the challenge a chance to pass on its own before bothering the user
    const deadline = Date.now() + AUTO_PASS_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise(res => setTimeout(res, 1000));
      if (await detectBlocker(sessionPage) === null) {
        console.error('[Browser] Challenge passed on its own');
        return;
      }
    }

    console.error('[Browser] ========================================');
    console.error('[Browser] Browser window is now open.');
    console.error('[Browser] Please solve the challenge, then click "Continue"');
    console.error('[Browser] ========================================');

    // The message key is translated by the frontend i18n system
    const confirmed = await waitForUserConfirmation(promptKey);
    if (!confirmed) {
      throw new Error('User canceled browser initialization');
    }
  }

  /**
   * Initialize session: reuse/launch the browser and ask the user to solve
   * Cloudflare only when the homepage is actually blocked.
   */
  async function initSession() {
    const launched = await initBrowser();

    const pages = await browser.pages();
    sessionPage = pages[0] || await browser.newPage();

    // Disable the HTTP cache for this page's whole lifetime so every navigation
    // reflects the real Cloudflare state (equivalent to always doing ctrl+F5),
    // instead of a stale cached page making it look like the challenge already passed.
    // Per-connection setting, so it's re-applied on every reconnect.
    try {
      await sessionPage.setCacheEnabled(false);
    } catch (cacheError) {
      console.error('[Browser] Could not disable cache (not critical):', cacheError.message);
    }

    console.error(`[Browser] Opening ${siteName} homepage...`);
    await throttle();
    await sessionPage.goto(homeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

    if (launched) {
      // Minimize the browser window (works on Linux, Windows behavior varies)
      try {
        const session = await sessionPage.target().createCDPSession();
        const { windowId } = await session.send('Browser.getWindowForTarget');
        await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
        console.error('[Browser] Browser window minimized');
      } catch (minimizeError) {
        console.error('[Browser] Could not minimize window (not critical):', minimizeError.message);
      }
    }

    const blocker = await detectBlocker(sessionPage);
    if (!blocker) {
      console.error('[Browser] Session still valid, no confirmation needed');
      return;
    }

    console.error(`[Browser] Page blocked (${blocker}), waiting for user...`);
    await askUserToUnblock();
    console.error('[Browser] Session initialized, browser will stay open');
  }

  /**
   * Load a page in the shared session tab
   * @param {string} url - URL to fetch
   * @param {object} [options]
   * @param {boolean} [options.text] - Return the body text (e.g. a JSON
   *   response) instead of the page HTML
   * @returns {Promise<string>} HTML content, or body text
   */
  async function fetchPage(url, { text = false } = {}, retried = false) {
    // Reuse the same page/tab from initSession - don't create new ones
    if (!sessionPage || !browser || !browser.isConnected()) {
      console.error(`[${tag}] Browser disconnected, reinitializing...`);
      await initSession();
    }

    if (ops >= MAX_OPS) {
      const e = new Error('Session limit reached');
      e.code = 'SESSION_LIMIT';
      throw e;
    }

    try {
      await throttle();
      console.error(`[${tag}] Fetching ${url}...`);
      await sessionPage.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

      // Cloudflare can come back mid-session: let the user solve it, then retry once.
      if (await detectBlocker(sessionPage) === 'cloudflare') {
        console.error(`[${tag}] Cloudflare challenge detected, waiting for user...`);
        await askUserToUnblock();
        await throttle();
        await sessionPage.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      }

      // Cloudflare 1015: the site banned us for a while. Wait and retry once,
      // then stop the batch instead of reading every page as "not found".
      if (await detectBlocker(sessionPage) === 'ratelimit') {
        if (!retried) {
          console.error(`[${tag}] Rate limited (Cloudflare 1015), retrying in ${RATE_LIMIT_WAIT_MS / 1000}s...`);
          await new Promise(res => setTimeout(res, RATE_LIMIT_WAIT_MS));
          writeState({ lastUsed: Date.now() });
          return await fetchPage(url, { text }, true);
        }
        const e = new Error(`Rate limited by ${siteName} (Cloudflare 1015)`);
        e.code = 'RATE_LIMITED';
        throw e;
      }

      const content = text
        ? await sessionPage.evaluate(() => document.body ? document.body.innerText : '')
        : await sessionPage.content();
      ops++;
      writeState({ lastUsed: Date.now() });

      console.error(`[${tag}] Page fetched successfully`);
      return content;

    } catch (error) {
      const isDisconnected = error.message.includes('Target closed') ||
                            error.message.includes('Session closed') ||
                            error.message.includes('Protocol error') ||
                            error.message.includes('Connection closed') ||
                            !browser ||
                            !browser.isConnected();

      if (isDisconnected) {
        console.error(`[${tag}] Browser disconnected during fetch, attempting recovery...`);
        try {
          browser = null;
          sessionPage = null;
          ops = 0;

          await initSession();
          console.error(`[${tag}] Recovery successful, retrying fetch...`);
          return await fetchPage(url, { text }); // Retry once
        } catch (retryError) {
          console.error(`[${tag}] Recovery failed: ${retryError.message}`);
          throw retryError;
        }
      }

      console.error(`[${tag}] Error: ${error.message}`);
      throw error;
    }
  }

  /**
   * Detach from the shared browser without closing it, so the next scrape
   * can reuse it. The watchdog closes it after IDLE_MS of inactivity.
   */
  async function releaseBrowser() {
    if (!browser) return;
    writeState({ lastUsed: Date.now(), busyPid: null });
    try {
      browser.removeAllListeners('disconnected');
      await browser.disconnect();
      console.error('[Browser] Detached from browser (left open for reuse)');
    } catch (error) {
      console.error(`[Browser] Error detaching from browser: ${error.message}`);
    } finally {
      browser = null;
      sessionPage = null;
      ops = 0;
    }
  }

  /** Close the shared browser for good */
  async function closeBrowser() {
    const state = readState();
    if (browser) {
      browser.removeAllListeners('disconnected');
      try { await browser.disconnect(); } catch (_) {}
    }
    if (state) killPid(state.pid);
    removeState();
    browser = null;
    sessionPage = null;
    ops = 0;
  }

  return { initSession, fetchPage, releaseBrowser, closeBrowser };
}

module.exports = { createCfBrowser };
