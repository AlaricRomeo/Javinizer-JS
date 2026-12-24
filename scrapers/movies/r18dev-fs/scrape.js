/**
 * Main scraping logic for r18dev-fs: same as r18dev, pages through FlareSolverr
 */

const { fetchText, createSession, destroySession } = require('./flaresolverr');
const { scrapeWith, parseJsonPage } = require('../r18dev/scrape');

const BASE = 'https://r18.dev/videos/vod/movies/detail/-';

/**
 * Look a DVD code up, like the site's own search box does
 * @param {string} code - DVD code (e.g., "SDDM-943")
 * @returns {Promise<string|null>} Content ID, null if not on r18.dev
 */
async function searchCode(code) {
  console.error(`[R18Dev] Searching for: ${code}`);
  const dvdId = code.replace(/[\s"]/g, '');
  const data = parseJsonPage(await fetchText(`${BASE}/dvd_id=${encodeURIComponent(dvdId)}/json`));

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
  const data = parseJsonPage(await fetchText(`${BASE}/combined=${encodeURIComponent(contentId)}/json`));
  if (!data) throw new Error(`No data for content ID ${contentId}`);
  console.error('[R18Dev] JSON fetched successfully');
  return data;
}

/**
 * @param {string[]} codes - Array of movie codes (max 100)
 * @returns {Promise<object[]>} Array of standard format movie objects
 */
function scrape(codes) {
  return scrapeWith({ searchCode, fetchJson, start: createSession, finish: destroySession }, codes);
}

module.exports = { scrape };
