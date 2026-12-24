/**
 * Browser management for r18dev scraper
 * r18.dev sits behind Cloudflare: pages load in a real, shared browser where
 * the user solves the challenge when it doesn't pass on its own (see ../cfBrowser.js)
 */

const { createCfBrowser } = require('../cfBrowser');
const { parseJsonPage } = require('./scrape');

const BASE = 'https://r18.dev/videos/vod/movies/detail/-';

const session = createCfBrowser({
  dir: __dirname,
  tag: 'R18Dev',
  siteName: 'R18.dev',
  homeUrl: 'https://r18.dev/',
  promptKey: 'r18devCloudflare'
});

/**
 * Look a DVD code up, like the site's own search box does
 * @param {string} code - DVD code (e.g., "SDDM-943")
 * @returns {Promise<string|null>} Content ID (e.g., "jur618"), null if not on r18.dev
 */
async function searchCode(code) {
  console.error(`[R18Dev] Searching for: ${code}`);
  const dvdId = code.replace(/[\s"]/g, '');
  const data = parseJsonPage(await session.fetchPage(`${BASE}/dvd_id=${encodeURIComponent(dvdId)}/json`, { text: true }));

  if (!data || !data.content_id) {
    console.error(`[R18Dev] Video not found: ${code}`);
    return null;
  }

  console.error(`[R18Dev] Found content ID: ${data.content_id}`);
  return data.content_id;
}

/**
 * Fetch the full JSON data for a content ID
 * @param {string} contentId - Content ID (e.g., "jur618")
 * @returns {Promise<object>} JSON data
 */
async function fetchJson(contentId) {
  const data = parseJsonPage(await session.fetchPage(`${BASE}/combined=${encodeURIComponent(contentId)}/json`, { text: true }));
  if (!data) throw new Error(`No data for content ID ${contentId}`);
  console.error('[R18Dev] JSON fetched successfully');
  return data;
}

module.exports = {
  initSession: session.initSession,
  releaseBrowser: session.releaseBrowser,
  searchCode,
  fetchJson
};
