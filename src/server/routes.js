const { loadConfig, saveConfig, getScrapePath, getLibraryPaths, isInsideLibrary, resolveLibraryFolder, getSearchIndexCachePath } = require("../core/config");
const { buildItem } = require("../core/buildItem");
const express = require("express");
const router = express.Router();
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const crypto = require("crypto");
const https = require("https");
const http = require("http");

// Core
const LibraryReader = require("../core/libraryReader");
const ScrapeReader = require("../core/scrapeReader");
const ScrapeSaver = require("../core/scrapeSaver");
const { saveNfoPatch } = require("../core/saveNfo");
const { compileSearchQuery } = require("../core/searchQuery");
const { cleanupTempDirectory } = require("../core/utils");
const updateManager = require("../core/updateManager");
const scrapeSession = require("./scrapeSession");

// getScrapePath() is now imported from config.js and always returns data/scrape

// Load config and initialize library reader
const config = loadConfig();
const libraryReader = new LibraryReader(getLibraryPaths(config), config.actorsPath);

// ScrapeReader instance
const scrapeReader = new ScrapeReader();

// Initial load happens lazily on first request (non-blocking startup)

/**
 * Resolve which actorDb id a movie-actor edit should be saved under.
 *
 * A movie's own NFO never stores the actor's central-index id (only
 * name/altname/role/thumb), but the edit-page model attaches the real id at
 * load time (see localMediaMapper.js) and the client round-trips it
 * unchanged through the edit form. Trusting that known id here — instead of
 * re-deriving one from whatever name/altName text is in the payload — is
 * what actually matters for a primary-name rename: if the id had to be
 * re-discovered from text, renaming an actor without also remembering to
 * carry the old name into the alt-names field would fail to match the
 * existing record and silently spawn a second, photo-less duplicate.
 * Falls back to name-based resolution only when there's no id to trust yet
 * (a brand new actor added this session, or older cached data).
 */
function resolveActorSaveId(actor, actorDb, normalizeActorName) {
  if (actor.id && actorDb.getActor(actor.id)) return actor.id;
  return actorDb.resolveId(actor.name, actor.altName) || normalizeActorName(actor.name);
}

/**
 * A save whose actor data comes from a movie's own cast list (not a
 * deliberate actor-identity edit from actors.html) must never demote the
 * actor's established primary name just because this movie's own NFO
 * happens to display them under an alt spelling — that's incidental
 * display data, not a rename request. Mutates `actor` in place: folds the
 * incoming name into altName instead and restores the real primary. Skip
 * entirely when forceOverwrite is set — that's an explicit "use what was
 * found" from the user. Call this AFTER actor.id has been resolved.
 */
function protectExistingPrimaryName(actor, actorDb) {
  if (actor.forceOverwrite) return;
  const existingActor = actorDb.getActor(actor.id);
  if (!existingActor || !existingActor.name) return;
  if (existingActor.name.trim().toLowerCase() === (actor.name || '').trim().toLowerCase()) return;
  const incomingName = actor.name;
  actor.name = existingActor.name;
  actor.altName = [incomingName, actor.altName].filter(Boolean).join(', ');
}

// ─────────────────────────────
// standard response helper
// ─────────────────────────────
function ok(item) {
  return { ok: true, item };
}

function fail(error) {
  return { ok: false, error };
}

// ─────────────────────────────
// GET /item/current
// ─────────────────────────────
router.get("/current", async (req, res) => {
  try {
    // Ensure library is loaded
    if (libraryReader.items.length === 0) {
      libraryReader.loadLibrary();
    }

    let item = libraryReader.getCurrent();

    // No current item yet: either nothing to restore (fresh library, land on
    // item 0), or a position from before a server restart is still pending —
    // it's only found once the folder holding it has actually been scanned,
    // which a single batch may not cover on a cold cache. loadAll() finishes
    // the scan (using the disk cache when warm, so normally near-instant) and
    // leaves loadLibrary()'s own restore logic to pick the right index —
    // forcing index 0 here instead would silently overwrite the saved
    // position with item 0 before the real target was ever looked for.
    if (!item && libraryReader.items.length > 0 && !libraryReader.fullyLoaded) {
      libraryReader.loadAll();
      item = libraryReader.getCurrent();
    }
    if (!item && libraryReader.items.length > 0) {
      libraryReader.currentIndex = 0;
      item = libraryReader.getCurrent();
    }

    if (!item) {
      return res.json(ok(null));
    }

    const model = await buildItem(item);
    res.json(ok(model));
  } catch (err) {
    console.error('[/item/current] Error:', err);
    res.json(fail(err.message));
  }
});


// ─────────────────────────────
// GET /item/next
// ─────────────────────────────
router.get("/next", async (req, res) => {
  try {
    const item = libraryReader.getNext();
    if (!item) {
      return res.json(ok(null));
    }

    const model = await buildItem(item);
    res.json(ok(model));
  } catch (err) {
    res.json(fail(err.message));
  }
});

// ─────────────────────────────
// GET /item/prev
// ─────────────────────────────
router.get("/prev", async (req, res) => {
  try {
    const item = libraryReader.getPrevious();
    if (!item) {
      return res.json(ok(null));
    }

    const model = await buildItem(item);
    res.json(ok(model));
  } catch (err) {
    res.json(fail(err.message));
  }
});

// ─────────────────────────────
// GET /item/by-id/:id
// Load item by ID and set as current
// ─────────────────────────────
router.get("/by-id/:id", async (req, res) => {
  try {
    const { id } = req.params;

    // Ensure library is loaded
    if (libraryReader.items.length === 0) {
      libraryReader.loadLibrary();
    }

    // Wait a bit for library to load if needed
    if (libraryReader.items.length === 0) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    // Find item by ID (= folder path) - try exact match first, then partial
    // match on the folder name only (never on the root part of the path)
    const findId = () => {
      let idx = libraryReader.items.findIndex(item => item.id === id);
      if (idx === -1) idx = libraryReader.items.findIndex(item => path.basename(item.id).includes(id));
      if (idx === -1) idx = libraryReader.items.findIndex(item => path.basename(item.id).toLowerCase().includes(id.toLowerCase()));
      return idx;
    };

    let itemIndex = findId();

    // A cold cache only scans one batch per loadLibrary() call (see its own
    // comments) — a requested id can genuinely just not be in the library yet
    // at this point instead of not existing at all, most commonly right after
    // a server restart when this route is resuming a saved session item.
    // Finish the scan before concluding it's missing (loadAll() is
    // near-instant once the disk cache is warm, which it is after the first
    // full scan of a run).
    if (itemIndex === -1 && !libraryReader.fullyLoaded) {
      libraryReader.loadAll();
      itemIndex = findId();
    }

    if (itemIndex === -1) {
      // Genuinely not found (or the id is stale, e.g. a deleted item saved
      // in a previous session) — fall back to whatever's current instead.
      let item = libraryReader.getCurrent();
      if (!item && libraryReader.items.length > 0) {
        libraryReader.currentIndex = 0;
        item = libraryReader.getCurrent();
      }

      if (!item) {
        return res.json(ok(null));
      }

      const model = await buildItem(item);
      return res.json(ok(model));
    }

    // Set current index to found item
    libraryReader.currentIndex = itemIndex;
    const item = libraryReader.getCurrent();

    if (!item) {
      return res.json(ok(null));
    }

    const model = await buildItem(item);
    res.json(ok(model));
  } catch (err) {
    console.error('[/item/by-id] Error:', err);
    res.json(fail(err.message));
  }
});

