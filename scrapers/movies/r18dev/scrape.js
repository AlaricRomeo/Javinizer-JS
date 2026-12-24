/**
 * Main scraping logic for r18dev
 * Converts r18.dev JSON format to standard movie format
 */

const { createEmptyMovie, removeEmptyFields } = require('../schema');
const { splitParenAliases } = require('../../actors/schema');

/**
 * Body text of an r18.dev JSON page as an object, null for its 404 page
 * @param {string} text - Page body text
 * @returns {object|null}
 */
function parseJsonPage(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    if (/not found/i.test(text)) return null;
    throw new Error('Unexpected r18.dev response (not JSON)');
  }
}

/**
 * Convert low-res cover URL (ps.jpg) to hi-res (pl.jpg) if available
 * @param {string} url - Cover URL
 * @returns {string} Hi-res cover URL
 */
function convertToHiResCover(url) {
  if (!url) return url;

  // Check if URL ends with ps.jpg (small poster)
  if (url.endsWith('ps.jpg')) {
    // Replace with pl.jpg (large poster)
    return url.replace(/ps\.jpg$/, 'pl.jpg');
  }

  return url;
}

/**
 * Convert r18.dev JSON format to standard movie format
 * @param {object} data - R18.dev raw JSON data
 * @param {string} code - Movie code
 * @returns {object} Standard format movie object
 */
function convertToStandardFormat(data, code) {
  const movie = createEmptyMovie(code);

  if (!data) return movie;

  // Basic fields - using r18.dev field names
  movie.contentId = data.content_id || data.contentId || '';

  // Prefer uncensored title if available
  movie.title = data.title_en_uncensored || data.title_en || data.title || '';
  movie.originalTitle = data.title_ja || data.originalTitle || data.japaneseTitle || '';
  movie.releaseDate = data.release_date || data.releaseDate || data.dvdReleaseDate || '';
  movie.runtime = data.runtime_mins || data.runtime || data.duration || 0;

  // Studio/Production - using r18.dev field names
  movie.studio = data.maker_name_en || data.studio || data.maker || '';
  movie.label = data.label_name_en || data.label || '';
  movie.series = data.series_name_en || data.series || '';

  // Director - r18.dev has array of directors, take first one
  if (Array.isArray(data.directors) && data.directors.length > 0) {
    const firstDirector = data.directors[0];
    movie.director = firstDirector.name_romaji || firstDirector.name_en || firstDirector.name || '';
  } else if (data.director) {
    movie.director = data.director;
  }

  // Description - using r18.dev field names
  movie.plot = data.comment_en || data.description || data.plot || '';
  movie.tagline = data.tagline || '';
  movie.contentRating = data.contentRating || 'XXX';

  // Categories - convert genre objects to strings
  if (Array.isArray(data.genres)) {
    movie.genres = data.genres.map(g => {
      // If genre is an object with name_en, use that
      if (typeof g === 'object' && g.name_en) {
        return g.name_en;
      }
      // If genre is already a string, use it
      return typeof g === 'string' ? g : '';
    }).filter(g => g !== '');
  } else if (Array.isArray(data.categories)) {
    movie.genres = data.categories.map(c => {
      if (typeof c === 'object' && c.name_en) {
        return c.name_en;
      }
      return typeof c === 'string' ? c : '';
    }).filter(c => c !== '');
  }

  movie.tags = Array.isArray(data.tags) ? data.tags : [];

  // Rating
  if (data.rating) {
    movie.rating = {
      value: data.rating.value || data.rating || 0,
      votes: data.rating.votes || data.rating.count || 0
    };
  }

  // Actors - r18.dev has separate 'actors' and 'actresses' arrays, merge them
  const allActors = [];

  // Add actresses (female performers)
  if (Array.isArray(data.actresses)) {
    data.actresses.forEach(actor => {
      if (typeof actor === 'string') {
        allActors.push({
          name: actor,
          altName: '',
          role: 'Actress',
          thumb: ''
        });
      } else {
        // Get thumb URL, but ignore if it's just a filename (not a valid URL)
        const thumbValue = actor.image_url || actor.thumb || actor.image || '';
        const isValidUrl = thumbValue.startsWith('http://') || thumbValue.startsWith('https://');

        allActors.push({
          name: actor.name_romaji || actor.name_en || actor.name || '',
          altName: actor.name_kanji || actor.name_ja || actor.altName || actor.japaneseName || '',
          role: 'Actress',
          thumb: isValidUrl ? thumbValue : ''  // Only use if it's a valid URL
        });
      }
    });
  }

  // Add actors (male performers)
  if (Array.isArray(data.actors)) {
    data.actors.forEach(actor => {
      if (typeof actor === 'string') {
        allActors.push({
          name: actor,
          altName: '',
          role: 'Actor',
          thumb: ''
        });
      } else {
        // Get thumb URL, but ignore if it's just a filename (not a valid URL)
        const thumbValue = actor.image_url || actor.thumb || actor.image || '';
        const isValidUrl = thumbValue.startsWith('http://') || thumbValue.startsWith('https://');

        allActors.push({
          name: actor.name_romaji || actor.name_en || actor.name || '',
          altName: actor.name_kanji || actor.name_ja || actor.altName || actor.japaneseName || '',
          role: 'Actor',
          thumb: isValidUrl ? thumbValue : ''  // Only use if it's a valid URL
        });
      }
    });
  }

  // Fallback to 'cast' if both are empty
  if (allActors.length === 0 && Array.isArray(data.cast)) {
    data.cast.forEach(actor => {
      if (typeof actor === 'string') {
        allActors.push({
          name: actor,
          altName: '',
          role: 'Actor',
          thumb: ''
        });
      } else {
        // Get thumb URL, but ignore if it's just a filename (not a valid URL)
        const thumbValue = actor.image_url || actor.thumb || actor.image || '';
        const isValidUrl = thumbValue.startsWith('http://') || thumbValue.startsWith('https://');

        allActors.push({
          name: actor.name_romaji || actor.name_en || actor.name || '',
          altName: actor.name_kanji || actor.name_ja || actor.altName || actor.japaneseName || '',
          role: actor.role || 'Actor',
          thumb: isValidUrl ? thumbValue : ''  // Only use if it's a valid URL
        });
      }
    });
  }

  // DMM names carry former stage names in brackets: "Alice (Suzuki Arisu)".
  // Keep the base as the name and move the romaji aliases to altName, or the
  // name never matches the local actor index. The bracket part of the kanji
  // name is dropped: there it's often a role ("みなこ（美容師）"), not an alias.
  allActors.forEach(actor => {
    const romaji = splitParenAliases(actor.name);
    const kanji = splitParenAliases(actor.altName);
    actor.name = romaji.name;
    actor.altName = [...romaji.aliases, kanji.name].filter(Boolean).join(', ');
  });

  if (allActors.length > 0) {
    movie.actor = allActors;
  }

  // Images - r18.dev uses specific field names
  // Convert ps.jpg (small) to pl.jpg (large) for hi-res covers
  const rawCoverUrl = data.jacket_full_url || data.coverUrl || data.poster || data.thumbnail || '';
  movie.coverUrl = convertToHiResCover(rawCoverUrl);
  movie.screenshotUrl = data.screenshotUrl || '';
  movie.trailerUrl = data.sample_url || data.trailerUrl || data.sampleUrl || '';

  movie.images = {
    poster: movie.coverUrl,
    fanart: Array.isArray(data.gallery) ? data.gallery :
            Array.isArray(data.screenshots) ? data.screenshots :
            Array.isArray(data.images) ? data.images : []
  };

  // Return only non-empty fields (so ScraperManager can distinguish "not available" from "empty")
  return removeEmptyFields(movie);
}