// ─────────────────────────────
// POST /reload
// Reload the library (initial batch load)
// ─────────────────────────────
router.post("/reload", (req, res) => {
  try {
    const result = libraryReader.loadLibrary();
    const status = libraryReader.getStatus();
    res.json({ ok: true, count: libraryReader.count(), status });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// POST /refresh
// Re-read the library folders (picks up folders added/removed outside the
// app) and the scrape list; the current item is restored from its saved position
// ─────────────────────────────
router.post("/refresh", (req, res) => {
  try {
    const { filterIds, filterInfo } = libraryReader; // keep an active search filter
    libraryReader.reset();
    libraryReader.filterIds = filterIds;
    libraryReader.filterInfo = filterInfo;
    libraryReader.loadLibrary();
    scrapeReader.loadScrapeItems();
    console.log('[Library] Library refreshed');
    res.json({ ok: true, count: libraryReader.count(), status: libraryReader.getStatus() });
  } catch (err) {
    res.json(fail(err.message));
  }
});

// ─────────────────────────────
// GET /count
// Returns the number of NFOs in the library
// ─────────────────────────────
router.get("/count", (req, res) => {
  try {
    // Load library on first request if not loaded yet
    if (libraryReader.items.length === 0 && !libraryReader.fullyLoaded) {
      libraryReader.loadLibrary();
    }

    const count = libraryReader.count();
    const status = libraryReader.getStatus();
    res.json({ ok: true, count, status });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// POST /load-more
// Load more items from library (for lazy loading)
// ─────────────────────────────
router.post("/load-more", (req, res) => {
  try {
    const { batchSize } = req.body;
    const result = libraryReader.loadLibrary(batchSize || 100);
    const status = libraryReader.getStatus();
    res.json({ ok: true, count: libraryReader.count(), status });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// GET /config
// ─────────────────────────────
router.get("/config", (req, res) => {
  try {
    const config = loadConfig();
    // Ensure mode and scrapers always exist
    if (!config.mode) config.mode = "scrape";
    if (!config.scrapers) config.scrapers = [];

    // Get available scrapers dynamically
    const scrapersBaseDir = path.join(__dirname, '../../scrapers');

    // Get movie scrapers
    const moviesDir = path.join(scrapersBaseDir, 'movies');
    const availableMovieScrapers = fs.existsSync(moviesDir)
      ? fs.readdirSync(moviesDir).filter(name => {
        const scraperPath = path.join(moviesDir, name);
        return fs.statSync(scraperPath).isDirectory() && !name.startsWith('_');
      })
      : [];

    // Get actor scrapers
    const actorsDir = path.join(scrapersBaseDir, 'actors');
    const availableActorScrapers = fs.existsSync(actorsDir)
      ? fs.readdirSync(actorsDir).filter(name => {
        const scraperPath = path.join(actorsDir, name);
        return fs.statSync(scraperPath).isDirectory() && !name.startsWith('_');
      })
      : [];

    // Never send the Kodi password hash to the browser, only whether one is set
    if (config.kodi) {
      const { passwordHash, ...kodiRest } = config.kodi;
      config.kodi = { ...kodiRest, hasPassword: !!passwordHash };
    }

    res.json({
      ok: true,
      config,
      availableScrapers: {
        movies: availableMovieScrapers,
        actors: availableActorScrapers
      }
    });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// GET /lang/:code
// Returns the translation file
// ─────────────────────────────
router.get("/lang/:code", (req, res) => {
  try {
    const langCode = req.params.code;
    const langPath = path.join(process.cwd(), "src", "lang", `${langCode}.json`);

    if (!fs.existsSync(langPath)) {
      return res.json({ ok: false, error: "Language not found" });
    }

    const translations = JSON.parse(fs.readFileSync(langPath, "utf8"));
    res.json({ ok: true, translations });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// GET /browse?path=...
// List directory for the file browser
// ─────────────────────────────
router.get("/browse", (req, res) => {
  try {
    // Cross-platform home directory fallback
    const os = require('os');
    const homeDir = os.homedir();
    let dirPath = req.query.path || homeDir;

    // Special case: On Windows, if dirPath is "DRIVES", list all available drives
    if (process.platform === 'win32' && dirPath === 'DRIVES') {
      // Get available drives on Windows
      const drives = [];
      for (let i = 65; i <= 90; i++) { // A-Z
        const driveLetter = String.fromCharCode(i);
        const drivePath = `${driveLetter}:\\`;
        try {
          if (fs.existsSync(drivePath)) {
            drives.push({
              name: `${driveLetter}:`,
              path: drivePath
            });
          }
        } catch (err) {
          // Skip drives that are not accessible
        }
      }

      return res.json({
        ok: true,
        current: 'DRIVES',
        parent: null,
        directories: drives
      });
    }

    // Security: verify that the directory exists and is readable
    if (!fs.existsSync(dirPath)) {
      return res.json({ ok: false, error: "Directory not found" });
    }

    const stats = fs.statSync(dirPath);
    if (!stats.isDirectory()) {
      return res.json({ ok: false, error: "Path is not a directory" });
    }

    // Read directory content
    const items = fs.readdirSync(dirPath, { withFileTypes: true });

    // Filter only directories, ignore hidden files
    const directories = items
      .filter(item => item.isDirectory() && !item.name.startsWith("."))
      .map(item => ({
        name: item.name,
        path: path.join(dirPath, item.name)
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    // Add parent directory if we are not at root (cross-platform root detection)
    const parsedPath = path.parse(dirPath);
    const isRoot = parsedPath.root === dirPath;

    // On Windows, when at root, parent should be "DRIVES" to allow drive switching
    let parent;
    if (process.platform === 'win32' && isRoot) {
      parent = 'DRIVES';
    } else if (!isRoot) {
      parent = path.dirname(dirPath);
    } else {
      parent = null;
    }

    // Optionally include files (for executable browser selection)
    let files = [];
    if (req.query.files === '1') {
      files = items
        .filter(item => item.isFile() && !item.name.startsWith("."))
        .map(item => ({ name: item.name, path: path.join(dirPath, item.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));
    }

    res.json({
      ok: true,
      current: dirPath,
      parent: parent,
      directories: directories,
      files: files
    });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// GET /search (edit mode only: search by ID and NFO title)
// ─────────────────────────────
let _searchIndex = null;
let _searchIndexBuild = null; // in-flight build promise
let _searchIndexProgress = { done: 0, total: 0 };
// id -> { mtimeMs, title, genres, actorNames } as read from each NFO —
// persisted to disk so a restart doesn't need to re-read every NFO.
let _nfoDataById = null;

const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve));

function loadNfoDataCache() {
  try {
    const cache = JSON.parse(fs.readFileSync(getSearchIndexCachePath(), 'utf8'));
    if (cache && Array.isArray(cache.entries)) return new Map(cache.entries);
  } catch (_) {}
  return new Map();
}

let _saveNfoDataTimer = null;
function saveNfoDataCache() {
  clearTimeout(_saveNfoDataTimer);
  _saveNfoDataTimer = setTimeout(() => {
    if (!_nfoDataById) return;
    const cachePath = getSearchIndexCachePath();
    fs.promises.mkdir(path.dirname(cachePath), { recursive: true })
      .then(() => fs.promises.writeFile(cachePath, JSON.stringify({ entries: [..._nfoDataById], savedAt: Date.now() }), 'utf8'))
      .catch(err => console.error('[search-index] Failed to save cache:', err.message));
  }, 2000);
}

function isSearchIndexStale() {
  return !_searchIndex || !libraryReader.fullyLoaded || _searchIndex.length !== libraryReader.items.length;
}

/**
 * Builds the search index in the background without blocking the server:
 * a cold library scan or reading thousands of NFOs on a cold disk can take
 * minutes, and doing that synchronously froze every request (the UI looked
 * hung right after typing the first search). NFO data cached on disk from a
 * previous run is trusted as-is so a restart is near-instant; it's then
 * re-checked against each NFO's mtime in the background (revalidateNfoData).
 */
function ensureSearchIndex() {
  if (!isSearchIndexStale()) return Promise.resolve(_searchIndex);
  if (_searchIndexBuild) return _searchIndexBuild;

  _searchIndexBuild = (async () => {
    // A partial scan would make the index silently miss whatever hasn't
    // been scanned yet on a cold cache — finish it first, one batch per tick.
    while (!libraryReader.fullyLoaded) {
      libraryReader.loadLibrary();
      await yieldToEventLoop();
    }

    const firstBuild = _nfoDataById === null;
    if (firstBuild) _nfoDataById = loadNfoDataCache();

    const items = libraryReader.items.slice();
    const aliasCache = new Map();
    _searchIndexProgress = { done: 0, total: items.length };

    let readAny = false;
    const CONCURRENCY = 16;
    for (let i = 0; i < items.length; i += CONCURRENCY) {
      await Promise.all(items.slice(i, i + CONCURRENCY).map(async item => {
        if (!_nfoDataById.has(item.id)) {
          _nfoDataById.set(item.id, await readNfoData(item));
          readAny = true;
        }
      }));
      _searchIndexProgress.done = Math.min(i + CONCURRENCY, items.length);
    }

    // Drop entries for items no longer in the library
    const liveIds = new Set(items.map(item => item.id));
    for (const id of _nfoDataById.keys()) {
      if (!liveIds.has(id)) { _nfoDataById.delete(id); readAny = true; }
    }
    if (readAny) saveNfoDataCache();

    _searchIndex = items.map(item => toSearchEntry(item, _nfoDataById.get(item.id), aliasCache));
    if (firstBuild) revalidateNfoData(items).catch(err => console.error('[search-index] Revalidation failed:', err));
    return _searchIndex;
  })().finally(() => { _searchIndexBuild = null; });

  return _searchIndexBuild;
}

/**
 * Re-reads NFOs changed outside the app since the disk cache was written
 * (mtime differs) — runs after the index is already usable, so a cold disk
 * only delays picking up those external edits, not search itself.
 */
async function revalidateNfoData(items) {
  const CONCURRENCY = 8;
  let changed = false;
  for (let i = 0; i < items.length; i += CONCURRENCY) {
    await Promise.all(items.slice(i, i + CONCURRENCY).map(async item => {
      const cached = _nfoDataById.get(item.id);
      let mtimeMs;
      try {
        mtimeMs = (await fs.promises.stat(item.nfo)).mtimeMs;
      } catch (_) { return; }
      if (cached && cached.mtimeMs === mtimeMs && cached.v === NFO_DATA_VERSION) return;
      _nfoDataById.set(item.id, await readNfoData(item));
      refreshSearchEntryFromData(item);
      changed = true;
    }));
  }
  if (changed) saveNfoDataCache();
}

async function readNfoData(item) {
  try {
    const [stat, content] = await Promise.all([
      fs.promises.stat(item.nfo),
      fs.promises.readFile(item.nfo, 'utf8')
    ]);
    return { mtimeMs: stat.mtimeMs, ...parseNfoData(content) };
  } catch (_) {
    return { mtimeMs: 0, title: '', genres: [], actorNames: [] };
  }
}

function readNfoDataSync(item) {
  try {
    const content = fs.readFileSync(item.nfo, 'utf8');
    return { mtimeMs: fs.statSync(item.nfo).mtimeMs, ...parseNfoData(content) };
  } catch (_) {
    return { mtimeMs: 0, title: '', genres: [], actorNames: [] };
  }
}

// Bump when parseNfoData() gains fields: cached entries from an older
// version are re-read in the background (see revalidateNfoData).
const NFO_DATA_VERSION = 2;

function nfoTag(content, tag) {
  const m = content.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return m ? m[1].trim() : '';
}

function parseNfoData(content) {
  const title = nfoTag(content, 'title');

  const genres = [...content.matchAll(/<genre>([\s\S]*?)<\/genre>/gi)]
    .map(m => m[1].trim())
    .filter(Boolean);

  const actorNames = (content.match(/<actor>[\s\S]*?<\/actor>/gi) || [])
    .map(block => {
      const m = block.match(/<name>([\s\S]*?)<\/name>/i);
      return m ? m[1].trim() : null;
    })
    .filter(Boolean);

  // Fields below are only used by the Kodi API (src/server/kodiRoutes.js);
  // the movie's own <thumb> sits before the actors, so strip those first.
  const head = content.replace(/<actor>[\s\S]*?<\/actor>/gi, '');
  return {
    v: NFO_DATA_VERSION,
    title,
    genres,
    actorNames,
    code: nfoTag(head, 'id'),
    originalTitle: nfoTag(head, 'originaltitle'),
    plot: nfoTag(head, 'plot'),
    premiered: nfoTag(head, 'premiered'),
    year: nfoTag(head, 'year'),
    dateAdded: nfoTag(head, 'dateadded'),
    runtime: nfoTag(head, 'runtime'),
    studio: nfoTag(head, 'studio'),
    director: nfoTag(head, 'director')
  };
}

/**
 * Search index entry for one library item from its NFO data.
 */
function toSearchEntry(item, data, aliasCache) {
  const actorDb = require('../../scrapers/actors/actorDb');
  // Resolve through the actor index so every known alias is searchable
  // here, not just whichever name variant happens to be literally
  // written into this specific movie's own NFO (see actorDb.resolveAliases).
  // Done at build time rather than cached on disk, since aliases change as
  // the actor index does. aliasCache memoizes per rebuild — the same actor
  // recurs across many movies, so this keeps a full-library rebuild from
  // doing one SQLite round trip per (movie, actor) pair instead of per
  // unique actor.
  const aliasSet = new Set();
  (data ? data.actorNames : []).forEach(n => {
    const key = n.toLowerCase();
    let aliases = aliasCache.get(key);
    if (!aliases) {
      try { aliases = actorDb.resolveAliases(n); } catch (_) { aliases = [n]; }
      aliasCache.set(key, aliases);
    }
    aliases.forEach(a => aliasSet.add(a));
  });
  return {
    id: item.id,
    name: path.basename(item.id),
    root: path.basename(path.dirname(item.path)),
    title: data ? data.title : '',
    genres: data ? data.genres : [],
    actors: Array.from(aliasSet)
  };
}

function refreshSearchEntryFromData(item) {
  if (!_searchIndex) return;
  const idx = _searchIndex.findIndex(entry => entry.id === item.id);
  if (idx !== -1) _searchIndex[idx] = toSearchEntry(item, _nfoDataById.get(item.id), new Map());
}

/**
 * Re-read one item's entry after its NFO was saved — the index is otherwise
 * only rebuilt when the number of library items changes, so edited genres,
 * titles or actors would stay stale until a restart.
 */
function refreshSearchEntry(item) {
  if (!_nfoDataById) return;
  _nfoDataById.set(item.id, readNfoDataSync(item));
  refreshSearchEntryFromData(item);
  saveNfoDataCache();
}

/**
 * Matches the search index against a trimmed query — plain substring or
 * boolean (AND / OR / NOT / ! / parentheses, see src/core/searchQuery.js).
 * Shared by /search (dropdown), /library-search (grid) and /filter (navigation).
 */
async function matchSearchIndex(q) {
  return (await ensureSearchIndex()).filter(compileSearchQuery(q));
}

// GET /search-status — lets the UI keep search boxes disabled until the
// index is built; also kicks off the build if nothing has started it yet.
router.get("/search-status", (req, res) => {
  const ready = !isSearchIndexStale();
  if (!ready) ensureSearchIndex().catch(err => console.error('[search-index] Build failed:', err));
  res.json({ ok: true, ready, ..._searchIndexProgress });
});

router.get("/search", async (req, res) => {
  const q = (req.query.q || '').trim();
  if (q.length < 1) return res.json({ ok: true, results: [], total: 0 });

  try {
    const matches = await matchSearchIndex(q);
    res.json({ ok: true, results: matches.slice(0, 50), total: matches.length });
  } catch (err) {
    res.json(fail(err.message));
  }
});

// ─────────────────────────────
// GET /library-search
// Full grid-card data (cover, actors, aliases) for library items matching a
// query — the search counterpart to the paginated /library-list. Grid view
// can't filter client-side once browsing is paginated (it no longer holds
// the whole library), so a search re-queries the server instead; this stays
// fast even on a huge library because the search index's matching is cheap
// (regex over cached NFO text) and buildItem() only runs for the — typically
// small — set of matches, not the whole library.
// ─────────────────────────────
async function buildLibrarySearchResults(matchedItems) {
  const aliasCache = new Map();
  const actorCache = new Map();
  const built = await Promise.all(
    matchedItems.map(async item => {
      try {
        const builtItem = await buildItem(item, actorCache);
        if (!builtItem) return null;
        const localCoverUrl = `/item/library-cover/${encodeURIComponent(builtItem.folderId)}`;
        return {
          id: builtItem.id,
          folderId: builtItem.folderId,
          libraryRoot: builtItem.libraryRoot,
          filename: builtItem.filename,
          title: builtItem.title,
          coverUrl: localCoverUrl,
          remoteCoverUrl: builtItem.coverUrl,
          genre: builtItem.genres,
          actor: builtItem.actor,
          actorSearchNames: resolveActorSearchNames(builtItem.actor, aliasCache)
        };
      } catch (err) {
        console.error(`[library-search] Skipping stale item ${item.id}:`, err.message);
        return null;
      }
    })
  );
  return built.filter(Boolean);
}

router.get("/library-search", async (req, res) => {
  try {
    // Explicit id list (e.g. the actor card's "N movies" link, built from
    // actor_movies) — skips matchSearchIndex entirely, so it's actually
    // lighter than a text query, not just more precise. Kept here (GET,
    // query string) for short lists; POST /library-search below takes the
    // same `ids` as a JSON body instead, for an actor with enough movies
    // that a query string risks hitting a URL length limit.
    const idsParam = (req.query.ids || '').trim();
    let matchedItems;

    if (idsParam) {
      const idSet = new Set(idsParam.split(',').map(s => s.trim()).filter(Boolean));
      matchedItems = libraryReader.items.filter(item => idSet.has(item.id));
    } else {
      const q = (req.query.q || '').trim();
      if (!q) return res.json({ ok: true, items: [] });

      const matches = await matchSearchIndex(q);
      const matchIds = new Set(matches.map(m => m.id));
      matchedItems = libraryReader.items.filter(item => matchIds.has(item.id));
    }

    res.json({ ok: true, items: await buildLibrarySearchResults(matchedItems) });
  } catch (err) {
    res.json(fail(err.message));
  }
});

// ─────────────────────────────
// POST /library-search
// Same as GET /library-search?ids=..., but for an explicit id list sent as
// a JSON body instead of a query string — an actor with a lot of movies
// can produce an `ids` list too long to safely fit a URL.
// ─────────────────────────────
router.post("/library-search", async (req, res) => {
  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
    if (ids.length === 0) return res.json({ ok: true, items: [] });

    const idSet = new Set(ids.map(s => String(s).trim()).filter(Boolean));
    const matchedItems = libraryReader.items.filter(item => idSet.has(item.id));

    res.json({ ok: true, items: await buildLibrarySearchResults(matchedItems) });
  } catch (err) {
    res.json(fail(err.message));
  }
});

// ─────────────────────────────
// POST /filter
// Restrict /item/next and /item/previous to items matching the query — or,
// given an explicit `ids` list instead of `q` (e.g. an actor card's "N
// movies" link), to exactly those ids, no text matching involved.
// ─────────────────────────────
router.post("/filter", async (req, res) => {
  try {
    let matchIds;
    let info;

    if (Array.isArray(req.body.ids) && req.body.ids.length > 0) {
      matchIds = req.body.ids;
      info = { ids: matchIds, label: typeof req.body.label === 'string' ? req.body.label : null };
    } else {
      const q = (req.body.q || '').trim();
      if (!q) return res.json(fail('Query required'));

      const matches = await matchSearchIndex(q);
      if (matches.length === 0) return res.json({ ok: true, count: 0, item: null });
      matchIds = matches.map(m => m.id);
      info = { q };
    }

    libraryReader.setFilter(matchIds, info);
    const current = libraryReader.getCurrent();
    const model = current ? await buildItem(current) : null;
    res.json({ ok: true, count: matchIds.length, item: model });
  } catch (err) {
    res.json(fail(err.message));
  }
});

// ─────────────────────────────
// GET /filter
// The active Next/Previous filter, if any — it lives server-side, so it
// outlives the browser's sessionStorage (e.g. after closing the browser)
// and the page needs this to show its badge again.
// ─────────────────────────────
router.get("/filter", (req, res) => {
  res.json({ ok: true, filter: libraryReader.isFilterActive() ? libraryReader.filterInfo : null });
});

// ─────────────────────────────
// POST /filter/clear
// ─────────────────────────────
router.post("/filter/clear", (req, res) => {
  libraryReader.clearFilter();
  res.json({ ok: true });
});

// ─────────────────────────────
// POST /config
// ─────────────────────────────
router.post("/config", (req, res) => {
  try {
    const newConfig = req.body;

    // Keep existing values if not specified
    const currentConfig = loadConfig();
    if (!Array.isArray(newConfig.libraryPaths) && !newConfig.libraryPath) {
      newConfig.libraryPaths = currentConfig.libraryPaths;
    }
    if (!newConfig.language) {
      newConfig.language = currentConfig.language || "en";
    }
    if (!newConfig.mode) {
      newConfig.mode = currentConfig.mode || "scrape";
    }
    if (!newConfig.scrapers) {
      newConfig.scrapers = currentConfig.scrapers || [];
    }
    if (!newConfig.fieldPriorities && currentConfig.fieldPriorities) {
      newConfig.fieldPriorities = currentConfig.fieldPriorities;
    }

    // Kodi API settings: the password arrives in clear only to be hashed
    // here (empty = keep the current one); a new password revokes every
    // token already issued to Kodi devices.
    const kodiAuth = require('../core/kodiAuth');
    const kodiIn = newConfig.kodi || {};
    const kodi = { ...(currentConfig.kodi || {}) };
    if (Array.isArray(kodiIn.pathMap)) {
      kodi.pathMap = kodiIn.pathMap
        .filter(m => m && typeof m.from === 'string' && typeof m.to === 'string' && m.from.trim() && m.to.trim())
        .map(m => ({ from: m.from.trim(), to: m.to.trim() }));
    }
    if (typeof kodiIn.password === 'string' && kodiIn.password !== '') {
      kodi.passwordHash = kodiAuth.hashPassword(kodiIn.password);
      kodiAuth.revokeAllTokens();
    }
    if (typeof kodiIn.enabled === 'boolean') kodi.enabled = kodiIn.enabled;
    delete kodi.hasPassword;
    if (Object.keys(kodi).length > 0) newConfig.kodi = kodi;
    else delete newConfig.kodi;

    saveConfig(newConfig);

    if (kodi.enabled && !(currentConfig.kodi && currentConfig.kodi.enabled)) {
      try {
        require('../core/kodiAddonZip').buildKodiAddonZip();
      } catch (err) {
        console.error('[kodi] Failed to build the add-on zip:', err.message);
      }
    }

    // 🔁 Reset library cache if libraryPaths or actorsPath changed
    const newRoots = getLibraryPaths(newConfig);
    const libraryPathChanged = JSON.stringify(newRoots) !== JSON.stringify(getLibraryPaths(currentConfig));
    const actorsPathChanged = newConfig.actorsPath !== currentConfig.actorsPath;

    if (libraryPathChanged || actorsPathChanged) {
      libraryReader.updatePaths(newRoots, newConfig.actorsPath);
      libraryReader.loadLibrary();
      console.log('[Config] Library cache reset due to path change');

      // Reload scrape items list (always shows all JSONs from data/scrape)
      // Note: JSONs are centralized, so changing library path doesn't delete them
      if (libraryPathChanged) {
        scrapeReader.loadScrapeItems();
        console.log('[Config] Scrape items list reloaded');

        // Rebuild actor_movies for the new library right away (it's also
        // rebuilt on every boot, see index.js) — detached process, since the
        // scan is blocking file I/O over the whole library.
        require('../core/actorMoviesIndexer').spawnActorMoviesRebuild();
      }
    }

    res.json({ ok: true });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// POST /item/save
// ─────────────────────────────
router.post("/save", async (req, res) => {
  try {
    const { itemId, folderId, changes } = req.body;

    if (!changes || Object.keys(changes).length === 0) {
      return res.json({ ok: false, error: "No changes" });
    }

    // Priority: use folderId (folder path) if provided, fallback to itemId for backwards compatibility
    const searchId = folderId || itemId;

    if (!searchId) {
      return res.json({ ok: false, error: "Item ID missing" });
    }

    // Find the item by folder ID (absolute folder path)
    const item = libraryReader.findById(searchId);
    if (!item) {
      return res.json({ ok: false, error: `Item not found: ${searchId}` });
    }

    // Placeholder cast entries ("Unknown", "N/A", ...) are dropped outright
    // — not just skipped for actor-cache syncing — so they never get
    // searched/scraped either and never end up written into the movie's
    // own NFO.
    if (Array.isArray(changes.actor)) {
      const { isPlaceholderActorName, normalizeActorDisplayName } = require('../../scrapers/actors/schema');
      changes.actor = changes.actor.filter(a => !isPlaceholderActorName(a.name)).map(normalizeActorDisplayName);
    }

    await saveNfoPatch(item.nfo, changes);
    refreshSearchEntry(item);

    // Persist any actor edits (name, alt name, birthdate, measurements, ...) into
    // the persistent index — the movie's own NFO only ever stores name/altname/
    // role/thumb per actor (that's all Kodi's <actor> tag has room for), so
    // without this, anything else typed in the modal is silently dropped.
    if (Array.isArray(changes.actor)) {
      const { saveActorLocal } = require('../core/actorScraperManager');
      const { normalizeActorName } = require('../../scrapers/actors/schema');
      const actorDb = require('../../scrapers/actors/actorDb');

      const resolvedIds = [];
      for (const actor of changes.actor) {
        if (!actor.name) continue;
        try {
          actor.id = resolveActorSaveId(actor, actorDb, normalizeActorName);
          // See protectExistingPrimaryName() — this movie's own NFO
          // displaying an alt spelling must not demote the real primary.
          protectExistingPrimaryName(actor, actorDb);
          // Additive, not replaceNames: a movie's cast entry only carries the
          // aliases this movie/scraper happened to know — replacing would wipe
          // every alt name the actor already had. Removing alt names is done
          // from the actor modal (POST /actors/save), which is authoritative.
          saveActorLocal({ ...actor, meta: { sources: ['manual'] } });
          resolvedIds.push(actor.id);
        } catch (err) {
          console.error(`[Routes] Failed to persist actor ${actor.name}:`, err.message);
        }
      }
      // Replace, not append — an actor removed from this movie's cast (or
      // whose name now resolves to a different existing actor) must
      // actually drop out of actor_movies too, not linger forever.
      actorDb.setActorsForMovie(item.id, resolvedIds);
    }

    const saveCfg = loadConfig();
    if (saveCfg.scrapers?.actors?.copyToMovieFolder) {
      try {
        const { readNfo } = require('../core/readNfo');
        const { mapNfoToModel } = require('../core/nfoMapper');
        const parsed = await readNfo(item.nfo);
        const model = mapNfoToModel(parsed);
        if (model?.actor?.length) {
          const { copied, skipped } = await copyActorsToFolder(item.path, model.actor);
          console.error(`[Routes] Auto copy actors to folder: copied=${copied.length}, skipped=${skipped.length}`);
        }
      } catch (copyErr) {
        console.error('[Routes] Auto copy actors failed:', copyErr.message);
      }
    }

    res.json({ ok: true });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// POST /item/edit-rescrape
// Re-scrape a library item in edit mode - run scraper and return merged data via WebSocket
// ─────────────────────────────
router.post("/edit-rescrape", async (req, res) => {
  const { EventEmitter } = require('events');
  const { executeScraperOrAll, formatTitle, mergeRescrapeActors } = require('../core/scraperManager');

  try {
    const { folderId, scraper } = req.body;

    if (!folderId || !scraper) {
      return res.json({ ok: false, error: 'Missing folderId or scraper' });
    }

    if (libraryReader.items.length === 0) libraryReader.loadLibrary();
    const libraryItem = libraryReader.findById(folderId);
    if (!libraryItem) {
      return res.json({ ok: false, error: `Item not found: ${folderId}` });
    }

    const existingModel = await buildItem(libraryItem);
    if (!existingModel) {
      return res.json({ ok: false, error: `Failed to read NFO for: ${folderId}` });
    }

    const movieCode = existingModel.id;
    const scrapeId = Date.now().toString();
    res.json({ ok: true, scrapeId });

    const emitter = new EventEmitter();

    const broadcast = (event, data) => {
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) {
          client.send(JSON.stringify({ event, data, scrapeId }));
        }
      });
    };

    emitter.on('start', data => broadcast('start', data));
    emitter.on('progress', data => broadcast('progress', data));
    emitter.on('scraperWarning', data => broadcast('scraperWarning', data));
    emitter.on('scraperError', data => {
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) {
          client.send(JSON.stringify({ event: 'scraperError', data, scrapeId }));
          if (data.callback) client.pendingScraperError = data.callback;
        }
      });
    });
    emitter.on('error', data => broadcast('error', data));
    emitter.on('promptDone', data => {
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) client.send(JSON.stringify({ event: 'promptDone', data, scrapeId }));
      });
    });
    emitter.on('prompt', data => {
      const promptId = Date.now().toString();
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) {
          client.send(JSON.stringify({
            event: 'prompt',
            data: { promptId, scraperName: data.scraperName, promptType: data.promptType, message: data.message },
            scrapeId
          }));
          client.pendingPrompts = client.pendingPrompts || {};
          client.pendingPrompts[promptId] = data.callback;
        }
      });
    });

    const editRescrapeCfg = loadConfig();
    const actorsEnabled = editRescrapeCfg.scrapers?.actors?.enabled;
    let totalTasks = 1;
    if (actorsEnabled) totalTasks++;
    let completedTasks = 0;
    let scraperLabel = scraper;

    const checkAllTasksComplete = (mergedData) => {
      completedTasks++;
      if (completedTasks >= totalTasks) {
        broadcast('complete', {
          message: `Re-scraping completed with ${scraperLabel}.`,
          folderId,
          editMode: true,
          mergedData
        });
      }
    };

    executeScraperOrAll(scraper, movieCode, emitter, editRescrapeCfg)
      .then(async ({ data: newData, usedScrapers }) => {
        scraperLabel = usedScrapers.join(', ');
        const mergedData = JSON.parse(JSON.stringify(existingModel));

        Object.keys(newData).forEach(field => {
          const value = newData[field];
          const isEmpty = value === null || value === undefined || value === '' ||
            (Array.isArray(value) && value.length === 0) ||
            (typeof value === 'object' && !Array.isArray(value) && value !== null && Object.keys(value).length === 0);
          if (!isEmpty) {
            mergedData[field] = value;
          }
        });

        // The new cast replaces the old one; only actors known to the actor DB survive
        mergedData.actor = mergeRescrapeActors(newData.actor, existingModel.actor);

        const { applyGenreRules } = require('../core/genreFilter');
        if (mergedData.genres && editRescrapeCfg.genreRules) {
          mergedData.genres = applyGenreRules(mergedData.genres, editRescrapeCfg.genreRules);
        }

        // Compose title field using configured pattern, independent of the scraper used.
        // Only reformat when this scraper actually returned a fresh raw title — otherwise
        // mergedData.title still holds an already-composed title from a previous scrape.
        if (newData.title) {
          mergedData.title = formatTitle(mergedData, editRescrapeCfg);
        }

        // Video scraping done
        checkAllTasksComplete(mergedData);

        // Start actor scraping if enabled
        if (actorsEnabled) {
          if (mergedData.actor && mergedData.actor.length > 0) {
            broadcast('progress', { message: '🎭 Starting automatic actor scraping...' });
            setTimeout(async () => {
              try {
                const { enrichActorArray } = require('../core/actorScraperManager');
                const summary = await enrichActorArray(mergedData.actor, emitter);
                broadcast('progress', {
                  message: `✅ Actor scraping completed: ${summary.total} actors (${summary.scraped} new, ${summary.cached} cached, ${summary.failed} failed)`
                });
              } catch (actorErr) {
                broadcast('progress', { message: `❌ Actor scraping failed: ${actorErr.message}` });
              }
              checkAllTasksComplete(mergedData);
            }, 500);
          } else {
            // No actors to scrape — still need to complete the actor task
            checkAllTasksComplete(mergedData);
          }
        }
      })
      .catch((err) => {
        console.error(`[Routes] Edit-rescrape error:`, err);
        broadcast('error', { message: err.message });
      });

  } catch (err) {
    console.error('[Routes] Edit-rescrape error:', err);
    return res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// POST /item/actors/rescan
// Re-scan only the current movie's actors (applies the same local-cache-vs-
// online rules as any other actor scrape) and return the refreshed actor
// array via WebSocket. Does not touch any other field or write to disk —
// the user still saves explicitly via /item/edit-rescrape/save.
// ─────────────────────────────
router.post("/actors/rescan", async (req, res) => {
  const { EventEmitter } = require('events');

  try {
    const { folderId, actors } = req.body;

    if (!folderId || !Array.isArray(actors)) {
      return res.json({ ok: false, error: 'Missing folderId or actors' });
    }

    const scrapeId = Date.now().toString();
    res.json({ ok: true, scrapeId });

    const emitter = new EventEmitter();
    const broadcast = (event, data) => {
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) {
          client.send(JSON.stringify({ event, data, scrapeId }));
        }
      });
    };
    emitter.on('progress', data => broadcast('progress', data));

    // Placeholder cast entries ("Unknown", "N/A", ...) are dropped outright,
    // not just skipped for enrichment — a rescan is also the moment to
    // clean one out of the movie's own actor list for good.
    const { isPlaceholderActorName, normalizeActorDisplayName } = require('../../scrapers/actors/schema');
    const actorsCopy = JSON.parse(JSON.stringify(actors)).filter(a => !isPlaceholderActorName(a.name)).map(normalizeActorDisplayName);

    try {
      const { enrichActorArray } = require('../core/actorScraperManager');
      const summary = await enrichActorArray(actorsCopy, emitter);
      broadcast('complete', {
        message: `Actor rescan completed: ${summary.total} actors (${summary.scraped} new, ${summary.cached} cached, ${summary.failed} failed).`,
        folderId,
        actorsOnly: true,
        actors: actorsCopy
      });
    } catch (actorErr) {
      console.error('[Routes] Actor rescan error:', actorErr);
      broadcast('error', { message: actorErr.message });
    }
  } catch (err) {
    console.error('[Routes] Actor rescan error:', err);
    return res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// POST /item/edit-rescrape/save
// Save re-scraped data to existing library folder (regenerate NFO + images, video stays in place)
// ─────────────────────────────
router.post("/edit-rescrape/save", async (req, res) => {
  try {
    const { folderId, item } = req.body;

    if (!folderId || !item) {
      return res.json({ ok: false, error: 'Missing folderId or item' });
    }

    if (libraryReader.items.length === 0) libraryReader.loadLibrary();
    const libraryItem = libraryReader.findById(folderId);
    if (!libraryItem) {
      return res.json({ ok: false, error: `Item not found: ${folderId}` });
    }

    // See the analogous filter in POST /save — placeholder cast entries
    // ("Unknown", "N/A", ...) are dropped outright, never searched/scraped
    // or written into the movie's own NFO.
    if (Array.isArray(item.actor)) {
      const { isPlaceholderActorName, normalizeActorDisplayName } = require('../../scrapers/actors/schema');
      item.actor = item.actor.filter(a => !isPlaceholderActorName(a.name)).map(normalizeActorDisplayName);
    }

    const { saveNfoFull } = require('../core/saveNfo');
    await saveNfoFull(libraryItem.nfo, item);
    refreshSearchEntry(libraryItem);

    // Persist any actor edits into the persistent index — see the analogous
    // comment in POST /save for why this can't be skipped.
    if (Array.isArray(item.actor)) {
      const { saveActorLocal } = require('../core/actorScraperManager');
      const { normalizeActorName } = require('../../scrapers/actors/schema');
      const actorDb = require('../../scrapers/actors/actorDb');

      const resolvedIds = [];
      for (const actor of item.actor) {
        if (!actor.name) continue;
        try {
          actor.id = resolveActorSaveId(actor, actorDb, normalizeActorName);
          protectExistingPrimaryName(actor, actorDb);
          // Additive, not replaceNames: a movie's cast entry only carries the
          // aliases this movie/scraper happened to know — replacing would wipe
          // every alt name the actor already had. Removing alt names is done
          // from the actor modal (POST /actors/save), which is authoritative.
          saveActorLocal({ ...actor, meta: { sources: ['manual'] } });
          resolvedIds.push(actor.id);
        } catch (err) {
          console.error(`[Routes] Failed to persist actor ${actor.name}:`, err.message);
        }
      }
      actorDb.setActorsForMovie(folderId, resolvedIds);
    }

    if (item.coverUrl) {
      const saver = new ScrapeSaver(loadConfig());
      const fanartPath = path.join(libraryItem.path, 'fanart.jpg');
      const posterPath = path.join(libraryItem.path, 'poster.jpg');
      try {
        await saver.downloadImage(item.coverUrl, fanartPath);
        await saver.createPoster(fanartPath, posterPath);
      } catch (imgErr) {
        console.warn(`[Routes] Image update failed: ${imgErr.message}`);
      }
    }

    const editSaveCfg = loadConfig();
    if (editSaveCfg.scrapers?.actors?.copyToMovieFolder && item.actor?.length) {
      try {
        const { copied, skipped } = await copyActorsToFolder(libraryItem.path, item.actor);
        console.error(`[Routes] Auto copy actors to folder: copied=${copied.length}, skipped=${skipped.length}`);
      } catch (copyErr) {
        console.error('[Routes] Auto copy actors failed:', copyErr.message);
      }
    }

    libraryReader.loadLibrary();
    res.json({ ok: true });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// SCRAPE MODE ROUTES
// ─────────────────────────────

/**
 * Scrape item as sent to the client, with fileId for session tracking and
 * each actor's index id/favorite flag (the scrape JSON doesn't store them).
 * Actors are copied, not modified in the in-memory scrape item.
 */
function scrapeItemResponse(item) {
  const { applyActorIndexFields } = require('../core/actorScraperManager');
  const actor = Array.isArray(item.data.actor)
    ? item.data.actor.map(a => applyActorIndexFields({ ...a }))
    : item.data.actor;
  return { ...item.data, actor, fileId: item.id };
}

// GET /scrape/current
router.get("/scrape/current", (req, res) => {
  try {
    const item = scrapeReader.getCurrent();
    if (!item) {
      return res.json(ok(null));
    }
    // Return data with fileId for session tracking
    const result = scrapeItemResponse(item);
    res.json(ok(result));
  } catch (err) {
    res.json(fail(err.message));
  }
});

// GET /scrape/next
router.get("/scrape/next", (req, res) => {
  try {
    const item = scrapeReader.getNext();
    if (!item) {
      return res.json(ok(null));
    }
    // Return data with fileId for session tracking
    const result = scrapeItemResponse(item);
    res.json(ok(result));
  } catch (err) {
    res.json(fail(err.message));
  }
});

// GET /scrape/prev
router.get("/scrape/prev", (req, res) => {
  try {
    const item = scrapeReader.getPrevious();
    if (!item) {
      return res.json(ok(null));
    }
    // Return data with fileId for session tracking
    const result = scrapeItemResponse(item);
    res.json(ok(result));
  } catch (err) {
    res.json(fail(err.message));
  }
});

// ─────────────────────────────
// GET /scrape/by-id/:id
// Load scrape item by ID and set as current
// ─────────────────────────────
router.get("/scrape/by-id/:id", (req, res) => {
  try {
    const { id } = req.params;

    // Find item by ID - try exact match first, then partial match
    let itemIndex = scrapeReader.items.findIndex(item => item.id === id);

    // If exact match fails, try to find item where ID is contained in the filename
    if (itemIndex === -1) {
      itemIndex = scrapeReader.items.findIndex(item => item.id.includes(id));
    }

    // If still not found, try case-insensitive search
    if (itemIndex === -1) {
      itemIndex = scrapeReader.items.findIndex(item =>
        item.id.toLowerCase().includes(id.toLowerCase())
      );
    }

    if (itemIndex === -1) {
      // Item not found, return current item instead
      const item = scrapeReader.getCurrent();
      if (!item) {
        return res.json(ok(null));
      }
      const result = scrapeItemResponse(item);
      return res.json(ok(result));
    }

    // Set current index to found item
    scrapeReader.currentIndex = itemIndex;
    const item = scrapeReader.getCurrent();

    if (!item) {
      return res.json(ok(null));
    }

    const result = scrapeItemResponse(item);
    res.json(ok(result));
  } catch (err) {
    console.error('[/scrape/by-id] Error:', err);
    res.json(fail(err.message));
  }
});

// GET /scrape/list
// Returns list of all scrape item IDs for navigation
router.get("/scrape/list", (req, res) => {
  try {
    scrapeReader.loadScrapeItems();
    const currentId = scrapeReader.getCurrent()?.id || null;
    const items = scrapeReader.items.map(item => {
      let scraped = false;
      try {
        const raw = fs.readFileSync(item.jsonPath, 'utf8');
        const data = JSON.parse(raw);
        scraped = !!(data.sources && data.sources.length > 0);
      } catch (_) {}
      return { id: item.id, scraped };
    });
    res.json({ ok: true, items, currentId });
  } catch (err) {
    res.json(fail(err.message));
  }
});

// DELETE /scrape/current
router.delete("/scrape/current", (req, res) => {
  try {
    // Check if a specific ID was provided in the request body
    const { id } = req.body;

    if (id) {
      // Reload items to ensure we have the latest list
      scrapeReader.loadScrapeItems();

      const index = scrapeReader.items.findIndex(item => item.id === id);

      if (index === -1) {
        return res.json(fail('Item not found'));
      }

      // Set the current index to the found item and delete it
      scrapeReader.currentIndex = index;
      const result = scrapeReader.deleteCurrent();
      res.json(result);
    } else {
      // Legacy behavior: delete current item based on currentIndex
      const result = scrapeReader.deleteCurrent();
      res.json(result);
    }
  } catch (err) {
    res.json(fail(err.message));
  }
});

// DELETE /scrape/all
router.delete("/scrape/all", (req, res) => {
  try {
    const outputDir = getScrapePath();

    if (!fs.existsSync(outputDir)) {
      return res.json({ ok: true, deleted: 0 });
    }

    const files = fs.readdirSync(outputDir);
    const jsonFiles = files.filter(f => f.endsWith('.json'));

    let deletedCount = 0;
    jsonFiles.forEach(file => {
      const filePath = path.join(outputDir, file);
      fs.unlinkSync(filePath);
      deletedCount++;
    });

    // Reload scrape reader
    scrapeReader.loadScrapeItems();

    res.json({ ok: true, deleted: deletedCount });
  } catch (err) {
    res.json(fail(err.message));
  }
});

// GET /scrape/count
router.get("/scrape/count", (req, res) => {
  try {
    const count = scrapeReader.getCount();
    res.json({ ok: true, count });
  } catch (err) {
    res.json(fail(err.message));
  }
});

// GET /scrape-list - Get full list of scrape items for grid view
// Every known alias (per actorDb.resolveAliases) for each actor's `name` in
// the given movie actor array, deduped — so grid.js's search can match any
// alias for an actor regardless of which name variant this particular
// movie's own NFO happens to hold.
// `cache` is a Map the caller creates once per request and passes to every
// call — the same handful of actors recur across hundreds of movies in a
// real library, so memoizing resolveAliases() for the request's lifetime
// turns O(total actor appearances) SQLite lookups into O(unique actors),
// which is what keeps /scrape-list and /library-list fast on a large library.
function resolveActorSearchNames(actorArray, cache) {
  const actorDb = require('../../scrapers/actors/actorDb');
  const set = new Set();
  (actorArray || []).forEach(a => {
    const n = a && a.name;
    if (!n) return;
    const key = n.toLowerCase();
    let aliases = cache.get(key);
    if (!aliases) {
      aliases = actorDb.resolveAliases(n);
      cache.set(key, aliases);
    }
    aliases.forEach(alias => set.add(alias));
  });
  return Array.from(set);
}

router.get("/scrape-list", async (req, res) => {
  try {
    // Load scrape items first
    scrapeReader.loadScrapeItems();

    const aliasCache = new Map();
    const scrapedItems = scrapeReader.items.map(item => {
      const jsonData = fs.readFileSync(item.jsonPath, 'utf8');
      const parsed = JSON.parse(jsonData);

      // Determine if the item is matched based on whether scraper returned only the id or meaningful data
      // An item is considered NOT matched only if the scraper returns only the id with no other significant data
      const hasMeaningfulData = Boolean(parsed.data && (
        Boolean(parsed.data.title) ||
        Boolean(parsed.data.originalTitle) ||
        Boolean(parsed.data.releaseDate) ||
        parsed.data.runtime > 0 ||
        Boolean(parsed.data.studio) ||
        Boolean(parsed.data.label) ||
        Boolean(parsed.data.series) ||
        Boolean(parsed.data.director) ||
        Boolean(parsed.data.plot) ||
        Boolean(parsed.data.tagline) ||
        Boolean(parsed.data.contentRating) ||
        (Array.isArray(parsed.data.genres) && parsed.data.genres.length > 0) ||
        (Array.isArray(parsed.data.tags) && parsed.data.tags.length > 0) ||
        (Array.isArray(parsed.data.actor) && parsed.data.actor.length > 0) ||
        Boolean(parsed.data.coverUrl) ||
        Boolean(parsed.data.screenshotUrl) ||
        Boolean(parsed.data.trailerUrl) ||
        Boolean(parsed.data.contentId) ||
        (parsed.data.images && (parsed.data.images.poster || (Array.isArray(parsed.data.images.fanart) && parsed.data.images.fanart.length > 0)))
      ));

      return {
        id: item.id,
        filename: parsed.videoFile || item.id,
        videoFile: parsed.videoFile,
        title: parsed.data?.title || '',
        coverUrl: parsed.data?.coverUrl || '',
        genre: parsed.data?.genres || [],
        actor: parsed.data?.actor || [],
        actorSearchNames: resolveActorSearchNames(parsed.data?.actor, aliasCache),
        matched: hasMeaningfulData
      };
    });

    // TODO: In futuro, salvare i VERI "not matched" - quelli per cui lo scraper restituisce solo l'id
    res.json({ ok: true, items: scrapedItems });
  } catch (err) {
    res.json(fail(err.message));
  }
});

// GET /library-list - Paginated library items for grid view
// ?offset=0&limit=60 — building the full card shape (NFO parse + actor
// resolution + local media check) for the whole library on every call was
// the actual cause of grid view hanging: on a cold cache, scanning every
// folder with fs.readdirSync is fine locally but can take minutes over
// slow/network storage, and Node is single-threaded — the whole server sits
// blocked for that entire scan, not just this one request. Paginating
// bounds the blocking work to roughly one page (ensureLoadedUpTo), so the
// first page — and the server — stay responsive regardless of library size.
router.get("/library-list", async (req, res) => {
  try {
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 60));

    libraryReader.ensureLoadedUpTo(offset + limit);

    const pageItems = libraryReader.items.slice(offset, offset + limit);

    // A stale cache entry (nfo renamed/removed since the last full scan) must not
    // take down the whole list — skip just that item and self-heal it out of
    // libraryReader.items so it doesn't keep failing on every subsequent request.
    const aliasCache = new Map();
    const actorCache = new Map();
    const built = await Promise.all(
      pageItems.map(async item => {
        try {
          const builtItem = await buildItem(item, actorCache);
          if (!builtItem) return null;
          // Use local cover image via endpoint, fallback to remote coverUrl
          const localCoverUrl = `/item/library-cover/${encodeURIComponent(builtItem.folderId)}`;
          return {
            id: builtItem.id,
            folderId: builtItem.folderId,
            libraryRoot: builtItem.libraryRoot,
            filename: builtItem.filename,
            title: builtItem.title,
            coverUrl: localCoverUrl, // Prefer local cover
            remoteCoverUrl: builtItem.coverUrl, // Keep remote as fallback
            genre: builtItem.genres,
            actor: builtItem.actor,
            actorSearchNames: resolveActorSearchNames(builtItem.actor, aliasCache)
          };
        } catch (err) {
          console.error(`[library-list] Skipping stale item ${item.id}:`, err.message);
          const idx = libraryReader.items.indexOf(item);
          if (idx !== -1) libraryReader.items.splice(idx, 1);
          return null;
        }
      })
    );
    const items = built.filter(Boolean);

    res.json({
      ok: true,
      items,
      offset,
      limit,
      loadedCount: libraryReader.items.length,
      folderTotal: libraryReader.allFolders.length,
      fullyLoaded: libraryReader.fullyLoaded,
      hasMore: (offset + limit) < libraryReader.items.length || !libraryReader.fullyLoaded
    });
  } catch (err) {
    res.json(fail(err.message));
  }
});

// POST /scrape-index - Set current scrape index
router.post("/scrape-index", (req, res) => {
  try {
    const { index, setMode } = req.body;
    if (typeof index !== 'number' || index < 0) {
      return res.json(fail('Invalid index'));
    }
    scrapeReader.currentIndex = index;

    // Only change mode if explicitly requested
    if (setMode) {
      const cfg = loadConfig();
      cfg.mode = 'scrape';
      saveConfig(cfg);
    }

    res.json({ ok: true });
  } catch (err) {
    res.json(fail(err.message));
  }
});

// POST /library-index - Set current library index
router.post("/library-index", (req, res) => {
  try {
    const { index, setMode } = req.body;
    if (typeof index !== 'number' || index < 0) {
      return res.json(fail('Invalid index'));
    }
    libraryReader.currentIndex = index;
    libraryReader.getCurrent(); // also persists the position for the next server restart

    // Only change mode if explicitly requested
    if (setMode) {
      const cfg = loadConfig();
      cfg.mode = 'edit';
      saveConfig(cfg);
    }

    res.json({ ok: true });
  } catch (err) {
    res.json(fail(err.message));
  }
});

// POST /scrape-delete - Delete scrape item (deletes JSON file)
router.post("/scrape-delete", (req, res) => {
  try {
    const { filename } = req.body;
    if (!filename) {
      return res.json(fail('Filename required'));
    }

    // Reload scrape items to ensure we have the latest list
    scrapeReader.loadScrapeItems();

    const index = scrapeReader.items.findIndex(item =>
      item.id === filename
    );

    if (index === -1) {
      return res.json(fail('Item not found'));
    }

    scrapeReader.currentIndex = index;
    const result = scrapeReader.deleteCurrent();
    res.json(result);
  } catch (err) {
    res.json(fail(err.message));
  }
});

// POST /library-delete - Delete library item (move video back to library root, delete folder)
router.post("/library-delete", (req, res) => {
  try {
    const { folderId } = req.body;
    if (!folderId) {
      return res.json(fail('folderId required'));
    }

    const cfg = loadConfig();
    const item = libraryReader.findById(folderId);
    if (!item) {
      return res.json(fail('Item not found'));
    }

    const folderPath = item.path;
    // The video goes back to the root this movie folder lives in
    const libraryPath = path.dirname(folderPath);

    // SAFETY CHECK: Ensure folder is directly inside a library root
    if (!getLibraryPaths(cfg).some(root => path.resolve(root) === path.resolve(libraryPath))) {
      return res.json(fail('Security error: folder path is outside library'));
    }

    // Find video file in folder and move it to library root
    let videoMoved = false;
    if (fs.existsSync(folderPath)) {
      const entries = fs.readdirSync(folderPath);
      const videoExtensions = ['.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm', '.m4v'];

      for (const entry of entries) {
        const ext = path.extname(entry).toLowerCase();
        if (videoExtensions.includes(ext)) {
          const videoPath = path.join(folderPath, entry);
          const targetPath = path.join(libraryPath, entry);

          // SAFETY CHECK: Verify video file exists before moving
          if (!fs.existsSync(videoPath)) {
            console.error(`[library-delete] ERROR: Video file not found: ${videoPath}`);
            return res.json(fail('Video file not found in folder'));
          }

          // SAFETY CHECK: Never overwrite a video already in the library root
          if (fs.existsSync(targetPath)) {
            console.error(`[library-delete] ERROR: Target already exists: ${targetPath}`);
            return res.json(fail('A video with the same name already exists in the library root'));
          }

          // Move video back to library root
          try {
            fs.renameSync(videoPath, targetPath);
            videoMoved = true;
            console.error(`[library-delete] Moved video: ${entry} back to library root`);
          } catch (err) {
            console.error(`[library-delete] ERROR: Failed to move video: ${err.message}`);
            return res.json(fail('Failed to move video file'));
          }
          break;
        }
      }

      // SAFETY CHECK: Only delete folder if video was successfully moved
      if (!videoMoved) {
        console.error(`[library-delete] ERROR: No video file found in folder, aborting delete`);
        return res.json(fail('No video file found in folder'));
      }

      // SAFETY CHECK: Verify video no longer exists in folder before deleting
      const remainingEntries = fs.readdirSync(folderPath);
      const hasVideo = remainingEntries.some(e => {
        const ext = path.extname(e).toLowerCase();
        return videoExtensions.includes(ext);
      });

      if (hasVideo) {
        console.error(`[library-delete] ERROR: Video file still in folder, aborting delete`);
        return res.json(fail('Safety check failed: video still in folder'));
      }

      // Safe to delete folder now
      fs.rmSync(folderPath, { recursive: true, force: true });
      console.error(`[library-delete] Deleted folder: ${folderPath}`);
    }

    // Remove item from libraryReader cache
    const index = libraryReader.items.findIndex(i => i.id === folderPath);
    if (index !== -1) {
      libraryReader.items.splice(index, 1);
      if (libraryReader.currentIndex >= libraryReader.items.length) {
        libraryReader.currentIndex = Math.max(0, libraryReader.items.length - 1);
      }
    }

    res.json({ ok: true });
  } catch (err) {
    res.json(fail(err.message));
  }
});

// POST /scrape/reload
router.post("/scrape/reload", (req, res) => {
  try {
    scrapeReader.loadScrapeItems();
    res.json({ ok: true, count: scrapeReader.getCount() });
  } catch (err) {
    res.json(fail(err.message));
  }
});

// POST /scrape/save
// Save the current item in scrape mode (create folder, move video, generate NFO, download images)
router.post("/scrape/save", async (req, res) => {
  try {
    // Get the item ID and modified data from the client
    const { itemId, item: modifiedData } = req.body;

    if (!itemId) {
      return res.json(fail("Item ID missing"));
    }

    // Load the JSON file directly using the itemId
    const outputDir = getScrapePath();
    const jsonPath = path.join(outputDir, `${itemId}.json`);

    if (!fs.existsSync(jsonPath)) {
      return res.json(fail(`JSON file not found: ${itemId}`));
    }

    // Read the original JSON data
    const jsonData = fs.readFileSync(jsonPath, "utf8");
    const originalJson = JSON.parse(jsonData);

    // The JSON structure is: { videoFile, scrapedAt, sources, data: {...} }
    // modifiedData contains the updated item data from the client
    // We need to merge modifiedData into originalJson.data, keeping videoFile at root level
    const itemToSave = {
      ...originalJson.data,  // Original scraped data
      ...modifiedData        // Modified data from client (has the same structure as data)
    };

    // Placeholder cast entries ("Unknown", "N/A", ...) are dropped outright
    // — never searched/scraped, never written into the movie's NFO.
    if (Array.isArray(itemToSave.actor)) {
      const { isPlaceholderActorName, normalizeActorDisplayName } = require('../../scrapers/actors/schema');
      itemToSave.actor = itemToSave.actor.filter(a => !isPlaceholderActorName(a.name)).map(normalizeActorDisplayName);
    }

    // Create a currentScrapeItem object compatible with ScrapeSaver
    // ScrapeSaver expects: { videoFile, scrapedAt, sources, data }
    // Use modifiedData.id (may be uppercase) for folder/NFO, itemId for file lookup only
    const currentScrapeItem = {
      id: modifiedData?.id || itemId,
      jsonPath: jsonPath,
      videoFile: originalJson.videoFile,  // Keep videoFile from original JSON
      scrapedAt: originalJson.scrapedAt,
      sources: originalJson.sources,
      data: originalJson.data
    };

    // Create ScrapeSaver instance with updated config
    const currentConfig = loadConfig();
    const saver = new ScrapeSaver(currentConfig);

    // Save the item
    const results = await saver.saveItem(itemToSave, currentScrapeItem);

    if (results.success) {
      // Scrape actors AFTER saving the movie
      const actorResults = { scraped: 0, failed: 0 };

      if (currentConfig.actorsEnabled && itemToSave.actor && Array.isArray(itemToSave.actor)) {
        const { getActor, saveActorLocal } = require('../core/actorScraperManager');
        const { normalizeActorName } = require('../../scrapers/actors/schema');
        const actorDb = require('../../scrapers/actors/actorDb');

        console.error(`[Routes] Scraping ${itemToSave.actor.length} actors from saved movie`);

        const resolvedIds = [];
        for (const actor of itemToSave.actor) {
          if (actor.name) {
            try {
              // Persist whatever is in the form right now — a manual edit
              // (e.g. a corrected name, or name/alt name swapped) — before
              // falling through to auto-fill. getActor() below only fills
              // fields that are still empty, so without this an edit to an
              // already-"complete" actor would otherwise be silently
              // discarded instead of updating the index.
              actor.id = resolveActorSaveId(actor, actorDb, normalizeActorName);
              protectExistingPrimaryName(actor, actorDb);
              // Additive, not replaceNames: a movie's cast entry only carries the
              // aliases this movie/scraper happened to know — replacing would wipe
              // every alt name the actor already had. Removing alt names is done
              // from the actor modal (POST /actors/save), which is authoritative.
              saveActorLocal({ ...actor, meta: { sources: ['manual'] } });
              resolvedIds.push(actor.id);

              console.error(`[Routes] Scraping actor: ${actor.name}`);
              await getActor(actor.name, false, actor.altName || []);
              actorResults.scraped++;
            } catch (error) {
              console.error(`[Routes] Failed to scrape actor ${actor.name}:`, error.message);
              actorResults.failed++;
            }
          }
        }

        if (results.folder) {
          actorDb.setActorsForMovie(results.folder, resolvedIds); // movie id = folder path
        }

        console.error(`[Routes] Actor scraping completed: ${actorResults.scraped} scraped, ${actorResults.failed} failed`);
      }

      // Auto copy actor thumbs to movie folder if enabled in config
      if (currentConfig.scrapers?.actors?.copyToMovieFolder && results.folder && itemToSave.actor?.length) {
        try {
          const { copied, skipped } = await copyActorsToFolder(results.folder, itemToSave.actor);
          console.error(`[Routes] Auto copy actors: copied=${copied.length}, skipped=${skipped.length}`);
        } catch (err) {
          console.error('[Routes] Auto copy actors failed:', err.message);
        }
      }

      // Remove the JSON file (it has been processed and saved)
      try {
        fs.unlinkSync(jsonPath);
        console.error(`[Routes] Deleted processed JSON: ${jsonPath}`);
      } catch (err) {
        console.error(`[Routes] Failed to delete JSON ${jsonPath}:`, err.message);
      }

      // Reload scrape items list
      scrapeReader.loadScrapeItems();

      // Reset and reload the library to show the new item
      // We need to reset to ensure the count is accurate after adding a new item
      libraryReader.reset();
      libraryReader.loadLibrary();

      res.json({
        ok: true,
        message: "Item saved successfully",
        results: {
          folder: results.folder,
          video: results.video ? path.basename(results.video) : null,
          nfo: results.nfo ? path.basename(results.nfo) : null,
          fanart: results.fanart ? path.basename(results.fanart) : null,
          poster: results.poster ? path.basename(results.poster) : null,
          warnings: results.warnings
        },
        actors: actorResults
      });
    } else {
      res.json(fail(`Save failed: ${results.errors.join(", ")}`));
    }

  } catch (err) {
    res.json(fail(err.message));
  }
});

// ─────────────────────────────
// GET /item/scrape/session
// The running (or last, not yet acknowledged) scraping session: lets a
// reopened browser rebuild the progress modal. See scrapeSession.js.
// ─────────────────────────────
router.get("/scrape/session", (req, res) => {
  res.json({ ok: true, session: scrapeSession.getState() });
});

// POST /item/scrape/session/ack — the user closed the finished session's modal
router.post("/scrape/session/ack", (req, res) => {
  scrapeSession.acknowledge();
  res.json({ ok: true });
});

// ─────────────────────────────
// POST /item/scrape/start
// Start scraping via WebSocket for bidirectional communication
// ─────────────────────────────
router.post("/scrape/start", async (req, res) => {
  const { EventEmitter } = require('events');
  const { scrapeAll, extractCodesFromLibrary } = require('../core/scraperManager');

  try {
    // Get config - always reload fresh config to ensure we use the current library path
    const config = loadConfig();

    // Extract codes from all library roots
    const libraryPaths = getLibraryPaths(config);

    if (libraryPaths.length === 0) {
      return res.json({ ok: false, error: 'libraryPaths not specified in config.json' });
    }

    console.error(`[Routes] Scraping starting with library paths: ${libraryPaths.join(', ')}`);

    const codes = extractCodesFromLibrary(libraryPaths);

    if (codes.length === 0) {
      return res.json({ ok: false, error: 'No files found in library' });
    }

    console.error(`[Routes] Found ${codes.length} file(s) to scrape`);

    // Filter out already scraped codes
    const outputDir = getScrapePath();
    console.error(`[Routes] Scrape output directory: ${outputDir}`);

    const codesToScrape = codes.filter(code => {
      const jsonPath = path.join(outputDir, `${code}.json`);
      return !fs.existsSync(jsonPath);
    });

    if (codesToScrape.length === 0) {
      return res.json({ ok: false, error: 'All files already scraped. Nothing to do.' });
    }

    console.error(`[Routes] Scraping ${codesToScrape.length} new file(s)`);

    // Return immediate response with WebSocket ID
    const scrapeId = Date.now().toString();
    res.json({ ok: true, scrapeId, message: 'Scraping started. Connect to WebSocket for progress.' });

    // Count total scrapers (video + actors if enabled)
    // config is already loaded above at line 493
    let totalScrapers = 1; // Always have video scraping
    if (config.scrapers && config.scrapers.actors && config.scrapers.actors.enabled) {
      totalScrapers++; // Add actor scraping
    }
    let completedScrapers = 0;
    console.error(`[Routes] Total scrapers to run: ${totalScrapers}`);

    // Helper function to check if all scraping is complete
    const checkAllScrapingComplete = () => {
      completedScrapers++;
      console.error(`[Routes] Scraper completed: ${completedScrapers}/${totalScrapers}`);

      if (completedScrapers >= totalScrapers) {
        console.error('[Routes] All scraping completed, sending complete event');
        req.wss.clients.forEach(client => {
          if (client.readyState === 1) {
            client.send(JSON.stringify({
              event: 'complete',
              data: { message: 'All scraping completed' },
              scrapeId
            }));
          }
        });
      }
    };

    // Start scraping in background with WebSocket communication
    const emitter = new EventEmitter();

    // Broadcast events to all WebSocket clients
    emitter.on('start', (data) => {
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) { // WebSocket.OPEN
          client.send(JSON.stringify({ event: 'start', data, scrapeId }));
        }
      });
    });

    emitter.on('progress', (data) => {
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) {
          client.send(JSON.stringify({ event: 'progress', data, scrapeId }));
        }
      });
    });

    emitter.on('scraperWarning', (data) => {
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) {
          client.send(JSON.stringify({ event: 'scraperWarning', data, scrapeId }));
        }
      });
    });

    emitter.on('scraperError', (data) => {
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) {
          // Send error to client
          client.send(JSON.stringify({ event: 'scraperError', data, scrapeId }));

          // Store callback to be called when user responds
          if (data.callback) {
            client.pendingScraperError = data.callback;
          }
        }
      });
    });

    // Note: Video scraping completion is handled in .then() below

    emitter.on('error', (data) => {
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) {
          client.send(JSON.stringify({ event: 'error', data, scrapeId }));
        }
      });
    });

    emitter.on('promptDone', data => {
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) client.send(JSON.stringify({ event: 'promptDone', data, scrapeId }));
      });
    });
    emitter.on('prompt', (data) => {
      // Store callback for this prompt
      const promptId = Date.now().toString();

      req.wss.clients.forEach(client => {
        if (client.readyState === 1) {
          client.send(JSON.stringify({
            event: 'prompt',
            data: {
              promptId,
              scraperName: data.scraperName,
              promptType: data.promptType,
              message: data.message
            },
            scrapeId
          }));

          // Store callback to be called when user responds
          client.pendingPrompts = client.pendingPrompts || {};
          client.pendingPrompts[promptId] = data.callback;
        }
      });
    });

    // Execute scraping (don't await, let it run in background)
    scrapeAll(codesToScrape, emitter)
      .then((results) => {
        console.error('[Routes] Video scraping completed successfully');

        // Video scraping done - increment counter
        checkAllScrapingComplete();

        // Auto-start actor scraping if enabled
        if (config.scrapers && config.scrapers.actors && config.scrapers.actors.enabled) {
          console.error('[Routes] Auto-starting actor scraping after video scraping completed');

          // Wait 1 second before starting actor scraping
          setTimeout(() => {
            // Send notification to client
            req.wss.clients.forEach(client => {
              if (client.readyState === 1) {
                client.send(JSON.stringify({
                  event: 'progress',
                  data: { message: '🎭 Starting automatic actor scraping...' },
                  scrapeId
                }));
              }
            });

            // Start actor processing for scraped movies only
            const { processMultipleMoviesActors } = require('../core/actorScraperManager');

            processMultipleMoviesActors(results.map(r => r.id), emitter)
              .then((summary) => {
                console.error('[Routes] Actor scraping completed successfully');

                // Send completion message
                req.wss.clients.forEach(client => {
                  if (client.readyState === 1) {
                    client.send(JSON.stringify({
                      event: 'progress',
                      data: {
                        message: `✅ Actor scraping completed: ${summary.scraping.total} actors processed (${summary.scraping.scraped} new, ${summary.scraping.cached} cached, ${summary.scraping.failed} failed). ${summary.updating.updated} movie files updated.`
                      },
                      scrapeId
                    }));

                    // Send actorsUpdated event to trigger client reload
                    client.send(JSON.stringify({
                      event: 'actorsUpdated',
                      data: {
                        updated: summary.updating.updated
                      },
                      scrapeId
                    }));
                  }
                });

                // Actor scraping done - increment counter
                checkAllScrapingComplete();
              })
              .catch((error) => {
                console.error('[Routes] Error in auto actor scraping:', error);
                req.wss.clients.forEach(client => {
                  if (client.readyState === 1) {
                    client.send(JSON.stringify({
                      event: 'progress',
                      data: { message: `❌ Actor scraping failed: ${error.message}` },
                      scrapeId
                    }));
                  }
                });

                // Actor scraping failed but still increment counter
                checkAllScrapingComplete();
              });
          }, 1000);
        }
      })
      .catch(error => {
        console.error('[Routes] Scraping error:', error);
        console.error('[Routes] Error stack:', error.stack);
        emitter.emit('error', { message: error.message });

        // Even on error, increment counter to show close button
        checkAllScrapingComplete();
      });

  } catch (error) {
    console.error('[Routes] Error starting scrape:', error);
    res.json({ ok: false, error: error.message });
  }
});

// ─────────────────────────────
// POST /actors/batch-process
// Batch scrape actors from all movie JSONs and update them
// ─────────────────────────────
router.post("/actors/batch-process", async (req, res) => {
  const { batchProcessActors } = require('../core/actorScraperManager');

  try {
    console.error('[Routes] Starting batch actor processing...');

    // Run batch processing
    const summary = await batchProcessActors();

    res.json({
      ok: true,
      message: 'Batch actor processing completed',
      summary: summary
    });

  } catch (error) {
    console.error('[Routes] Error in batch actor processing:', error);
    res.json({ ok: false, error: error.message });
  }
});

// ─────────────────────────────
// POST /actors/search
// Search for a single actor by name
// ─────────────────────────────
router.post("/actors/search", async (req, res) => {
  const { getActor } = require('../core/actorScraperManager');

  try {
    const { name, altName, forceOverwrite, id } = req.body;

    if (!name) {
      return res.json({ ok: false, error: 'Actor name is required' });
    }

    console.error(`[Routes] Searching for actor: ${name}${altName ? ` (alt: ${altName})` : ''}${forceOverwrite ? ' (force overwrite)' : ''}`);

    // Search/scrape actor — altName is passed as extra name candidates for
    // online scrapers; id (if the caller already knows it) is only used by
    // the forceOverwrite path, to avoid re-deriving identity from a name
    // lookup the user has explicitly said not to trust for this search.
    const actorData = await getActor(name, forceOverwrite || false, altName || [], id || null);

    if (actorData) {
      res.json({
        ok: true,
        actor: actorData,
        fromLocal: !!actorData.fromLocal
      });
    } else {
      res.json({
        ok: false,
        error: 'Actor not found'
      });
    }

  } catch (error) {
    console.error('[Routes] Error searching actor:', error);
    res.json({ ok: false, error: error.message });
  }
});