/**
 * Scrape metadata for a single code
 * @param {object} backend - { searchCode, fetchJson } (browser or FlareSolverr)
 * @param {string} code - Movie code
 * @returns {Promise<object>} Standard format movie object
 */
async function scrapeSingle(backend, code) {
  console.error(`[R18Dev Scrape] Starting scrape for: ${code}`);

  // Look the code up to get the content ID: null means not on r18.dev
  const contentId = await backend.searchCode(code);
  if (!contentId) return { code };

  const movie = convertToStandardFormat(await backend.fetchJson(contentId), code);

  console.error('[R18Dev Scrape] Scrape completed successfully');
  return movie;
  // Errors propagate to the caller: a failure throws, "not found" returns { code }
}

/**
 * Scrape metadata for multiple codes
 * @param {object} backend - { searchCode, fetchJson, start, finish }
 * @param {string[]} codes - Array of movie codes (max 100)
 * @returns {Promise<object[]>} Array of standard format movie objects
 */
async function scrapeWith(backend, codes) {
  if (!Array.isArray(codes)) codes = [codes];

  if (codes.length > 100) {
    console.error(`[R18Dev Scrape] Warning: Limiting to first 100 codes (provided: ${codes.length})`);
    codes = codes.slice(0, 100);
  }

  console.error(`[R18Dev Scrape] Starting batch scrape for ${codes.length} code(s)`);

  const results = [];

  try {
    await backend.start();

    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      console.error(`[R18Dev Scrape] Processing ${i + 1}/${codes.length}: ${code}`);

      try {
        results.push(await scrapeSingle(backend, code));
      } catch (error) {
        // Batch-level stops: mark the remaining codes as failed
        if (error.code === 'SESSION_LIMIT' || error.code === 'RATE_LIMITED') {
          console.error(`[R18Dev Scrape] ${error.message}, stopping the batch. Try again later.`);
          for (let j = i; j < codes.length; j++) {
            results.push({ code: codes[j], error: error.message });
          }
          break;
        }
        // Scraper error, not "not found"
        console.error(`[R18Dev Scrape] Error scraping ${code}: ${error.message}`);
        results.push({ code, error: error.message });
      }
      // No pause here: the backend spaces out every single page load
    }

    console.error(`[R18Dev Scrape] Batch scrape completed: ${results.length} results`);
    return results;

  } finally {
    await backend.finish();
  }
}

/**
 * Scrape with the shared real browser (user solves Cloudflare if needed)
 * @param {string[]} codes - Array of movie codes (max 100)
 */
function scrape(codes) {
  const browser = require('./browser');
  return scrapeWith({
    searchCode: browser.searchCode,
    fetchJson: browser.fetchJson,
    start: browser.initSession,
    // Leave the browser open (already past Cloudflare) for the next scrape
    finish: browser.releaseBrowser
  }, codes);
}

module.exports = {
  scrape,
  scrapeWith,
  parseJsonPage,
  convertToStandardFormat
};