// ─────────────────────────────
// POST /item/scrape/rescrape
// Re-scrape a specific movie with a selected scraper and merge with existing data
// ─────────────────────────────
router.post("/scrape/rescrape", async (req, res) => {
  const { EventEmitter } = require('events');
  const { executeScraperOrAll, formatTitle, mergeRescrapeActors, MULTI_SCRAPER_VALUE } = require('../core/scraperManager');

  try {
    const { movieId, scraper } = req.body;

    if (!movieId || !scraper) {
      return res.json({ ok: false, error: 'Missing movieId or scraper parameter' });
    }

    // Check if JSON file exists
    const outputDir = getScrapePath();
    const jsonPath = path.join(outputDir, `${movieId}.json`);

    if (!fs.existsSync(jsonPath)) {
      return res.json({ ok: false, error: `Movie ${movieId} not found in scrape data` });
    }

    // Load existing data
    let existingWrapper;
    try {
      const jsonContent = fs.readFileSync(jsonPath, 'utf-8');
      existingWrapper = JSON.parse(jsonContent);
    } catch (err) {
      return res.json({ ok: false, error: `Failed to read existing data: ${err.message}` });
    }

    const initialLabel = scraper === MULTI_SCRAPER_VALUE ? 'all configured scrapers' : scraper;
    console.error(`[Routes] Re-scraping ${movieId} with ${initialLabel}`);

    // Return immediate response with WebSocket ID
    const scrapeId = Date.now().toString();
    res.json({ ok: true, scrapeId, message: `Re-scraping started with ${initialLabel}` });

    // Start re-scraping in background with WebSocket communication
    const emitter = new EventEmitter();

    // Broadcast events to all WebSocket clients
    emitter.on('start', (data) => {
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) {
          client.send(JSON.stringify({ event: 'start', data, scrapeId }));
        }
      });
    });

    emitter.on('progress', (data) => {
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) {
          client.send(JSON.stringify({ event: 'progress', data, scrapeId }));
        }
      });
    });

    emitter.on('scraperWarning', (data) => {
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) {
          client.send(JSON.stringify({ event: 'scraperWarning', data, scrapeId }));
        }
      });
    });

    emitter.on('scraperError', (data) => {
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) {
          client.send(JSON.stringify({ event: 'scraperError', data, scrapeId }));
          if (data.callback) {
            client.pendingScraperError = data.callback;
          }
        }
      });
    });

    emitter.on('error', (data) => {
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) {
          client.send(JSON.stringify({ event: 'error', data, scrapeId }));
        }
      });
    });

    emitter.on('promptDone', data => {
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) client.send(JSON.stringify({ event: 'promptDone', data, scrapeId }));
      });
    });
    emitter.on('prompt', (data) => {
      const promptId = Date.now().toString();
      req.wss.clients.forEach(client => {
        if (client.readyState === 1) {
          client.send(JSON.stringify({
            event: 'prompt',
            data: {
              promptId,
              scraperName: data.scraperName,
              promptType: data.promptType,
              message: data.message
            },
            scrapeId
          }));
          client.pendingPrompts = client.pendingPrompts || {};
          client.pendingPrompts[promptId] = data.callback;
        }
      });
    });

    // Count total tasks (video + actors if enabled)
    const config = loadConfig();
    let totalTasks = 1; // Always have video re-scraping
    if (config.scrapers && config.scrapers.actors && config.scrapers.actors.enabled) {
      totalTasks++; // Add actor scraping
    }
    let completedTasks = 0;
    let scraperLabel = initialLabel;
    console.error(`[Routes] Total tasks to run: ${totalTasks}`);

    // Helper function to check if all tasks are complete
    const checkAllTasksComplete = () => {
      completedTasks++;
      console.error(`[Routes] Task completed: ${completedTasks}/${totalTasks}`);

      if (completedTasks >= totalTasks) {
        console.error('[Routes] All re-scraping tasks completed, sending complete event');
        req.wss.clients.forEach(client => {
          if (client.readyState === 1) {
            client.send(JSON.stringify({
              event: 'complete',
              data: {
                message: `Re-scraping completed. Data merged with priority to ${scraperLabel}.`,
                movieId: movieId
              },
              scrapeId
            }));
          }
        });

        // Reload scrape reader to reflect changes
        scrapeReader.loadScrapeItems();
      }
    };

    // Execute scraper (or every configured scraper) for single movie
    executeScraperOrAll(scraper, movieId, emitter, config)
      .then(({ data: newData, usedScrapers }) => {
        scraperLabel = usedScrapers.join(', ');
        console.error(`[Routes] Re-scraping with ${scraperLabel} completed`);

        // Manual merge with priority to new data
        // Start with existing data as base
        const mergedData = JSON.parse(JSON.stringify(existingWrapper.data));

        // Override with new data where available (non-empty values)
        Object.keys(newData).forEach(field => {
          const value = newData[field];

          // Check if value is non-empty
          const isEmpty = value === null ||
                         value === undefined ||
                         value === '' ||
                         (Array.isArray(value) && value.length === 0) ||
                         (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0);

          // If new value is not empty, use it (override existing)
          if (!isEmpty) {
            mergedData[field] = value;
          }
          // If new value is empty but field doesn't exist in merged, add it anyway
          else if (!(field in mergedData)) {
            mergedData[field] = value;
          }
        });

        // The new cast replaces the old one; only actors known to the actor DB survive
        mergedData.actor = mergeRescrapeActors(newData.actor, existingWrapper.data && existingWrapper.data.actor);

        // Ensure 'id' matches movieId
        mergedData.id = movieId;

        // Apply genre filter rules
        const { applyGenreRules } = require('../core/genreFilter');
        const rescrapeConfig = loadConfig();
        if (mergedData.genres && rescrapeConfig.genreRules) {
          mergedData.genres = applyGenreRules(mergedData.genres, rescrapeConfig.genreRules);
        }

        // Compose title field using configured pattern, independent of the scraper used.
        // Only reformat when this scraper actually returned a fresh raw title —
        // mergedData.title otherwise still holds the already-composed title from
        // a previous scrape, and reformatting it again would double up placeholders like {id}.
        if (newData.title) {
          mergedData.title = formatTitle(mergedData, rescrapeConfig);
        }

        // Update wrapper with new data and metadata
        const updatedWrapper = {
          scrapedAt: new Date().toISOString(),
          sources: [...new Set([...usedScrapers, ...(existingWrapper.sources || [])])],
          videoFile: existingWrapper.videoFile,
          data: mergedData
        };

        // Save updated JSON
        fs.writeFileSync(jsonPath, JSON.stringify(updatedWrapper, null, 2), 'utf-8');
        console.error(`[Routes] Saved merged data to ${jsonPath}`);

        // Video scraping done - increment counter
        checkAllTasksComplete();

        // Auto-start actor scraping if enabled
        if (config.scrapers && config.scrapers.actors && config.scrapers.actors.enabled) {
          console.error('[Routes] Auto-starting actor scraping after video re-scraping completed');

          // Wait 1 second before starting actor scraping
          setTimeout(() => {
            // Send notification to client
            req.wss.clients.forEach(client => {
              if (client.readyState === 1) {
                client.send(JSON.stringify({
                  event: 'progress',
                  data: { message: '🎭 Starting automatic actor scraping...' },
                  scrapeId
                }));
              }
            });

            // Start single movie actor processing
            const { processSingleMovieActors } = require('../core/actorScraperManager');

            processSingleMovieActors(movieId, emitter)
              .then((summary) => {
                console.error('[Routes] Actor scraping completed successfully');

                // Send completion message
                req.wss.clients.forEach(client => {
                  if (client.readyState === 1) {
                    client.send(JSON.stringify({
                      event: 'progress',
                      data: {
                        message: `✅ Actor scraping completed: ${summary.total} actors processed (${summary.scraped} new, ${summary.cached} cached, ${summary.failed} failed). Movie file updated: ${summary.movieUpdated ? 'Yes' : 'No'}`
                      },
                      scrapeId
                    }));

                    // Send actorsUpdated event to trigger client reload
                    client.send(JSON.stringify({
                      event: 'actorsUpdated',
                      data: {
                        updated: summary.movieUpdated
                      },
                      scrapeId
                    }));
                  }
                });

                // Actor scraping done - increment counter
                checkAllTasksComplete();
              })
              .catch((error) => {
                console.error('[Routes] Error in auto actor scraping:', error);
                req.wss.clients.forEach(client => {
                  if (client.readyState === 1) {
                    client.send(JSON.stringify({
                      event: 'progress',
                      data: { message: `❌ Actor scraping failed: ${error.message}` },
                      scrapeId
                    }));
                  }
                });

                // Actor scraping failed but still increment counter
                checkAllTasksComplete();
              });
          }, 1000);
        }
      })
      .catch((err) => {
        console.error(`[Routes] Re-scraping error:`, err);
        req.wss.clients.forEach(client => {
          if (client.readyState === 1) {
            client.send(JSON.stringify({
              event: 'error',
              data: { message: err.message },
              scrapeId
            }));
          }
        });

        // Even on error, increment counter to allow completion
        checkAllTasksComplete();
      });

  } catch (err) {
    console.error('[Routes] Re-scraping error:', err);
    return res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// POST /item/scrape/clear-cache
// Clear the cache of all scrapers
// ─────────────────────────────
router.post("/scrape/clear-cache", async (req, res) => {
  try {
    // Scrapers are now organized in subdirectories (movies, actors, etc.)
    const scrapersBaseDir = path.join(__dirname, '../../scrapers');
    const scraperTypes = fs.readdirSync(scrapersBaseDir).filter(name => {
      const typePath = path.join(scrapersBaseDir, name);
      return fs.statSync(typePath).isDirectory() && name !== 'README.md';
    });

    let clearedCount = 0;

    // Iterate through each scraper type (movies, actors, etc.)
    for (const scraperType of scraperTypes) {
      const typeDir = path.join(scrapersBaseDir, scraperType);
      const scrapers = fs.readdirSync(typeDir);

      for (const scraper of scrapers) {
        // Skip template, schema, and non-directories
        if (scraper === '_template' || scraper.endsWith('.js') || scraper.endsWith('.md')) continue;

        const scraperPath = path.join(typeDir, scraper);
        const stat = fs.statSync(scraperPath);

        if (!stat.isDirectory()) continue;

        // Check for common cache directories
        const cacheDirs = [
          path.join(scraperPath, '.browser-data'),
          path.join(scraperPath, '.cache'),
          path.join(scraperPath, 'cache')
        ];

        for (const cacheDir of cacheDirs) {
          if (fs.existsSync(cacheDir)) {
            // Remove cache directory recursively
            fs.rmSync(cacheDir, { recursive: true, force: true });
            console.error(`[ClearCache] Removed: ${cacheDir}`);
            clearedCount++;
          }
        }
      }
    }

    // NOTE: data/actors/ is NOT cleared here — it is persistent actor storage
    // (NFO + photos), not a disposable scraper cache. Actors not yet promoted
    // to the external library live there exclusively; wiping it would delete
    // their data permanently.

    res.json({
      ok: true,
      message: `Cleared ${clearedCount} cache director${clearedCount === 1 ? 'y' : 'ies'}`
    });

  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// POST /genre-rules/apply — apply genre rules to all data/scrape/*.json files
// ─────────────────────────────
router.post("/genre-rules/apply", async (req, res) => {
  try {
    const { applyGenreRules } = require('../core/genreFilter');
    const { loadConfig, getScrapePath } = require('../core/config');

    const config = loadConfig();
    const rulesText = config.genreRules || '';

    if (!rulesText.trim()) {
      return res.json({ ok: true, updated: 0, message: 'No genre rules defined' });
    }

    const scrapeDir = getScrapePath();
    if (!fs.existsSync(scrapeDir)) {
      return res.json({ ok: true, updated: 0, message: 'Scrape directory is empty' });
    }

    const files = fs.readdirSync(scrapeDir).filter(f => f.endsWith('.json'));
    let updated = 0;

    for (const file of files) {
      const filePath = path.join(scrapeDir, file);
      try {
        const raw = fs.readFileSync(filePath, 'utf-8');
        const wrapped = JSON.parse(raw);

        if (!wrapped.data || !Array.isArray(wrapped.data.genres)) continue;

        const before = wrapped.data.genres;
        const after = applyGenreRules(before, rulesText);

        const changed = JSON.stringify(before) !== JSON.stringify(after);
        if (changed) {
          wrapped.data.genres = after;
          fs.writeFileSync(filePath, JSON.stringify(wrapped, null, 2), 'utf-8');
          updated++;
        }
      } catch (err) {
        console.error(`[genre-rules/apply] Error processing ${file}: ${err.message}`);
      }
    }

    res.json({ ok: true, updated, total: files.length });
  } catch (err) {
    console.error('[genre-rules/apply]', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// POST /genre-rules/apply-library — apply genre rules to all library NFO files (edit mode)
// ─────────────────────────────
router.post("/genre-rules/apply-library", async (req, res) => {
  try {
    const { applyGenreRules } = require('../core/genreFilter');
    const { readNfo } = require('../core/readNfo');
    const { mapNfoToModel } = require('../core/nfoMapper');

    const config = loadConfig();
    const rulesText = config.genreRules || '';

    if (!rulesText.trim()) {
      return res.json({ ok: true, updated: 0, message: 'No genre rules defined' });
    }

    if (libraryReader.items.length === 0) {
      libraryReader.loadLibrary();
    }

    const items = libraryReader.items.filter(item => item.nfo && fs.existsSync(item.nfo));
    let updated = 0;

    for (const item of items) {
      try {
        const parsedXml = await readNfo(item.nfo);
        const model = mapNfoToModel(parsedXml);
        if (!model || !Array.isArray(model.genres)) continue;

        const before = model.genres;
        const after = applyGenreRules(before, rulesText);

        if (JSON.stringify(before) !== JSON.stringify(after)) {
          await saveNfoPatch(item.nfo, { genres: after });
          refreshSearchEntry(item);
          updated++;
        }
      } catch (err) {
        console.error(`[genre-rules/apply-library] Error processing ${item.nfo}: ${err.message}`);
      }
    }

    res.json({ ok: true, updated, total: items.length });
  } catch (err) {
    console.error('[genre-rules/apply-library]', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// Actor Management Routes
// ─────────────────────────────

const {
  saveActorLocal,
  scrapeActor
} = require('../core/actorScraperManager');



// ─────────────────────────────
// GET /actors - List all actors from the internal cache (data/actors)
router.get("/actors", async (req, res) => {
  try {
    // The internal cache (data/actors) is the single library all actors are
    // read from — externalPath is only ever a copy destination for favorites.
    const { getActorsCachePath } = require('../../scrapers/actors/cache-helper');
    const { nfoToActor } = require('../../scrapers/actors/schema');
    const actorsPath = getActorsCachePath();

    if (!actorsPath || !fs.existsSync(actorsPath)) {
      return res.json({ ok: true, actors: [] });
    }

    const files = fs.readdirSync(actorsPath);
    const actors = [];

    const { normalizeActorName } = require('../../scrapers/actors/schema');

    for (const file of files) {
      if (!file.endsWith('.nfo')) continue;

      try {
        const nfoContent = fs.readFileSync(path.join(actorsPath, file), 'utf-8');
        const actor = nfoToActor(nfoContent);
        let fileId = file.replace('.nfo', '');
        // If filename-derived ID is empty (e.g. ".nfo"), rename the file using name-based ID
        if (!fileId && actor.name) {
          const newId = normalizeActorName(actor.name);
          if (newId) {
            const oldPath = path.join(actorsPath, file);
            const newNfoPath = path.join(actorsPath, `${newId}.nfo`);
            try {
              fs.renameSync(oldPath, newNfoPath);
              fileId = newId;
            } catch (_) {}
          }
        }
        actor.id = fileId || null;
        if (actor.name && actor.id) actors.push(actor);
      } catch (_) {}
    }

    actors.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    res.json({ ok: true, actors });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// POST /actors/save - Save actor
// ─────────────────────────────
// externalPath ("Copy favorite actors to") photo mirroring
//
// Two independent bugs used to live here: syncing only copied the new file
// if a same-named file wasn't already there (so re-uploading the same
// actor's photo a second time silently no-opped), and neither sync path
// removed a same-id file under a DIFFERENT extension — so an old .webp
// could sit next to a fresh .jpg forever. The /actors/:file serving route
// (index.js) tries extensions in a fixed order and returns the first match,
// so a stale old-extension file keeps winning over the new photo even
// though the "current" one did get copied. Centralizing the sync here so
// there's exactly one place that (a) always overwrites and (b) always
// clears every other extension first.
// ─────────────────────────────
function syncFavoritePhotoToExternal(actorId, cacheFilename) {
  const { getActorsCachePath, getExternalActorsPath } = require('../../scrapers/actors/cache-helper');
  const extPath = getExternalActorsPath();
  if (!extPath) return;

  const cachedPhoto = path.join(getActorsCachePath(), cacheFilename);
  if (!fs.existsSync(cachedPhoto)) return;

  if (!fs.existsSync(extPath)) fs.mkdirSync(extPath, { recursive: true });

  const oldPicsDir = path.join(extPath, 'old-pics');
  if (!fs.existsSync(oldPicsDir)) fs.mkdirSync(oldPicsDir, { recursive: true });

  const ts = Date.now();
  const imageExtensions = ['.webp', '.jpg', '.jpeg', '.png', '.gif'];
  imageExtensions.forEach(e => {
    const oldImg = path.join(extPath, `${actorId}${e}`);
    if (fs.existsSync(oldImg)) {
      try { fs.renameSync(oldImg, path.join(oldPicsDir, `${ts}_${actorId}${e}`)); } catch (_) {}
    }
  });

  try {
    fs.copyFileSync(cachedPhoto, path.join(extPath, cacheFilename));
    console.log(`[ActorSave] Synced photo to externalPath: ${cacheFilename}`);
    require('../../scrapers/actors/actorDb').touchExternalFile(actorId, cacheFilename);
  } catch (err) {
    console.error('[ActorSave] Failed to sync photo to externalPath:', err.message);
  }
}

// Mirror image of syncFavoritePhotoToExternal(): removes every extension for
// this actor id from externalPath (soft-deleted to old-pics/, same as above)
// and clears the DB's external-file reference. Used when the local photo is
// deleted — without this, the externalPath copy (and the stale extension it
// might be under) keeps winning in the serving route's fallback order.
function removeFavoritePhotoFromExternal(actorId) {
  const { getExternalActorsPath } = require('../../scrapers/actors/cache-helper');
  const extPath = getExternalActorsPath();
  if (!extPath || !fs.existsSync(extPath)) return false;

  const oldPicsDir = path.join(extPath, 'old-pics');
  const imageExtensions = ['.webp', '.jpg', '.jpeg', '.png', '.gif'];
  let removed = false;
  imageExtensions.forEach(e => {
    const img = path.join(extPath, `${actorId}${e}`);
    if (fs.existsSync(img)) {
      if (!fs.existsSync(oldPicsDir)) fs.mkdirSync(oldPicsDir, { recursive: true });
      try { fs.renameSync(img, path.join(oldPicsDir, `${Date.now()}_${actorId}${e}`)); removed = true; } catch (_) {}
    }
  });

  if (removed) {
    require('../../scrapers/actors/actorDb').touchExternalFile(actorId, '');
  }
  return removed;
}

router.post("/actors/save", async (req, res) => {
  try {
    const { normalizeActorName, isPlaceholderActorName, normalizeActorDisplayName } = require('../../scrapers/actors/schema');
    const actorDb = require('../../scrapers/actors/actorDb');
    let actorData = req.body;

    if (isPlaceholderActorName(actorData.name)) {
      return res.json({ ok: false, error: 'Not a real actor name' });
    }

    actorData = normalizeActorDisplayName(actorData);

    // The id is stable once assigned — it's an internal slug, not required
    // to match a fresh normalize of the current name (many ids were
    // established in inverted order by a scraper, e.g. "shina-sara" for
    // "Sara Shina"). Only derive a fresh id when the actor truly has none
    // yet; recomputing it from the current name on every save used to
    // mistake "id isn't derivable from the name" for "actor was renamed"
    // and delete the real NFO/photo out from under an unrelated fresh id.
    //
    // When there's no id at all (e.g. an actor whose id was never resolved
    // client-side — a brand new record, or one just created by a scrape
    // moments earlier in the same movie-save flow), resolveId() checks name
    // AND alt-name against every existing actor first — a plain
    // normalizeActorName(name) here would silently create a duplicate
    // record for an actor that already exists under a different id.
    actorData.id = resolveActorSaveId(actorData, actorDb, normalizeActorName);

    // A movie-context save (e.g. scrape mode) sends the movie's cast entry,
    // which carries no favorite flag — take it from the index, or a favorite's
    // new photo would never be synced to externalPath.
    const existingForFavorite = actorDb.getActor(actorData.id);
    actorData.favorite = !!actorData.favorite || !!(existingForFavorite && existingForFavorite.favorite);

    // See protectExistingPrimaryName() — a movie-context save must not
    // demote the actor's established primary just because this movie's own
    // NFO happens to display an alt spelling.
    if (req.body.context === 'movie') protectExistingPrimaryName(actorData, actorDb);

    // Update thumbUrl if thumb is a remote URL
    if (actorData.thumb && actorData.thumb.startsWith('http')) {
      actorData.thumbUrl = actorData.thumb;
    }

    // If forceOverwrite is true and we have a remote thumb URL, download it
    if (actorData.forceOverwrite && actorData.thumb && actorData.thumb.startsWith('http')) {
      try {
        console.log(`[ActorSave] Force overwrite enabled, downloading image: ${actorData.thumb}`);

        // Download image using native https/http
        const imageUrl = new URL(actorData.thumb);
        const protocol = imageUrl.protocol === 'https:' ? https : http;

        const imageBuffer = await new Promise((resolve, reject) => {
          const chunks = [];
          const request = protocol.get(actorData.thumb, { timeout: 15000 }, (response) => {
            // Follow redirects
            if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
              const redirectUrl = response.headers.location;
              const redirectProtocol = redirectUrl.startsWith('https') ? https : http;
              redirectProtocol.get(redirectUrl, { timeout: 15000 }, (redirectResponse) => {
                redirectResponse.on('data', chunk => chunks.push(chunk));
                redirectResponse.on('end', () => resolve(Buffer.concat(chunks)));
                redirectResponse.on('error', reject);
              }).on('error', reject);
              return;
            }

            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => resolve(Buffer.concat(chunks)));
            response.on('error', reject);
          });

          request.on('error', reject);
          request.on('timeout', () => {
            request.destroy();
            reject(new Error('Request timeout'));
          });
        });

        // Save to temp directory
        const tempPath = path.join(__dirname, '../../data/temp');
        if (!fs.existsSync(tempPath)) {
          fs.mkdirSync(tempPath, { recursive: true });
        }

        // Generate unique temp filename
        const hash = crypto.createHash('md5').update(imageBuffer).digest('hex').substring(0, 8);
        const timestamp = Date.now();
        // Actor photos are always stored as real .jpg (see imageType.js)
        const tempFilename = `temp_overwrite_${timestamp}_${hash}.jpg`;
        const tempFilePath = path.join(tempPath, tempFilename);

        fs.writeFileSync(tempFilePath, await require('../core/imageType').toJpegBuffer(imageBuffer));
        console.log(`[ActorSave] Downloaded image to temp: ${tempFilename}`);

        // Set uploadedFile to the temp path so it will be moved to actors folder
        actorData.uploadedFile = `/media/${tempFilename}`;

      } catch (downloadErr) {
        console.error(`[ActorSave] Failed to download remote image: ${downloadErr.message}`);
        // Continue without downloading - will keep the remote URL
      }
    }

    const { getActorsCachePath, getExternalActorsPath } = require('../../scrapers/actors/cache-helper');
    const { actorToNFO } = require('../../scrapers/actors/schema');
    const imageExtensions = ['.webp', '.jpg', '.jpeg', '.png', '.gif'];

    // Handle uploaded image: move temp file to actors cache
    const uploadedPath = actorData.uploadedFile || (actorData.thumb && actorData.thumb.startsWith('/media/temp_') ? actorData.thumb : null);

    if (uploadedPath) {
      const tempFilename = uploadedPath.replace('/media/', '');
      const tempPath = path.join(__dirname, '../../data/temp', tempFilename);

      if (fs.existsSync(tempPath)) {
        const actorsPath = getActorsCachePath();
        if (!fs.existsSync(actorsPath)) fs.mkdirSync(actorsPath, { recursive: true });

        const newFilename = `${actorData.id}.jpg`;
        const newPath = path.join(actorsPath, newFilename);

        // Remove all existing image files for this actor ID in cache
        imageExtensions.forEach(e => {
          const old = path.join(actorsPath, `${actorData.id}${e}`);
          if (fs.existsSync(old)) { try { fs.unlinkSync(old); } catch (_) {} }
        });

        const fsPromises = require('fs').promises;
        try {
          await require('../core/imageType').writeJpegFile(tempPath, newPath);
          await fsPromises.unlink(tempPath);
        } catch (moveErr) {
          console.error('[ActorSave] Error moving temp file:', moveErr);
          return res.json({ ok: false, error: `Failed to move uploaded image: ${moveErr.message}` });
        }

        actorData.thumbLocal = newFilename;
        actorData.thumb = '';

        // Sync new photo to externalPath when this actor is a favorite — that
        // path is now purely a "copy of favorites" destination, not the library.
        if (actorData.favorite) {
          syncFavoritePhotoToExternal(actorData.id, newFilename);
        }
      }
    }

    // Ensure meta object exists
    actorData.meta = actorData.meta || {};
    actorData.meta.lastUpdate = new Date().toISOString();

    // If thumbLocal is missing from request, resolve it from cache so NFO is written correctly
    if (!actorData.thumbLocal) {
      const cacheDir = getActorsCachePath();
      for (const e of ['.webp', '.jpg', '.jpeg', '.png', '.gif']) {
        if (fs.existsSync(path.join(cacheDir, `${actorData.id}${e}`))) {
          actorData.thumbLocal = `${actorData.id}${e}`;
          break;
        }
      }
    }

    // Save actor to internal cache always — this is the single library all
    // actors are read from (see GET /actors); externalPath is only ever a
    // copy destination for favorites, never the source of truth.
    // replaceNames: true so an alt name removed in the form is actually
    // dropped from the index instead of lingering forever (insertNameIfNew
    // only ever adds).
    saveActorLocal(actorData, { replaceNames: true });
    // A manual edit (e.g. new names) restarts every scraper's missing-field retry period
    actorDb.clearMissingChecks(actorData.id);

    // Copy NFO (and photo) to externalPath when this actor is a favorite,
    // overwriting any previous copy so edits stay in sync.
    const extPath = getExternalActorsPath();
    if (actorData.favorite && extPath) {
      if (!fs.existsSync(extPath)) fs.mkdirSync(extPath, { recursive: true });
      const actorNfoInExt = path.join(extPath, `${actorData.id}.nfo`);

      const nfoContent = actorToNFO(actorData);
      fs.writeFileSync(actorNfoInExt, nfoContent, 'utf-8');

      // Sync photo to externalPath — thumbLocal may be absent from request
      // data (e.g. a save with no photo change), so fall back to scanning
      // the cache by actor ID.
      let thumbLocalToSync = actorData.thumbLocal;
      if (!thumbLocalToSync) {
        const cacheDir = getActorsCachePath();
        for (const e of imageExtensions) {
          const candidate = path.join(cacheDir, `${actorData.id}${e}`);
          if (fs.existsSync(candidate)) { thumbLocalToSync = `${actorData.id}${e}`; break; }
        }
      }
      if (thumbLocalToSync) {
        syncFavoritePhotoToExternal(actorData.id, thumbLocalToSync);
      }
    }

    res.json({ ok: true, id: actorData.id });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// POST /actors/delete - Delete actor from externalPath library
router.post("/actors/delete", async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) return res.json({ ok: false, error: 'Actor ID required' });

    const { getActorsCachePath, getExternalActorsPath } = require('../../scrapers/actors/cache-helper');

    // Delete from every copy: the internal library and any favorite copy in externalPath.
    for (const dir of [getActorsCachePath(), getExternalActorsPath()].filter(Boolean)) {
      const nfoPath = path.join(dir, `${id}.nfo`);
      if (fs.existsSync(nfoPath)) fs.unlinkSync(nfoPath);

      for (const ext of ['webp', 'jpg', 'jpeg', 'png', 'gif']) {
        const imgPath = path.join(dir, `${id}.${ext}`);
        if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
      }
    }

    // Explicit user action — the one and only place a persistent index row is removed
    require('../../scrapers/actors/actorDb').deleteActor(id);

    res.json({ ok: true });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// Copies (or removes) an actor's NFO+photo between the internal cache and
// externalPath — externalPath is purely a "copy of favorites" destination,
// never the source of truth, so this only ever mirrors the cache's record.
function syncFavoriteCopy(actorId, isFavorite) {
  const { getActorsCachePath, getExternalActorsPath } = require('../../scrapers/actors/cache-helper');
  const extPath = getExternalActorsPath();
  if (!extPath) return;

  const cachePath = getActorsCachePath();
  const imageExts = ['webp', 'jpg', 'jpeg', 'png', 'gif'];

  if (isFavorite) {
    if (!fs.existsSync(extPath)) fs.mkdirSync(extPath, { recursive: true });

    const cacheNfo = path.join(cachePath, `${actorId}.nfo`);
    if (fs.existsSync(cacheNfo)) fs.copyFileSync(cacheNfo, path.join(extPath, `${actorId}.nfo`));

    for (const ext of imageExts) {
      const src = path.join(cachePath, `${actorId}.${ext}`);
      if (fs.existsSync(src)) { fs.copyFileSync(src, path.join(extPath, `${actorId}.${ext}`)); break; }
    }
  } else {
    const extNfo = path.join(extPath, `${actorId}.nfo`);
    if (fs.existsSync(extNfo)) fs.unlinkSync(extNfo);

    for (const ext of imageExts) {
      const extImg = path.join(extPath, `${actorId}.${ext}`);
      if (fs.existsSync(extImg)) fs.unlinkSync(extImg);
    }
  }
}

// ─────────────────────────────
// POST /actors/favorite
// Mark/unmark an actor as favorite in the internal cache (the single
// library), then mirror the change to externalPath if configured — copying
// the NFO+photo there when favorited, deleting the copy when unfavorited.
// Also accepts name/altName/thumb/role so the movie page's favorite button
// can favorite an actor that isn't cached yet (e.g. actor scraping is
// disabled), creating a minimal record from the movie's own actor data.
// ─────────────────────────────
router.post("/actors/favorite", async (req, res) => {
  try {
    const { id, favorite, name, altName, thumb, role } = req.body;
    if (!id && !name) return res.json({ ok: false, error: 'Actor ID or name required' });

    const { normalizeActorName, nfoToActor, actorToNFO } = require('../../scrapers/actors/schema');
    const { getActorsCachePath } = require('../../scrapers/actors/cache-helper');
    const actorDb = require('../../scrapers/actors/actorDb');

    const isFavorite = !!favorite;
    const cachePath = getActorsCachePath();
    if (!fs.existsSync(cachePath)) fs.mkdirSync(cachePath, { recursive: true });

    // Resolve to an already-cached actor: explicit id, else look up by name via the index.
    let actorId = (id && fs.existsSync(path.join(cachePath, `${id}.nfo`))) ? id : null;
    if (!actorId && name) {
      const dbActor = actorDb.findActorByName(name);
      if (dbActor && fs.existsSync(path.join(cachePath, `${dbActor.id}.nfo`))) actorId = dbActor.id;
    }

    if (!actorId) {
      // Not cached yet — create a minimal record from the movie's own actor data.
      if (!name) return res.json({ ok: false, error: `Actor not found: ${id}` });
      actorId = normalizeActorName(name);

      let thumbLocal = '';
      if (thumb && thumb.startsWith('http')) {
        const urlExtension = thumb.match(/\.(webp|jpg|jpeg|png)(\?|$)/i);
        const ext = urlExtension ? urlExtension[1].toLowerCase() : 'jpg';
        const destPath = path.join(cachePath, `${actorId}.${ext}`);
        try {
          await new ScrapeSaver(loadConfig()).downloadImage(thumb, destPath);
          thumbLocal = `${actorId}.${ext}`;
        } catch (dlErr) {
          console.error('[actors/favorite] Failed to download thumb:', dlErr.message);
        }
      }

      saveActorLocal({
        id: actorId,
        name,
        altName: altName || '',
        role: role || 'Actress',
        thumbUrl: (thumb && thumb.startsWith('http')) ? thumb : '',
        thumbLocal,
        meta: { sources: ['manual'] }
      });
    }

    // actorDb.upsertActor() (inside saveActorLocal above) never touches the
    // favorite column, so it's set here — after the row is guaranteed to
    // exist — then patched into the on-disk NFO, which is what actually
    // drives display everywhere (GET /actors reads NFOs, not the DB).
    actorDb.setFavorite(actorId, isFavorite);

    const nfoPath = path.join(cachePath, `${actorId}.nfo`);
    const diskActor = nfoToActor(fs.readFileSync(nfoPath, 'utf-8'));
    diskActor.id = actorId;
    diskActor.favorite = isFavorite;
    fs.writeFileSync(nfoPath, actorToNFO(diskActor), 'utf-8');

    syncFavoriteCopy(actorId, isFavorite);

    res.json({ ok: true, id: actorId, favorite: isFavorite });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// GET /actors/:id/movies
// Real movie ids an actor appears in, from actor_movies — self-heals as it
// goes: a movie_id no longer present in the current library (deleted/moved
// outside the app) is dropped from the index right here, so the count
// shown next time is already correct without needing a full rescan.
// ─────────────────────────────
router.get("/actors/:id/movies", async (req, res) => {
  try {
    const actorDb = require('../../scrapers/actors/actorDb');
    const { loadConfig } = require('../core/config');
    const actorId = req.params.id;

    // Checked straight against the filesystem, not libraryReader.items —
    // that array is lazily/partially loaded (see libraryReader.loadLibrary's
    // batching) and would falsely read as "doesn't exist" for anything not
    // loaded yet, wrongly pruning perfectly valid links.
    const cfg = loadConfig();

    const movieIds = actorDb.getMoviesForActor(actorId);
    const live = [];
    for (const movieId of movieIds) {
      if (resolveLibraryFolder(cfg, movieId)) {
        live.push(movieId);
      } else {
        actorDb.unlinkMovie(actorId, movieId);
      }
    }

    res.json({ ok: true, movieIds: live });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// GET /actors/duplicates
// Candidate actor pairs sharing a name — surfaces the same check logged at
// startup (see index.js) so the merge UI can offer to review them.
// ─────────────────────────────
router.get("/actors/duplicates", async (req, res) => {
  try {
    const actorDb = require('../../scrapers/actors/actorDb');
    res.json({ ok: true, groups: actorDb.findDuplicateGroups() });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// POST /actors/merge
// Merge loserId into winnerId (identity index + external/internal NFO
// copies) and delete the loser's record. Physical-field conflicts are
// resolved automatically by actorDb.mergeActors (winner wins, empty fields
// filled from loser) — no interactive per-field override from this endpoint.
// ─────────────────────────────
router.post("/actors/merge", async (req, res) => {
  try {
    const { winnerId, loserId } = req.body;
    if (!winnerId || !loserId || winnerId === loserId) {
      return res.json({ ok: false, error: 'winnerId and loserId (distinct) are required' });
    }

    const actorDb = require('../../scrapers/actors/actorDb');
    if (!actorDb.getActor(winnerId)) return res.json({ ok: false, error: `Actor not found: ${winnerId}` });
    if (!actorDb.getActor(loserId)) return res.json({ ok: false, error: `Actor not found: ${loserId}` });

    const merged = actorDb.mergeActors(winnerId, loserId);

    const { actorToNFO } = require('../../scrapers/actors/schema');
    const { getActorsCachePath, getExternalActorsPath } = require('../../scrapers/actors/cache-helper');
    const nfoDirs = [getExternalActorsPath(), getActorsCachePath()].filter(Boolean);

    const nfoContent = actorToNFO(merged);
    for (const dir of nfoDirs) {
      // Update the winner's record wherever it already exists.
      const winnerNfoPath = path.join(dir, `${winnerId}.nfo`);
      if (fs.existsSync(winnerNfoPath)) fs.writeFileSync(winnerNfoPath, nfoContent, 'utf-8');

      // Remove the loser's NFO + photo so it stops appearing as a separate actor.
      // Photo files are intentionally left in place (see actorDb.mergeActors doc).
      const loserNfoPath = path.join(dir, `${loserId}.nfo`);
      if (fs.existsSync(loserNfoPath)) fs.unlinkSync(loserNfoPath);
    }

    res.json({ ok: true, actor: merged });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// POST /actors/remove-name
// Removes a single alt name from an actor — the alternative to
// /actors/merge when a duplicate-name match (GET /actors/duplicates) turns
// out to be a real name collision between two different people rather than
// the same person: instead of merging, drop the shared name from whichever
// one it doesn't actually belong to.
// ─────────────────────────────
router.post("/actors/remove-name", async (req, res) => {
  try {
    const { id, name } = req.body;
    if (!id || !name) return res.json({ ok: false, error: 'id and name are required' });

    const actorDb = require('../../scrapers/actors/actorDb');
    const names = actorDb.getActorNames(id);
    if (!names.primary) return res.json({ ok: false, error: `Actor not found: ${id}` });
    if (names.primary.toLowerCase() === String(name).toLowerCase()) {
      return res.json({ ok: false, error: `"${name}" is ${id}'s primary name — can't remove it here` });
    }

    const removed = actorDb.removeName(id, name);
    if (!removed) return res.json({ ok: false, error: `Name "${name}" not found on ${id}` });

    // Patch every NFO copy (internal cache + external favorite copy) so the
    // removed name also disappears from what's actually displayed/edited —
    // GET /actors reads NFOs directly, not the name index.
    const updatedNames = actorDb.getActorNames(id);
    const { nfoToActor, actorToNFO } = require('../../scrapers/actors/schema');
    const { getActorsCachePath, getExternalActorsPath } = require('../../scrapers/actors/cache-helper');

    for (const dir of [getActorsCachePath(), getExternalActorsPath()].filter(Boolean)) {
      const nfoPath = path.join(dir, `${id}.nfo`);
      if (!fs.existsSync(nfoPath)) continue;
      const actor = nfoToActor(fs.readFileSync(nfoPath, 'utf-8'));
      actor.id = id;
      actor.altName = updatedNames.alt.join(', ');
      fs.writeFileSync(nfoPath, actorToNFO(actor), 'utf-8');
    }

    res.json({ ok: true, id, names: updatedNames });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// POST /actors/delete-image
// Delete local actor image
// ─────────────────────────────
router.post("/actors/delete-image", async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) throw new Error("Missing actor ID");

    // Use centralized cache helper
    const { getActorsCachePath } = require('../../scrapers/actors/cache-helper');
    const actorsPath = getActorsCachePath();

    // Also try inverted ID: "asamiya-rei" → "rei-asamiya"
    const parts = id.split('-');
    const invertedId = parts.length >= 2
      ? [...parts.slice(Math.ceil(parts.length / 2)), ...parts.slice(0, Math.ceil(parts.length / 2))].join('-')
      : null;
    const idsToTry = [id, ...(invertedId && invertedId !== id ? [invertedId] : [])];

    const extensions = ['webp', 'jpg', 'jpeg', 'png', 'gif'];
    let deleted = false;

    for (const tryId of idsToTry) {
      for (const ext of extensions) {
        const imagePath = path.join(actorsPath, `${tryId}.${ext}`);
        if (fs.existsSync(imagePath)) {
          fs.unlinkSync(imagePath);
          deleted = true;
        }
      }
    }

    // Deleting the cache file alone would leave the NFO and index still
    // pointing at it, and (for favorites) leave the externalPath mirror
    // untouched — either one makes the deleted photo keep reappearing (the
    // NFO/index reference resolves as if the file still existed, and the
    // /actors/:file route falls back to externalPath, which still has its
    // own copy). So this always clears all three, not just the cache file —
    // and, importantly, doesn't bail out early if there was no cache file to
    // begin with, since a stale NFO/external reference can outlive it (e.g.
    // a previous delete that ran before this cleanup existed).
    const { nfoToActor, actorToNFO } = require('../../scrapers/actors/schema');
    const nfoPath = path.join(actorsPath, `${id}.nfo`);
    let clearedNfoRef = false;
    if (fs.existsSync(nfoPath)) {
      const actor = nfoToActor(fs.readFileSync(nfoPath, 'utf-8'));
      if (actor.thumb || actor.thumbLocal || actor.thumbUrl) {
        actor.thumb = '';
        actor.thumbLocal = '';
        actor.thumbUrl = '';
        fs.writeFileSync(nfoPath, actorToNFO(actor), 'utf-8');
        clearedNfoRef = true;
      }
    }
    require('../../scrapers/actors/actorDb').touchCacheFile(id, '');
    const clearedExternal = removeFavoritePhotoFromExternal(id);

    if (!deleted && !clearedNfoRef && !clearedExternal) {
      return res.json({ ok: false, error: "No local image found to delete" });
    }

    res.json({ ok: true });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});


// ─────────────────────────────
// POST /actors/upload-image
// Upload actor thumbnail image
// ─────────────────────────────

// Configure multer for memory storage
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024 // 5MB max
  },
  fileFilter: (req, file, cb) => {
    // Accept only images
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'));
    }
  }
});

router.post("/actors/upload-image", upload.single('image'), async (req, res) => {
  try {
    if (!req.file) {
      return res.json({ ok: false, error: 'No file uploaded' });
    }

    // Actor photos are always stored as real .jpg, whatever was uploaded
    const ext = '.jpg';
    let imageBuffer;
    try {
      imageBuffer = await require('../core/imageType').toJpegBuffer(req.file.buffer);
    } catch (convErr) {
      return res.json({ ok: false, error: `Unsupported image: ${convErr.message}` });
    }
    const actorName = req.body.actorName || '';

    // If actor name provided, save directly to cache (skip temp)
    if (actorName) {
      const { normalizeActorName } = require('../../scrapers/actors/schema');
      const { getActorsCachePath } = require('../../scrapers/actors/cache-helper');
      // Resolve the actor's real canonical id via the index first — a fresh
      // normalizeActorName(actorName) can differ from the id already on
      // record (e.g. ids established in inverted order by a scraper), which
      // would silently save the upload under a new, unrelated filename that
      // the index never looks at again.
      const existingActor = require('../../scrapers/actors/actorDb').findActorRowByName(actorName);
      const actorId = existingActor ? existingActor.id : normalizeActorName(actorName);
      const actorsPath = getActorsCachePath();

      if (!fs.existsSync(actorsPath)) fs.mkdirSync(actorsPath, { recursive: true });

      // Remove any existing image for this actor before saving
      ['.webp', '.jpg', '.jpeg', '.png', '.gif'].forEach(e => {
        const old = path.join(actorsPath, `${actorId}${e}`);
        if (fs.existsSync(old)) { try { fs.unlinkSync(old); } catch (_) {} }
      });

      const filename = `${actorId}${ext}`;
      fs.writeFileSync(path.join(actorsPath, filename), imageBuffer);
      console.log(`[Upload] Saved directly to cache: ${filename}`);
      require('../../scrapers/actors/actorDb').touchCacheFile(actorId, filename);

      return res.json({ ok: true, url: `/actors/${filename}`, filename, savedToCache: true });
    }

    // No actor name: save to temp
    const tempDir = path.join(__dirname, '../../data/temp');
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

    const hash = crypto.createHash('md5').update(imageBuffer).digest('hex').substring(0, 8);
    const filename = `temp_${Date.now()}_${hash}${ext}`;
    fs.writeFileSync(path.join(tempDir, filename), imageBuffer);

    cleanupTempDirectory(24);

    res.json({ ok: true, url: `/media/${filename}`, filename });

  } catch (err) {
    console.error('[Upload] Error:', err);
    res.json({ ok: false, error: err.message });
  }
});

// On macOS, resolve a .app bundle to the Mach-O binary inside Contents/MacOS
// (name taken from CFBundleExecutable). Returns the input unchanged otherwise.
function resolveMacAppExecutable(playerPath) {
  if (process.platform !== 'darwin' || !playerPath.toLowerCase().endsWith('.app')) return playerPath;
  try {
    const appPath = path.resolve(playerPath);
    const macOsDir = path.join(appPath, 'Contents', 'MacOS');
    if (!fs.existsSync(macOsDir)) return playerPath;

    let binaryName = path.basename(appPath, '.app');
    try {
      const fromPlist = require('child_process').execFileSync(
        'plutil',
        ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', path.join(appPath, 'Contents', 'Info.plist')],
        { encoding: 'utf8' }
      ).trim();
      if (fromPlist) binaryName = fromPlist;
    } catch {
      // Fall back to the bundle name
    }

    const preferred = path.join(macOsDir, binaryName);
    if (fs.existsSync(preferred) && fs.statSync(preferred).isFile()) return preferred;

    // Last resort: first executable file in Contents/MacOS
    const fallback = fs.readdirSync(macOsDir, { withFileTypes: true })
      .filter(entry => entry.isFile() && !entry.name.startsWith('.'))
      .map(entry => path.join(macOsDir, entry.name))
      .find(candidate => {
        try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
      });
    return fallback || playerPath;
  } catch {
    return playerPath;
  }
}

// ─────────────────────────────
// POST /item/play-video
// Play video using configured video player
// ─────────────────────────────
router.post("/play-video", async (req, res) => {
  try {
    const { videoPath, videoPlayerPath } = req.body;

    if (!videoPath) {
      return res.json({ ok: false, error: 'Video path is required' });
    }

    if (!videoPlayerPath) {
      return res.json({ ok: false, error: 'Video player path is required' });
    }

    const { spawn } = require('child_process');
    const pathModule = require('path');

    const playerExecutable = resolveMacAppExecutable(videoPlayerPath);

    // Sanitize paths to prevent command injection
    // Resolve to absolute paths to ensure they're within allowed directories
    const sanitizedPlayerPath = pathModule.resolve(playerExecutable);

    // Additional security check: ensure paths start with expected directories
    const allowedPaths = [
      pathModule.resolve('.'), // Current working directory
      pathModule.resolve('./data'), // Data directory
      pathModule.resolve(require('os').homedir()) // Home directory
    ];

    // On Windows, add standard program installation directories
    if (process.platform === 'win32') {
      allowedPaths.push('C:\\Program Files');
      allowedPaths.push('C:\\Program Files (x86)');
      if (process.env.LOCALAPPDATA) {
        allowedPaths.push(process.env.LOCALAPPDATA);
      }
    }
    // On macOS, add /Applications, other mounted volumes and Homebrew paths
    if (process.platform === 'darwin') {
      allowedPaths.push('/Applications');
      allowedPaths.push('/Volumes');
      allowedPaths.push('/usr/local/bin');
      allowedPaths.push('/opt/homebrew/bin');
    }
    // On Linux, add standard binary paths
    if (process.platform === 'linux') {
      allowedPaths.push('/usr/bin');
      allowedPaths.push('/usr/local/bin');
      allowedPaths.push('/opt');
    }

    // For video player path, check if it looks like a full path (contains path separator)
    // Only validate paths that look like full paths, allow executables in PATH
    if (playerExecutable.includes(pathModule.sep)) {
      const isPathAllowed = (testPath, allowedList) => {
        return allowedList.some(allowed => testPath.startsWith(allowed + pathModule.sep) || testPath === allowed);
      };

      if (!isPathAllowed(sanitizedPlayerPath, allowedPaths)) {
        return res.json({ ok: false, error: 'Video player path is not in allowed directories' });
      }

      // Check if video player executable exists
      if (!fs.existsSync(sanitizedPlayerPath)) {
        return res.json({ ok: false, error: `Video player does not exist: ${sanitizedPlayerPath}` });
      }
      if (!fs.statSync(sanitizedPlayerPath).isFile()) {
        return res.json({ ok: false, error: `Video player path is not an executable file: ${sanitizedPlayerPath}` });
      }
      if (process.platform !== 'win32') {
        try {
          fs.accessSync(sanitizedPlayerPath, fs.constants.X_OK);
        } catch {
          return res.json({ ok: false, error: `Video player is not executable: ${sanitizedPlayerPath}` });
        }
      }
    }

    // For video path, we trust the path provided by our own server API
    // but still check if the file exists
    if (!fs.existsSync(videoPath)) {
      return res.json({ ok: false, error: `Video file does not exist: ${videoPath}` });
    }

    // Try to execute the video player
    // Use the original paths (not sanitized) to allow executables in PATH
    const child = spawn(playerExecutable, [videoPath], {
      detached: true,
      stdio: 'ignore',
      // Running as a service: needs the desktop session to open its window
      env: require('../core/serviceManager').desktopEnv()
    });

    // Spawn failures (ENOENT/EACCES) are async: without a listener they crash the server
    const spawnError = await new Promise(resolve => {
      child.once('spawn', () => resolve(null));
      child.once('error', err => resolve(err));
    });
    if (spawnError) {
      return res.json({ ok: false, error: `Failed to launch video player: ${spawnError.message}` });
    }

    // Unref to allow the main process to exit without waiting for the video player
    child.unref();

    res.json({ ok: true, message: 'Video player launched successfully' });

  } catch (err) {
    console.error('[PlayVideo] Error:', err);
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// POST /item/open-folder
// Open the movie folder in the OS file manager
// ─────────────────────────────
router.post("/open-folder", async (req, res) => {
  try {
    const { folderPath } = req.body;

    if (!folderPath) {
      return res.json({ ok: false, error: 'Folder path is required' });
    }

    const resolvedPath = path.resolve(folderPath);
    const cfg = loadConfig();

    // Only allow opening folders inside a configured library root
    if (!isInsideLibrary(cfg, resolvedPath)) {
      return res.json({ ok: false, error: 'Folder path is not inside the library path' });
    }

    if (!fs.existsSync(resolvedPath)) {
      return res.json({ ok: false, error: `Folder does not exist: ${resolvedPath}` });
    }

    const { spawn, execFile } = require('child_process');
    const env = require('../core/serviceManager').desktopEnv();
    const openWith = (command) => {
      const child = spawn(command, [resolvedPath], { detached: true, stdio: 'ignore', env });
      child.on('error', () => {});
      child.unref();
    };

    if (process.platform === 'win32') openWith('explorer');
    else if (process.platform === 'darwin') openWith('open');
    else {
      // Ask the desktop's file manager over D-Bus: it opens in the user's own
      // session, so it also works from a service, whose environment lacks the
      // desktop variables xdg-open relies on. xdg-open is the fallback.
      const uri = require('url').pathToFileURL(resolvedPath).href;
      execFile('dbus-send', ['--session', '--print-reply', '--dest=org.freedesktop.FileManager1',
        '/org/freedesktop/FileManager1', 'org.freedesktop.FileManager1.ShowFolders',
        `array:string:${uri}`, 'string:'], { env, timeout: 10000 }, (err) => {
        if (err) openWith('xdg-open');
      });
    }

    res.json({ ok: true, message: 'Folder opened successfully' });
  } catch (err) {
    console.error('[OpenFolder] Error:', err);
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// GET /item/scrape/video/:itemId
// Get the original video file path for a scrape item
// ─────────────────────────────
router.get("/scrape/video/:itemId", async (req, res) => {
  try {
    const itemId = req.params.itemId;
    const outputDir = require('../core/config').getScrapePath();
    const jsonPath = path.join(outputDir, `${itemId}.json`);

    if (!fs.existsSync(jsonPath)) {
      return res.json({ ok: false, error: `JSON file not found: ${jsonPath}` });
    }

    const jsonData = fs.readFileSync(jsonPath, "utf8");
    const originalJson = JSON.parse(jsonData);

    if (!originalJson.videoFile) {
      return res.json({ ok: false, error: 'videoFile not found in JSON' });
    }

    res.json({ ok: true, videoFile: originalJson.videoFile });

  } catch (err) {
    console.error('[GetScrapeVideo] Error:', err);
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// GET /item/library-cover/:folderId
// Serve cover image from library folder
// ─────────────────────────────
router.get("/library-cover/:folderId", async (req, res) => {
  try {
    const folderId = req.params.folderId;
    const folderPath = resolveLibraryFolder(loadConfig(), folderId);

    if (!folderPath) {
      return res.status(404).send('Folder not found');
    }

    // Look for cover image (same priority as localMediaMapper)
    const files = fs.readdirSync(folderPath);
    const imageExtensions = ['jpg', 'jpeg', 'png', 'webp', 'gif'];

    const findImage = (patterns) => {
      for (const pattern of patterns) {
        for (const file of files) {
          const lowerFile = file.toLowerCase();
          const ext = lowerFile.split('.').pop();
          if (!imageExtensions.includes(ext)) continue;

          if (pattern.includes('.')) {
            if (lowerFile === pattern) return file;
          } else {
            const regex = new RegExp(`^.*${pattern}\\.(${imageExtensions.join('|')})$`, 'i');
            if (regex.test(lowerFile)) return file;
          }
        }
      }
      return null;
    };

    const coverFile = findImage(['fanart']);

    if (!coverFile) {
      return res.status(404).send('Cover image not found');
    }

    const coverPath = path.join(folderPath, coverFile);
    res.sendFile(coverPath);

  } catch (err) {
    console.error('[LibraryCover] Error:', err);
    res.status(500).send(err.message);
  }
});

// ─────────────────────────────
// GET /item/videos/:folderId
// Get list of video files in a movie folder
// ─────────────────────────────
router.get("/videos/:folderId", async (req, res) => {
  try {
    const folderId = req.params.folderId;
    const folderPath = resolveLibraryFolder(loadConfig(), folderId);

    if (!folderPath) {
      return res.json({ ok: false, error: `Folder does not exist: ${folderId}` });
    }

    // Get all video files in the folder
    const videoExtensions = ['.mp4', '.avi', '.mkv', '.mov', '.wmv', '.flv', '.webm', '.m4v', '.mpg', '.mpeg', '.3gp', '.3g2', '.m2ts', '.ts', '.vob', '.iso'];
    const files = fs.readdirSync(folderPath);
    const videoFiles = files.filter(file => {
      const ext = path.extname(file).toLowerCase();
      return videoExtensions.includes(ext);
    }).map(file => path.join(folderPath, file));

    res.json({ ok: true, videos: videoFiles });

  } catch (err) {
    console.error('[GetVideos] Error:', err);
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// Helper: copy actor thumbs to a movie folder's .actors/ subfolder (Kodi layout)
// ─────────────────────────────
async function copyActorsToFolder(folderPath, actors) {
  const { getActorsCachePath } = require('../../scrapers/actors/cache-helper');
  const { scrapeLocal } = require('../../scrapers/actors/local/run');
  const { actorToNFO } = require('../../scrapers/actors/schema');
  const actorDb = require('../../scrapers/actors/actorDb');
  const { ACTORS_DIR, actorFileBase } = require('../core/kodiActors');
  const sharp = require('sharp');
  const actorsPath = getActorsCachePath();
  const destFolder = path.join(folderPath, ACTORS_DIR);

  if (!fs.existsSync(destFolder)) fs.mkdirSync(destFolder, { recursive: true });

  const extensions = ['webp', 'jpg', 'jpeg', 'png', 'gif'];
  const copied = [];
  const skipped = [];

  // Kodi only reads .jpg/.png from .actors: keep png as-is, jpeg -> .jpg,
  // anything else (webp, gif, ...) is converted to jpg. Removes stale photos
  // left over under a different extension. Returns the saved extension.
  const writePhoto = async (source, srcExt, fileBase) => {
    // Real format from the content: scraped photos are often WebP/PNG named .jpg
    const detected = require('../core/imageType').imageType(source);
    const raw = detected || String(srcExt || '').toLowerCase();
    const ext = raw === 'png' ? 'png' : 'jpg';
    const dest = path.join(destFolder, `${fileBase}.${ext}`);
    if (raw === 'png' || raw === 'jpg' || raw === 'jpeg') {
      if (Buffer.isBuffer(source)) fs.writeFileSync(dest, source);
      else fs.copyFileSync(source, dest);
    } else {
      await sharp(source).jpeg({ quality: 92 }).toFile(dest);
    }
    extensions.filter(e => e !== ext).forEach(e => {
      const stale = path.join(destFolder, `${fileBase}.${e}`);
      if (fs.existsSync(stale)) { try { fs.unlinkSync(stale); } catch (_) {} }
    });
    return ext;
  };

  for (const actor of actors) {
    if (!actor.name) continue;
    const fileBase = actorFileBase(actor.name);
    let found = false;
    let savedExt = null;

    // 1. Find actor via NFO scan (externalPath first, then data/actors) — used below
    // both as a photo source (fallback) and for the .nfo metadata written alongside it.
    const actorData = await scrapeLocal(actor.name).catch(() => null);
    const actorId = actorData && actorData.id;

    // 1a. Prefer the actor's own thumb when it already points into our internal cache
    // (e.g. a photo just uploaded/edited in the actor modal, not yet reflected in the
    // index's thumb_cache_file if this call races an upload). This is the freshest
    // possible source — what the user just picked — so it wins over 1b below.
    const ownCacheMatch = typeof actor.thumb === 'string' && actor.thumb.match(/^\/actors\/([^/\\]+)$/);
    if (ownCacheMatch) {
      const srcPath = path.join(actorsPath, ownCacheMatch[1]);
      if (fs.existsSync(srcPath)) {
        try {
          savedExt = await writePhoto(srcPath, path.extname(ownCacheMatch[1]).replace(/^\./, ''), fileBase);
          copied.push(actor.name);
          found = true;
        } catch (err) {
          console.error(`[copyActorsToFolder] Failed to copy photo for ${actor.name}:`, err.message);
        }
      }
    }

    if (!found && actorId) {
      // Resolve via the persistent index — internal cache is the single
      // source of truth (see resolvePhotoSource()). Also self-heals a stale
      // reference if the file no longer exists.
      const source = actorDb.resolvePhotoSource(actorId, { cachePath: actorsPath });
      if (source) {
        try {
          savedExt = await writePhoto(source.absolutePath, source.ext, fileBase);
          copied.push(actor.name);
          found = true;
        } catch (err) {
          console.error(`[copyActorsToFolder] Failed to copy photo for ${actor.name}:`, err.message);
        }
      }
    }

    // 2. Fallback: download from remote thumb URL
    // Use actorData.thumbUrl (original URL) if actor.thumb is a local path
    const thumbUrl = (actor.thumb && actor.thumb.startsWith('http'))
      ? actor.thumb
      : (actorData && actorData.thumbUrl && actorData.thumbUrl.startsWith('http') ? actorData.thumbUrl : null);

    if (!found && thumbUrl) {
      try {
        const imageUrl = new URL(thumbUrl);
        const protocol = imageUrl.protocol === 'https:' ? https : http;
        const imageBuffer = await new Promise((resolve, reject) => {
          const req2 = protocol.get(thumbUrl, { timeout: 15000 }, (response) => {
            if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
              const redirectUrl = new URL(response.headers.location, thumbUrl);
              const rp = redirectUrl.protocol === 'https:' ? https : http;
              const req3 = rp.get(redirectUrl.href, { timeout: 15000 }, (res2) => {
                const chunks = [];
                res2.on('data', c => chunks.push(c));
                res2.on('end', () => resolve(Buffer.concat(chunks)));
                res2.on('error', reject);
              });
              req3.on('error', reject);
              return;
            }
            const chunks = [];
            response.on('data', c => chunks.push(c));
            response.on('end', () => resolve(Buffer.concat(chunks)));
            response.on('error', reject);
          });
          req2.on('error', reject);
        });
        const ext = (path.extname(imageUrl.pathname) || '.jpg').replace(/^\./, '');
        savedExt = await writePhoto(imageBuffer, ext, fileBase);
        copied.push(actor.name);
        found = true;
      } catch (dlErr) {
        console.error(`[copyActorsToFolder] Failed to download thumb for ${actor.name}:`, dlErr.message);
      }
    }

    if (found && actorId) {
      actorDb.linkMovie(actorId, folderPath); // movie id = folder path (see LibraryReader)
    }

    // 3. Write full actor .nfo alongside the photo (javinizer-js internal format,
    // not Kodi-compliant, used by the "local" scraper to re-find actor details
    // from movie folders after a cache reset)
    if (found && actorData) {
      try {
        const nfoActor = savedExt ? { ...actorData, thumbLocal: `${fileBase}.${savedExt}` } : actorData;
        fs.writeFileSync(path.join(destFolder, `${fileBase}.nfo`), actorToNFO(nfoActor), 'utf-8');
      } catch (nfoErr) {
        console.error(`[copyActorsToFolder] Failed to write nfo for ${actor.name}:`, nfoErr.message);
      }
    }

    if (!found) skipped.push(actor.name);
  }

  // Remove orphans: anything not belonging to an actor of the current cast
  // (actors removed from the movie, renamed, files from other tools). Not a
  // wipe-and-recreate: a current actor whose copy failed above (e.g. a failed
  // download) keeps the photo/.nfo it already had here.
  const castNames = new Set(actors.filter(a => a.name).map(a => actorFileBase(a.name)));
  for (const entry of fs.readdirSync(destFolder, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const dot = entry.name.lastIndexOf('.');
    const baseName = dot === -1 ? entry.name : entry.name.slice(0, dot);
    if (castNames.has(baseName)) continue;
    try {
      fs.unlinkSync(path.join(destFolder, entry.name));
    } catch (err) {
      console.error(`[copyActorsToFolder] Failed to remove orphan ${entry.name}:`, err.message);
    }
  }

  return { copied, skipped };
}

// ─────────────────────────────
// GET /update/check
// Result of the version check run once at server startup (see index.js) —
// no per-request GitHub API call, just serves the cached result.
// ─────────────────────────────
router.get("/update/check", (req, res) => {
  res.json(updateManager.getCachedCheck());
});

// ─────────────────────────────
// GET /update/version
// Current installed version, straight from package.json — unlike
// /update/check this never depends on the GitHub API being reachable, so
// the About page can always show it.
// ─────────────────────────────
router.get("/update/version", (req, res) => {
  res.json({ version: require('../../package.json').version });
});

// ─────────────────────────────
// POST /update/apply
// Kicks off the standalone updater (bin/apply-update.js) and exits this
// process shortly after responding, so the updater can swap files/restart.
// ─────────────────────────────
router.post("/update/apply", (req, res) => {
  try {
    const { tag, version } = req.body;
    if (!tag || !version) {
      return res.json({ ok: false, error: "tag and version required" });
    }

    updateManager.startUpdateProcess({ tag, version });
    res.json({ ok: true });

    setTimeout(() => process.exit(0), 500);
  } catch (err) {
    console.error("[update/apply] Error:", err.message);
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// GET /update/status
// Polled by the WebUI after POST /update/apply — the server restarts mid-
// update, so progress is read from a status file rather than a held request.
// ─────────────────────────────
router.get("/update/status", (req, res) => {
  res.json(updateManager.readUpdateStatus());
});

// ─────────────────────────────
// POST /actors/copy-to-movie
// Copy actor thumbnails to the movie folder's actors/ subfolder
// ─────────────────────────────
router.post("/actors/copy-to-movie", async (req, res) => {
  try {
    const { folderId, actors } = req.body;

    if (!folderId || !actors || !Array.isArray(actors)) {
      return res.json({ ok: false, error: 'folderId and actors array required' });
    }

    const folderPath = resolveLibraryFolder(loadConfig(), folderId);
    if (!folderPath) {
      return res.json({ ok: false, error: `Movie folder does not exist: ${folderId}` });
    }

    const { copied, skipped } = await copyActorsToFolder(folderPath, actors);
    res.json({ ok: true, copied, skipped });
  } catch (err) {
    console.error('[actors/copy-to-movie] Error:', err);
    res.json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────
// POST /kodi-enabled {enabled} — the config page's switch, saved on its own
// so the download button can appear right away (only this field changes)
// ─────────────────────────────
router.post("/kodi-enabled", (req, res) => {
  try {
    if (typeof req.body.enabled !== 'boolean') return res.json(fail('enabled must be a boolean'));
    const cfg = loadConfig();
    cfg.kodi = { ...(cfg.kodi || {}), enabled: req.body.enabled };
    saveConfig(cfg);
    if (cfg.kodi.enabled) require('../core/kodiAddonZip').buildKodiAddonZip();
    res.json({ ok: true, enabled: cfg.kodi.enabled });
  } catch (err) {
    res.json(fail(err.message));
  }
});

// ─────────────────────────────
// Run as a service (src/core/serviceManager.js): state read from the OS,
// not stored in config.json
// ─────────────────────────────
router.get("/service-status", (req, res) => {
  try {
    res.json({ ok: true, ...require('../core/serviceManager').getStatus() });
  } catch (err) {
    res.json(fail(err.message));
  }
});

router.post("/service-enabled", (req, res) => {
  try {
    if (typeof req.body.enabled !== 'boolean') return res.json(fail('enabled must be a boolean'));
    const serviceManager = require('../core/serviceManager');
    const status = req.body.enabled ? serviceManager.install() : serviceManager.uninstall();
    res.json({ ok: true, ...status });
  } catch (err) {
    res.json(fail(err.stderr ? String(err.stderr).trim() || err.message : err.message));
  }
});

// Restarts the server through the service (it was started by hand): exits
// after responding, a detached helper starts the service once the port is free
router.post("/service-restart", (req, res) => {
  try {
    const serviceManager = require('../core/serviceManager');
    const status = serviceManager.getStatus();
    if (!status.installed) return res.json(fail('Service is not installed'));
    if (status.running) return res.json(fail('Already running as a service'));
    serviceManager.handOverToService();
    res.json({ ok: true });
    setTimeout(() => process.exit(0), 500);
  } catch (err) {
    res.json(fail(err.message));
  }
});

// ─────────────────────────────
// GET /kodi-addon.zip — the Kodi add-on, when enabled in the config
// ─────────────────────────────
router.get("/kodi-addon.zip", (req, res) => {
  const cfg = loadConfig();
  if (!(cfg.kodi && cfg.kodi.enabled)) return res.status(403).send('Kodi add-on is disabled');
  try {
    const { buildKodiAddonZip, ZIP_PATH } = require('../core/kodiAddonZip');
    if (!fs.existsSync(ZIP_PATH)) buildKodiAddonZip();
    res.download(ZIP_PATH, path.basename(ZIP_PATH));
  } catch (err) {
    res.status(500).send(err.message);
  }
});

// ─────────────────────────────
// GET /kodi-path-preview — playback path Kodi would get for each library
// root (manual pathMap or Samba auto-detection), shown in the config page
// ─────────────────────────────
router.get("/kodi-path-preview", (req, res) => {
  try {
    const { resolveKodiPath, hostFromRequest } = require('../core/kodiPaths');
    const cfg = loadConfig();
    const host = hostFromRequest(req);
    const roots = getLibraryPaths(cfg).map(root => ({ root, ...(resolveKodiPath(root, cfg, host) || { path: null, source: null }) }));
    res.json({ ok: true, roots });
  } catch (err) {
    res.json(fail(err.message));
  }
});

// Read-only library access for the Kodi API (src/server/kodiRoutes.js)
router.libraryApi = {
  libraryReader,
  ensureSearchIndex,
  isSearchIndexStale,
  matchSearchIndex,
  getSearchIndexProgress: () => ({ ..._searchIndexProgress }),
  getNfoData: id => (_nfoDataById ? _nfoDataById.get(id) : undefined)
};

module.exports = router;
