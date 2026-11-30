#!/usr/bin/env node

/**
 * ActorScraperManager
 *
 * Manages actor scraping from multiple sources with intelligent merging.
 * - Executes enabled actor scrapers sequentially
 * - Merges results based on priority rules
 * - Caches actors locally in data/actors/
 * - Finds actors by scanning NFO files (no index)
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { normalizeActorName, actorToNFO, nfoToActor, isPartialBirthdate } = require('../../scrapers/actors/schema');
const { getActorsCachePath, findLocalPhoto, SCRAPED_PHOTO_PREFIX } = require('../../scrapers/actors/cache-helper');
const actorDb = require('../../scrapers/actors/actorDb');
const { loadConfig, getScrapePath } = require('./config');

// ─────────────────────────────
// Local Storage
// ─────────────────────────────


/**
 * Save actor data to local storage (.nfo format)
 *
 * @param {object} actor - Actor data
 */
function saveActorLocal(actor, options = {}) {
  const actorsPath = getActorsCachePath();

  // Ensure actors directory exists
  if (!fs.existsSync(actorsPath)) {
    fs.mkdirSync(actorsPath, { recursive: true });
  }

  const actorNfoPath = path.join(actorsPath, `${actor.id}.nfo`);

  // Update metadata
  actor.meta = actor.meta || {};
  actor.meta.lastUpdate = new Date().toISOString();

  // Resolve thumb URL before saving
  actor.thumb = resolveActorThumb(actor);

  // Only a real cache filename (not a temp/upload staging name) should be
  // remembered as this actor's cache photo reference in the index.
  const isStagingName = actor.thumbLocal && (actor.thumbLocal.startsWith('upload_') || actor.thumbLocal.startsWith('temp_'));
  const forDb = isStagingName ? { ...actor, thumbLocal: '' } : actor;

  // Upsert into the persistent index, then write the NFO from the merged
  // canonical row (not the raw incoming object) so a partial save never
  // regresses fields the index already knew from a previous scrape/edit —
  // except the thumb fields, which always reflect this save's own
  // resolution (it may be a staging reference not yet promoted to cache).
  const merged = actorDb.upsertActor(forDb, { source: (actor.meta.sources || [])[0], replaceNames: options.replaceNames }) || actor;
  const toWrite = {
    ...merged,
    thumbUrl: actor.thumbUrl || merged.thumbUrl,
    thumbLocal: actor.thumbLocal || merged.thumbLocal,
    thumb: actor.thumb || merged.thumb
  };

  try {
    // Convert to NFO format and save
    const nfoContent = actorToNFO(toWrite);
    fs.writeFileSync(actorNfoPath, nfoContent, 'utf-8');
    console.log(`[ActorScraperManager] Saved actor NFO: ${actor.id}.nfo`);

  } catch (error) {
    console.error(`[ActorScraperManager] Failed to save actor ${actor.id}:`, error.message);
  }
}

// ─────────────────────────────
// Scraped Photo Staging
// ─────────────────────────────

const isScrapedPhoto = f => typeof f === 'string' && f.startsWith(SCRAPED_PHOTO_PREFIX);

/**
 * Move the scraper photo chosen for this actor from its staging name (see
 * scrapedPhotoName()) to "{actor.id}.{ext}", replacing any previous photo
 * of this actor under another extension. Mutates actor in place.
 */
function promoteScrapedPhoto(actor) {
  if (!isScrapedPhoto(actor.thumbLocal)) return;
  const cachePath = getActorsCachePath();
  const src = path.join(cachePath, actor.thumbLocal);
  if (!fs.existsSync(src)) { actor.thumbLocal = ''; return; }

  const ext = path.extname(actor.thumbLocal);
  // The previous photo may not be named "{id}.{ext}" (e.g. after a merge)
  const previous = (actorDb.getActor(actor.id) || {}).thumbLocal;
  const oldFiles = ['.webp', '.jpg', '.jpeg', '.png', '.gif'].map(e => `${actor.id}${e}`);
  if (previous && !isScrapedPhoto(previous)) oldFiles.push(previous);
  oldFiles.forEach(f => {
    const old = path.join(cachePath, f);
    if (fs.existsSync(old)) fs.unlinkSync(old);
  });
  fs.renameSync(src, path.join(cachePath, `${actor.id}${ext}`));
  actor.thumbLocal = `${actor.id}${ext}`;
  actor.thumb = `/actors/${actor.thumbLocal}`;
}

/**
 * Converts a scraper's staging photo to a real .jpg (scrapers save whatever
 * the site serves, often WebP/PNG, under the URL's extension). Mutates result.
 */
async function normalizeScrapedPhoto(result) {
  if (!result || !isScrapedPhoto(result.thumbLocal)) return;
  const cachePath = getActorsCachePath();
  const src = path.join(cachePath, result.thumbLocal);
  if (!fs.existsSync(src)) return;
  const jpgName = result.thumbLocal.replace(/\.[^.]+$/, '') + '.jpg';
  const { imageType, writeJpegFile } = require('./imageType');
  if (jpgName === result.thumbLocal && imageType(src) === 'jpeg') return;
  try {
    await writeJpegFile(src, path.join(cachePath, jpgName));
    if (jpgName !== result.thumbLocal) fs.unlinkSync(src);
    result.thumbLocal = jpgName;
  } catch (err) {
    console.error(`[ActorScraperManager] Could not convert ${result.thumbLocal} to jpg: ${err.message}`);
  }
}

/**
 * Delete staging photos older than 10 minutes: left behind by a scraper
 * that finished after its timeout, when nobody was waiting for its result.
 */
function sweepStaleScrapedPhotos() {
  const cachePath = getActorsCachePath();
  if (!fs.existsSync(cachePath)) return;
  const cutoff = Date.now() - 10 * 60 * 1000;
  fs.readdirSync(cachePath).filter(isScrapedPhoto).forEach(f => {
    const p = path.join(cachePath, f);
    try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch (_) {}
  });
}

/**
 * Delete the staging photos of scraper results that weren't promoted.
 */
function discardScrapedPhotos(results) {
  results.forEach(r => {
    if (!r || !isScrapedPhoto(r.thumbLocal)) return;
    const p = path.join(getActorsCachePath(), r.thumbLocal);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  });
}

// ─────────────────────────────
// Scraper Execution
// ─────────────────────────────

/**
 * Execute a single actor scraper
 *
 * @param {string} scraperName - Name of the scraper
 * @param {string} actorName - Actor name to scrape
 * @returns {Promise<object|null>} - Scraped actor data or null
 */
function executeActorScraper(scraperName, actorName, nameVariants = []) {
  return new Promise(async (resolve) => {
    const scraperPath = path.join(__dirname, '../../scrapers/actors', scraperName, 'run.js');

    if (!fs.existsSync(scraperPath)) {
      console.error(`[ActorScraperManager] Scraper not found: ${scraperPath}`);
      resolve(null);
      return;
    }

    try {
      const scraperModule = require(scraperPath);

      const fn = (scraperModule && (scraperModule.scrapeLocal || scraperModule.scrapeJavDB || scraperModule.scrapeActor || scraperModule.scrape))
        ? (scraperModule.scrapeLocal || scraperModule.scrapeJavDB || scraperModule.scrapeActor || scraperModule.scrape)
        : null;

      if (typeof fn === 'function') {
        // Per-name timeout: a single global budget let a slow scraper (e.g.
        // javdb via browser) burn it on the first couple of names, so the
        // alias variants further down the list were never tried at all.
        const timeoutMs = 30000;
        const withTimeout = p => Promise.race([p, new Promise(res => setTimeout(() => res(null), timeoutMs))]);

        // Build unique list: original + inverted + all variants + their inverted forms
        const invert = n => { const p = n.trim().split(/\s+/); return p.length === 2 ? `${p[1]} ${p[0]}` : n; };
        const seen = new Set();
        const allNames = [actorName, invert(actorName), ...nameVariants]
          .flatMap(n => [n, invert(n)])
          .filter(n => { if (!n || seen.has(n.toLowerCase())) return false; seen.add(n.toLowerCase()); return true; });

        let final = null;
        for (const name of allNames) {
          try {
            console.log(`[ActorScraperManager] Executing scraper in-process: ${scraperName} for ${name}`);
            const result = await withTimeout(Promise.resolve(fn(name)));
            if (result) { final = result; break; }
          } catch (err) {
            console.error(`[ActorScraperManager] Scraper ${scraperName} threw for "${name}":`, err.message);
          }
        }

        if (final === null) {
          console.error(`[ActorScraperManager] Scraper ${scraperName} returned null for all ${allNames.length} name(s)`);
        } else {
          await normalizeScrapedPhoto(final);
          console.log(`[ActorScraperManager] Scraper ${scraperName} completed successfully (in-process)`);
        }

        resolve(final);
        return;
      }
    } catch (error) {
      console.error(`[ActorScraperManager] Failed to execute scraper ${scraperName}:`, error.message);
      resolve(null);
    }
  });
}

// ─────────────────────────────
// Thumb URL Resolution
// ─────────────────────────────

/**
 * Resolve the best thumb URL for an actor based on available data
 *
 * Priority:
 * 1. Original URL from scraper (thumbUrl) - always works, filesystem-independent
 * 2. Uploaded local files (thumbLocal starting with upload_) - use /media/ endpoint
 * 3. Absolute path (if actorsPath configured and file exists)
 * 4. Relative path /actors/filename - for WebUI compatibility
 *
 * @param {object} actorData - Actor data object
 * @returns {string} - Best thumb URL to use
 */
function resolveActorThumb(actorData) {
  // Priority 1: local temp/uploaded file
  if (actorData.thumbLocal && (actorData.thumbLocal.startsWith('upload_') || actorData.thumbLocal.startsWith('temp_'))) {
    return `/media/${actorData.thumbLocal}`;
  }

  // Priority 2: local saved file — always prefer over online URL
  if (actorData.thumbLocal) {
    const cachePath = getActorsCachePath();
    if (fs.existsSync(path.join(cachePath, actorData.thumbLocal))) {
      return `/actors/${actorData.thumbLocal}`;
    }

    // Named file is missing (e.g. extension changed after a re-upload) —
    // self-heal by looking for any current file for this actor id before
    // giving up and falling back to the remote URL.
    const found = findLocalPhoto(cachePath, actorData.id);
    if (found) {
      actorData.thumbLocal = found;
      return `/actors/${found}`;
    }
  }

  // Priority 3: online URL (thumbUrl or thumb)
  if (actorData.thumbUrl && actorData.thumbUrl.startsWith('http')) {
    return actorData.thumbUrl;
  }

  if (actorData.thumb && actorData.thumb.startsWith('http')) {
    return actorData.thumb;
  }

  return '';
}

// ─────────────────────────────
// Data Merging
// ─────────────────────────────

/**
 * Check if actor data is complete (all fields populated)
 *
 * @param {object} actor - Actor data
 * @returns {boolean} - True if complete
 */
function isActorComplete(actor) {
  // Check ALL fields - if any field is empty, we should scrape online to fill it
  const fieldsToCheck = ['name', 'altName', 'birthdate', 'height', 'bust', 'waist', 'hips', 'thumb'];

  const emptyFields = [];
  const isComplete = fieldsToCheck.every(field => {
    const value = actor[field];
    let isEmpty = false;

    if (field === 'thumb') {
      isEmpty = !hasRealPhoto(actor);
    } else if (field === 'birthdate') {
      isEmpty = !value || isPartialBirthdate(value);
    } else if (typeof value === 'string') {
      isEmpty = value === '';
    } else if (typeof value === 'number') {
      isEmpty = value <= 0;
    } else {
      isEmpty = value === null || value === undefined;
    }

    if (isEmpty) {
      emptyFields.push(field);
    }

    return !isEmpty;
  });

  if (!isComplete) {
    console.log(`[ActorScraperManager] Actor incomplete. Missing fields: ${emptyFields.join(', ')}`);
  }

  return isComplete;
}

/**
 * Check if actor data is complete enough to trust the local cache as-is,
 * i.e. skip online scrapers. A local record can be just a name (e.g. saved
 * as a bare reference by copyActorsToFolder) with no image at all, in which
 * case it's not useful and online scrapers should still run.
 *
 * @param {object} actor - Actor data
 * @returns {boolean} - True if the actor has at least a name and an image
 */
function hasNameAndImage(actor) {
  return !!(actor && actor.name && hasRealPhoto(actor));
}

/**
 * True if the actor has a photo that isn't a known "no photo" placeholder.
 */
function hasRealPhoto(actor) {
  const { isPlaceholderPhotoUrl } = require('../../scrapers/actors/schema');
  return [actor.thumb, actor.thumbUrl, actor.thumbLocal].some(v => v && !isPlaceholderPhotoUrl(v));
}


/**
 * Merge actor data from multiple scrapers
 * Uses intelligent priority-based merging
 *
 * @param {string} actorName - Actor name
 * @param {object[]} scraperResults - Array of {scraperName, data} objects
 * @param {string[]} scraperPriority - Ordered list of scraper names
 * @returns {object} - Merged actor data
 */
function mergeActorData(actorName, scraperResults, scraperPriority) {
  const { createEmptyActor, dedupeAltNames } = require('../../scrapers/actors/schema');

  // Start with empty actor structure
  const merged = createEmptyActor(actorName);
  const sources = [];

  // Get all unique fields from all scrapers
  const allFields = new Set();
  scraperResults.forEach(({ data }) => {
    if (data) {
      Object.keys(data).forEach(field => {
        if (field !== 'meta') {
          allFields.add(field);
        }
      });
    }
  });

  // For each field, select value based on priority
  allFields.forEach(fieldName => {
    // Skip id (already set)
    if (fieldName === 'id') return;

    // Special handling for otherNames (merge all unique values)
    if (fieldName === 'otherNames') {
      const allNames = new Set();
      scraperResults.forEach(({ data }) => {
        if (data && data.otherNames && Array.isArray(data.otherNames)) {
          data.otherNames.forEach(name => allNames.add(name));
        }
      });
      if (allNames.size > 0) {
        merged.otherNames = Array.from(allNames);
      }
      return;
    }

    // Birthdate: a full date from any scraper beats a year-only one
    // (javguru), whatever the priority order.
    if (fieldName === 'birthdate') {
      const ordered = scraperPriority
        .map(name => scraperResults.find(r => r.scraperName === name && r.data && r.data.birthdate))
        .filter(Boolean);
      const best = ordered.find(r => !isPartialBirthdate(r.data.birthdate)) || ordered[0];
      if (best) {
        merged.birthdate = best.data.birthdate;
        if (!sources.includes(best.scraperName)) sources.push(best.scraperName);
      }
      return;
    }

    // For other fields, use priority order
    for (const scraperName of scraperPriority) {
      const scraperResult = scraperResults.find(r => r.scraperName === scraperName && r.data);

      if (scraperResult && scraperResult.data[fieldName] !== undefined) {
        const value = scraperResult.data[fieldName];

        // Check if value is non-empty
        const isEmpty = value === null ||
          value === '' ||
          value === 0 ||
          (Array.isArray(value) && value.length === 0);

        if (!isEmpty) {
          merged[fieldName] = value;

          // Track which scraper provided this field
          if (!sources.includes(scraperName)) {
            sources.push(scraperName);
          }

          break; // Found non-empty value, stop looking
        }
      }
    }
  });

  // Set metadata
  merged.meta.sources = sources;
  merged.meta.lastUpdate = new Date().toISOString();

  // A different scraper (or a differently-cased/spaced romanization of the
  // same name) can land the primary name itself in altName/otherNames —
  // strip it back out, since name/altName are picked independently above.
  if (merged.altName) {
    merged.altName = dedupeAltNames(merged.name, merged.altName.split(',').map(s => s.trim())).join(', ');
  }
  if (merged.otherNames) {
    merged.otherNames = dedupeAltNames(merged.name, merged.otherNames);
  }

  return merged;
}


/**
 * Extract all name variants from scraper results collected so far.
 * Used to pass alt names to subsequent scrapers.
 */
function extractNameVariants(scraperResults) {
  const variants = new Set();
  for (const { data } of scraperResults) {
    if (!data) continue;
    if (data.name) variants.add(data.name);
    if (data.altName) {
      data.altName.split(',').map(s => s.trim()).filter(Boolean).forEach(n => variants.add(n));
    }
    if (data.otherNames && Array.isArray(data.otherNames)) {
      data.otherNames.forEach(n => n && variants.add(n));
    }
  }
  return Array.from(variants);
}

// ─────────────────────────────
// Main Scraping Function
// ─────────────────────────────

/**
 * Core scraping function — runs enabled scrapers sequentially and merges results.
 * @param {string} actorName
 * @param {string[]} enabledScrapers
 * @param {string} actorId
 * @param {EventEmitter|null} emitter
 */
async function runScrapers(actorName, enabledScrapers, actorId, emitter, initialVariants = []) {
  if (emitter) emitter.emit('progress', { message: `  📂 Scrapers: ${enabledScrapers.join(', ')}` });

  const scraperResults = [];
  sweepStaleScrapedPhotos();

  for (const scraperName of enabledScrapers) {
    if (emitter) emitter.emit('progress', { message: `[${scraperName}] Searching for: ${actorName}` });

    const variants = [...new Set([...initialVariants, ...extractNameVariants(scraperResults)])];
    const result = await executeActorScraper(scraperName, actorName, variants);

    if (result) {
      scraperResults.push({ scraperName, data: result });
      console.log(`[ActorScraperManager] Scraper ${scraperName} completed successfully`);
      if (emitter) emitter.emit('progress', { message: `[${scraperName}] ✓ Data found` });

      // Local scraper found data — only trust it and skip online scrapers if
      // it has at least a name and an image; a bare name-only record (e.g.
      // saved as a reference by copyActorsToFolder) isn't useful on its own
      // (this loop is only reached when forceOverwrite is false;
      // scrapeActorExcludingLocal() handles the forceOverwrite=true path
      // and never puts 'local' in enabledScrapers to begin with).
      if (scraperName === 'local' && hasNameAndImage(result)) {
        console.log('[ActorScraperManager] Found locally, skipping online scrapers');
        if (emitter) emitter.emit('progress', { message: `  ✓ Found locally, skipping online scrapers` });
        break;
      }

      const tempMerged = mergeActorData(actorName, scraperResults, enabledScrapers);
      if (isActorComplete(tempMerged)) {
        console.log('[ActorScraperManager] All fields populated, stopping scraping');
        if (emitter) emitter.emit('progress', { message: `  ✓ All fields complete, stopping` });
        break;
      }
    } else {
      if (emitter) emitter.emit('progress', { message: `[${scraperName}] ✗ Not found` });
    }
  }

  if (scraperResults.length === 0) {
    console.error('[ActorScraperManager] No data found for actor');
    return null;
  }

  const merged = mergeActorData(actorName, scraperResults, enabledScrapers);

  // Always trust the caller-resolved actorId, never a scraper's own id.
  // Every scraper computes its own `.id` via createEmptyActor() as a fresh
  // normalizeActorName(theNameItReturned) — a same-actor name formatted
  // slightly differently by a remote source (spacing, romanization, word
  // order) normalizes to a different id than the one already established
  // locally. actorId was already resolved against the local index (or, for
  // forceOverwrite, re-derived the same way) before scraping started, so
  // it's the only id here that's actually anchored to an existing record —
  // trusting a scraper's id instead used to silently create a duplicate
  // actor record whenever a remote scraper's name formatting didn't match.
  merged.id = actorId;
  promoteScrapedPhoto(merged);
  discardScrapedPhotos(scraperResults.map(r => r.data));

  // Fold in any name variant we tried (local index + caller-supplied hints, e.g.
  // a movie's own alt name for this actor) that isn't already captured by
  // name/altName/otherNames, so a future lookup by that variant resolves
  // instantly instead of repeating this same scrape.
  // actorName itself too: when a scraper matched via an alias and returned a
  // different primary, the name this movie actually uses would otherwise be lost.
  foldNameVariants(merged, [actorName, ...initialVariants]);

  console.log(`[ActorScraperManager] Using actor ID: ${merged.id}`);
  saveActorLocal(merged);
  return merged;
}

/**
 * Add any variant not already captured by name/altName/otherNames into
 * otherNames, mutating actor in place. Also self-heals an already-corrupted
 * altName/otherNames that contains the primary name itself (see
 * mergeActorData's dedupeAltNames call — this catches records that were
 * merged before that fix, or corrupted some other way). Returns true if
 * something changed.
 */
function foldNameVariants(actor, variants) {
  if (!actor) return false;
  const { dedupeAltNames } = require('../../scrapers/actors/schema');
  let changed = false;

  if (actor.altName) {
    const cleaned = dedupeAltNames(actor.name, actor.altName.split(',').map(s => s.trim())).join(', ');
    if (cleaned !== actor.altName) { actor.altName = cleaned; changed = true; }
  }
  if (actor.otherNames && actor.otherNames.length > 0) {
    const cleaned = dedupeAltNames(actor.name, actor.otherNames);
    if (cleaned.length !== actor.otherNames.length) { actor.otherNames = cleaned; changed = true; }
  }

  if (!variants || variants.length === 0) return changed;
  const known = new Set([
    (actor.name || '').toLowerCase(),
    ...(actor.altName || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    ...(actor.otherNames || []).map(n => n.toLowerCase())
  ]);
  const fresh = variants.filter(v => v && !known.has(v.toLowerCase()));
  if (fresh.length > 0) {
    actor.otherNames = [...(actor.otherNames || []), ...fresh];
    changed = true;
  }
  return changed;
}

/**
 * Movie actor's alt names enriched with the local NFO: the NFO's name (when
 * it differs, e.g. the kanji one) and alt names join the movie's own aliases,
 * so the Japanese name from the movie scraper isn't replaced away.
 */
function enrichedAltName(actor, actorData) {
  const { dedupeAltNames } = require('../../scrapers/actors/schema');
  return dedupeAltNames(actor.name, [
    ...splitNameHints(actor.altName),
    actorData.name,
    ...splitNameHints(actorData.altName)
  ]).join(', ');
}

/**
 * Split a raw altName-style string ("中條美華, Nakajo Mika") into trimmed candidates.
 */
function splitNameHints(altNameHints) {
  if (!altNameHints) return [];
  const raw = Array.isArray(altNameHints) ? altNameHints.join(',') : altNameHints;
  return raw.split(',').map(s => s.trim()).filter(Boolean);
}

function knownNamesLower(actor) {
  return new Set([
    actor.name,
    ...(actor.altName || '').split(','),
    ...(actor.otherNames || [])
  ].map(n => (n || '').trim().toLowerCase()).filter(Boolean));
}

/**
 * Online actor scrapers allowed to be asked again for an actor's missing
 * fields: those never asked, or asked more than missingFieldsRetryDays ago
 * (default 30). Each scraper has its own date, so a newly enabled one is
 * tried right away.
 *
 * @param {string} actorId
 * @returns {string[]}
 */
function missingFieldScrapersDue(actorId) {
  const config = loadConfig();
  const scrapers = (config.scrapers?.actors?.scrapers || ['javdb']).filter(s => s !== 'local');
  const days = Number(config.scrapers?.actors?.missingFieldsRetryDays ?? 30);
  if (!actorId || !(days > 0)) return scrapers;

  const checks = actorDb.getMissingChecks(actorId);
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  return scrapers.filter(name => !checks[name] || Date.parse(checks[name]) < cutoff);
}

/**
 * Fill only the still-empty physical fields of an already-local actor from
 * online scrapers, trying every known name. Never overwrites existing data
 * or the photo; a result is ignored unless it shares at least one name
 * with the actor (guards against a homonym match). Saves the actor.
 */
async function fillMissingFromOnline(actor, emitter = null) {
  const scrapers = missingFieldScrapersDue(actor.id);
  const variants = extractNameVariants([{ scraperName: 'local', data: actor }]);
  const FILLABLE = ['birthdate', 'height', 'bust', 'waist', 'hips'];
  const isEmpty = v => v === undefined || v === null || v === '' || (typeof v === 'number' && v <= 0);
  // A year-only birthdate still wants a full date, but only a full one may replace it.
  const needsFill = (f, v) => isEmpty(v) || (f === 'birthdate' && isPartialBirthdate(v));
  const canFill = (f, current, incoming) => !isEmpty(incoming) && (isEmpty(current) || !needsFill(f, incoming));

  if (emitter) emitter.emit('progress', { message: `[Actor Scrape] New names for ${actor.name}, searching online for missing fields` });
  sweepStaleScrapedPhotos();

  for (const scraperName of scrapers) {
    if (!FILLABLE.some(f => needsFill(f, actor[f]))) break;

    const result = await executeActorScraper(scraperName, actor.name, variants);
    if (actor.id) actorDb.markMissingChecked(actor.id, scraperName);
    if (!result) continue;
    // Only fields are filled here, never the photo
    discardScrapedPhotos([result]);

    const known = knownNamesLower(actor);
    const resultNames = [...knownNamesLower(result)];
    if (!resultNames.some(n => known.has(n))) {
      console.log(`[ActorScraperManager] ${scraperName} result "${result.name}" shares no name with ${actor.id}, ignored`);
      continue;
    }

    FILLABLE.forEach(f => { if (needsFill(f, actor[f]) && canFill(f, actor[f], result[f])) actor[f] = result[f]; });
    foldNameVariants(actor, [result.name, ...splitNameHints(result.altName), ...(result.otherNames || [])]);
    actor.meta = { ...(actor.meta || {}), sources: [scraperName] };
    if (emitter) emitter.emit('progress', { message: `[${scraperName}] ✓ Missing fields filled for ${actor.name}` });
  }

  saveActorLocal(actor);
}

/**
 * An actor already known locally (with photo) was just seen again, e.g. in
 * a movie's cast: record the name the movie uses plus any alias hints.
 * If that brought in names never tried before and the actor still has
 * empty fields, search online with all names to fill them (only the
 * scrapers whose retry period has passed).
 */
async function syncLocalActor(actor, actorName, hints, emitter = null) {
  const before = knownNamesLower(actor);
  const changed = foldNameVariants(actor, [actorName, ...hints]);
  const addedNames = [...knownNamesLower(actor)].some(n => !before.has(n));

  if (addedNames && !isActorComplete(actor) && missingFieldScrapersDue(actor.id).length > 0) {
    await fillMissingFromOnline(actor, emitter);
  } else if (changed) {
    saveActorLocal(actor);
  }
}

/**
 * Ensure an actor is scraped/cached, given extra name-variant hints (e.g.
 * aliases a movie's own scraper surfaced for this actor, like javlibrary-fs's
 * "(Kujou Shizuku)" cast aliases). Mirrors getActor()'s local-first logic,
 * but also accepts an emitter for progress events and — critically — folds
 * fresh hints into an already-cached record instead of discarding them, so
 * alt names discovered from a later movie still reach the actor.
 *
 * @returns {Promise<{actorData: object|null, cached: boolean}>}
 */
async function ensureActorCached(actorName, altNameHints, emitter = null) {
  const { isPlaceholderActorName, splitParenAliases } = require('../../scrapers/actors/schema');
  if (isPlaceholderActorName(actorName)) return { actorData: null, cached: false };

  // "Alice (Suzuki Arisu)": use the base name, the bracketed parts are aliases.
  const split = splitParenAliases(actorName);
  actorName = split.name;
  const hints = [...new Set([...splitNameHints(altNameHints), ...split.aliases])];
  const { scrapeLocal } = require('../../scrapers/actors/local/run');
  const localData = await scrapeLocal(actorName, hints).catch(() => null);

  if (localData && !localData.error && hasNameAndImage(localData)) {
    await syncLocalActor(localData, actorName, hints, emitter);
    return { actorData: localData, cached: true };
  }

  const actorData = await scrapeActor(actorName, emitter, hints);
  return { actorData, cached: false };
}

/**
 * Scrape actor using all enabled scrapers.
 * @param {string[]|string} altNameHints - Extra name candidates (e.g. user-supplied alt name)
 *   to try against online scrapers, on top of whatever local data resolves to.
 */
async function scrapeActor(actorName, emitter = null, altNameHints = []) {
  const config = loadConfig();
  if (!(config.scrapers && config.scrapers.actors && config.scrapers.actors.enabled !== false)) {
    console.error('[ActorScraperManager] Actor scraping is disabled in config');
    return null;
  }

  const enabledScrapers = config.scrapers?.actors?.scrapers || ['javdb'];
  console.log(`[ActorScraperManager] Scraping actor: ${actorName}, scrapers: ${enabledScrapers.join(', ')}`);

  // Pre-load all known name variants from local storage so every scraper can try them
  const { scrapeLocal } = require('../../scrapers/actors/local/run');
  const localData = await scrapeLocal(actorName, altNameHints).catch(() => null);
  const actorId = (localData && localData.id) ? localData.id : normalizeActorName(actorName);
  const localVariants = localData ? extractNameVariants([{ scraperName: 'local', data: localData }]) : [];
  const initialVariants = [...new Set([...localVariants, ...splitNameHints(altNameHints)])];

  return runScrapers(actorName, enabledScrapers, actorId, emitter, initialVariants);
}

/**
 * Scrape actor excluding 'local' scraper (used when forceOverwrite=true).
 * Still reads name variants from the local (data/actors) index to help remote scrapers find the actor.
 * @param {string[]|string} altNameHints - Extra name candidates (e.g. user-supplied alt name)
 * @param {string|null} knownId - The id this actor entry is already known
 *   under, if any (e.g. the id the caller's own actor card was opened
 *   with) — used as-is when valid. forceOverwrite means the user doesn't
 *   trust local data for this name (it may have been recorded, even by
 *   mistake, as an alt of a completely different actor), so a fresh
 *   name-based local lookup is never used to assign an id here — only an
 *   id the caller already independently vouches for, or else a brand new
 *   one, same as an actor genuinely never seen before.
 */
async function scrapeActorExcludingLocal(actorName, emitter = null, altNameHints = [], knownId = null) {
  const config = loadConfig();
  if (!(config.scrapers && config.scrapers.actors && config.scrapers.actors.enabled !== false)) {
    console.error('[ActorScraperManager] Actor scraping is disabled in config');
    return null;
  }

  const enabledScrapers = (config.scrapers?.actors?.scrapers || ['javdb']).filter(s => s !== 'local');
  console.log(`[ActorScraperManager] Scraping actor (excluding local): ${actorName}, scrapers: ${enabledScrapers.join(', ')}`);

  // Collect name variants from the local (data/actors) index without using it as a scraper source.
  const { scrapeLocal } = require('../../scrapers/actors/local/run');
  const localData = await scrapeLocal(actorName, altNameHints).catch(() => null);
  const actorId = (knownId && actorDb.getActor(knownId)) ? knownId : normalizeActorName(actorName);
  const localVariants = localData ? extractNameVariants([{ scraperName: 'local', data: localData }]) : [];
  const initialVariants = [...new Set([...localVariants, ...splitNameHints(altNameHints)])];
  if (initialVariants.length > 0) {
    console.log(`[ActorScraperManager] Name variants: ${initialVariants.join(', ')}`);
  }

  return runScrapers(actorName, enabledScrapers, actorId, emitter, initialVariants);
}

/**
 * Get actor data (from cache or scrape if needed)
 * Tries exact name first, then inverted name in cache
 *
 * @param {string} actorName - Actor name (any variant)
 * @param {boolean} forceOverwrite - If true, exclude 'local' scraper to force remote scraping
 * @param {string[]|string} altNameHints - Extra name candidates (e.g. user-supplied alt name)
 *   tried against online scrapers alongside actorName.
 * @param {string|null} knownId - The id this actor is already known under
 *   client-side, if any — see scrapeActorExcludingLocal().
 * @returns {Promise<object|null>} - Actor data or null
 */
async function getActor(actorName, forceOverwrite = false, altNameHints = [], knownId = null) {
  // "Unknown", "N/A", blank, ... aren't a real identity to look up.
  const { isPlaceholderActorName, splitParenAliases } = require('../../scrapers/actors/schema');
  if (isPlaceholderActorName(actorName)) return null;

  // "Alice (Suzuki Arisu)": use the base name, the bracketed parts are aliases.
  const split = splitParenAliases(actorName);
  actorName = split.name;
  altNameHints = [...new Set([...splitNameHints(altNameHints), ...split.aliases])];

  // If forceOverwrite is true, skip local scraper and force remote scraping
  if (forceOverwrite) {
    console.log(`[ActorScraperManager] Force overwrite enabled, excluding 'local' scraper: ${actorName}`);
    return await scrapeActorExcludingLocal(actorName, null, altNameHints, knownId);
  }

  // Normal flow: scan the local (data/actors) index. An actor found locally
  // with at least a name and an image is trusted as-is, missing measurements
  // and all, and online scrapers are never consulted for it — the only way
  // to refresh/fill in a local actor is the explicit forceOverwrite path
  // above. This trades automatic gap-filling for not risking a homonym
  // mismatch pulling in the wrong identity/photo on an actor already known
  // locally. But a local record with no image at all (e.g. a bare name
  // saved as a reference by copyActorsToFolder) isn't useful on its own, so
  // it still falls through to online scraping.
  const { scrapeLocal } = require('../../scrapers/actors/local/run');
  const localActor = await scrapeLocal(actorName, altNameHints).catch(() => null);

  if (localActor && !localActor.error && hasNameAndImage(localActor)) {
    console.log(`[ActorScraperManager] Actor found locally: ${localActor.id}`);
    // A movie may have surfaced an alt name for this actor we didn't know yet
    // (e.g. a different romanization) — remember it so future lookups by that
    // variant resolve instantly instead of falling through to online scrapers.
    await syncLocalActor(localActor, actorName, splitNameHints(altNameHints));
    // fromLocal: true tells callers (see POST /item/actors/search) this is
    // the already-established identity, not a new online discovery — safe
    // to sync a caller's own "name" field to it (e.g. when a movie's own
    // NFO happens to use an alt spelling), unlike an online scraper result.
    return { ...localActor, fromLocal: true };
  }

  // Not found locally — scrape online
  console.log(`[ActorScraperManager] Actor not found locally, scraping: ${actorName}`);
  return await scrapeActor(actorName, null, altNameHints);
}

// ─────────────────────────────
// Batch Processing
// ─────────────────────────────

// getScrapePath() is now imported from config.js and always returns data/scrape

/**
 * Extract all unique actor names from scraped movie JSON files, along with
 * any alt-name hints (e.g. javlibrary-fs's cast aliases) each actor was
 * scraped with, merged across every movie the actor appears in.
 *
 * @returns {Map<string, Set<string>>} - actor name -> set of alt-name hints
 */
function extractActorEntriesFromMovies() {
  const scrapePath = getScrapePath();
  const actorEntries = new Map();

  if (!fs.existsSync(scrapePath)) {
    console.error('[ActorScraperManager] Scrape directory not found');
    return actorEntries;
  }

  try {
    const files = fs.readdirSync(scrapePath);

    files.forEach(filename => {
      // Skip non-JSON files
      if (!filename.endsWith('.json')) return;

      const filePath = path.join(scrapePath, filename);

      try {
        const content = fs.readFileSync(filePath, 'utf-8');
        let data = JSON.parse(content);

        // Handle wrapped format (with 'data' property from scrapeReader)
        if (data.data && typeof data.data === 'object') {
          data = data.data;
        }

        // Extract actors from movie data
        if (data.actor && Array.isArray(data.actor)) {
          data.actor.forEach(actor => {
            if (!actor.name) return;
            if (!actorEntries.has(actor.name)) actorEntries.set(actor.name, new Set());
            splitNameHints(actor.altName).forEach(hint => actorEntries.get(actor.name).add(hint));
          });
        }
      } catch (error) {
        console.error(`[ActorScraperManager] Failed to read ${filename}:`, error.message);
      }
    });

    console.log(`[ActorScraperManager] Found ${actorEntries.size} unique actors in ${files.length} movies`);
    return actorEntries;
  } catch (error) {
    console.error('[ActorScraperManager] Failed to extract actor names:', error.message);
    return actorEntries;
  }
}

/**
 * Batch scrape all actors from scraped movie files
 * This is called after movie scraping is complete
 *
 * @param {EventEmitter} emitter - Optional event emitter for progress updates
 * @returns {Promise<object>} - Summary of scraping results
 */
async function batchScrapeActors(emitter = null) {
  const config = loadConfig();

  // Check if actors feature is enabled
  const actorsEnabled = (config.scrapers && config.scrapers.actors && config.scrapers.actors.enabled !== false);

  if (!actorsEnabled) {
    console.error('[ActorScraperManager] Actor scraping is disabled in config');
    return {
      success: false,
      message: 'Actor scraping is disabled',
      total: 0,
      scraped: 0,
      cached: 0,
      failed: 0
    };
  }

  console.log('[Actor Scrape] Starting batch actor scraping...');

  if (emitter) {
    emitter.emit('progress', {
      message: '[Actor Scrape] Extracting actor names from movies...'
    });
  }

  // Extract all actor names (with any alt-name hints) from movie JSONs
  const actorEntries = extractActorEntriesFromMovies();
  const actorNames = Array.from(actorEntries.keys());

  if (actorNames.length === 0) {
    console.error('[Actor Scrape] No actors found in movie files');
    return {
      success: true,
      message: 'No actors to scrape',
      total: 0,
      scraped: 0,
      cached: 0,
      failed: 0
    };
  }

  console.log(`[Actor Scrape] Found ${actorNames.length} unique actors in movies`);

  if (emitter) {
    emitter.emit('progress', {
      message: `[Actor Scrape] Found ${actorNames.length} unique actor(s) to process`
    });
  }

  let scraped = 0;
  let cached = 0;
  let failed = 0;

  // Process each actor
  for (let i = 0; i < actorNames.length; i++) {
    const actorName = actorNames[i];
    console.log(`[Actor Scrape] Processing ${i + 1}/${actorNames.length}: ${actorName}`);

    if (emitter) {
      emitter.emit('progress', {
        message: `[Actor Scrape] Processing ${i + 1}/${actorNames.length}: ${actorName}`
      });
    }

    try {
      const hints = Array.from(actorEntries.get(actorName) || []);
      const { actorData, cached: wasCached } = await ensureActorCached(actorName, hints, emitter);

      if (wasCached) {
        console.log(`[Actor Scrape] Actor found locally: ${actorName}`);
        cached++;
        if (emitter) {
          emitter.emit('progress', {
            message: `[local] ✓ ${actorName} - found in library`
          });
        }
        continue;
      }

      if (actorData) {
        scraped++;
        console.log(`[Actor Scrape] Successfully processed: ${actorName}`);
      } else {
        failed++;
        console.log(`[Actor Scrape] Failed to process: ${actorName}`);
      }
    } catch (error) {
      failed++;
      console.error(`[Actor Scrape] Error processing ${actorName}:`, error.message);

      if (emitter) {
        emitter.emit('progress', {
          message: `[Actor Scrape] ${actorName} - error: ${error.message}`
        });
      }
    }
  }

  const summary = {
    success: true,
    message: 'Batch scraping completed',
    total: actorNames.length,
    scraped: scraped,
    cached: cached,
    failed: failed
  };

  console.log('[ActorScraperManager] Batch scraping summary:', summary);
  return summary;
}

/**
 * Update all movie JSON files with enriched actor data from cache
 *
 * @returns {Promise<object>} - Summary of update results
 */
async function updateMovieActorData() {
  const scrapePath = getScrapePath();

  if (!fs.existsSync(scrapePath)) {
    console.error('[ActorScraperManager] Scrape directory not found');
    return {
      success: false,
      message: 'Scrape directory not found',
      total: 0,
      updated: 0,
      failed: 0
    };
  }

  console.log('[ActorScraperManager] Updating movie files with actor data...');

  let updated = 0;
  let failed = 0;
  let total = 0;

  try {
    const files = fs.readdirSync(scrapePath);

    for (const filename of files) {
      // Skip non-JSON files
      if (!filename.endsWith('.json')) continue;

      total++;
      const filePath = path.join(scrapePath, filename);

      try {
        const content = fs.readFileSync(filePath, 'utf-8');
        const fileData = JSON.parse(content);

        // Handle wrapped format (with 'data' property from scrapeReader)
        const hasWrapper = fileData.data && typeof fileData.data === 'object';
        const movieData = hasWrapper ? fileData.data : fileData;

        // Check if movie has actors
        if (!movieData.actor || !Array.isArray(movieData.actor)) {
          continue;
        }

        let movieUpdated = false;

        // Update each actor in the movie
        for (const actor of movieData.actor) {
          if (!actor.name) continue;

          // Find actor via NFO scan (data/actors, the local index)
          const { scrapeLocal } = require('../../scrapers/actors/local/run');
          const actorData = await scrapeLocal(actor.name, splitNameHints(actor.altName)).catch(() => null);
          if (!actorData || actorData.error) {
            console.error(`[ActorScraperManager] Actor not found locally: ${actor.name}`);
            continue;
          }

          // Update actor fields in movie JSON (only if not empty)
          actor.altName = enrichedAltName(actor, actorData);
          if (actorData.birthdate) actor.birthdate = actorData.birthdate;
          if (actorData.height) actor.height = actorData.height;
          if (actorData.bust) actor.bust = actorData.bust;
          if (actorData.waist) actor.waist = actorData.waist;
          if (actorData.hips) actor.hips = actorData.hips;

          const thumbUrl = resolveActorThumb(actorData);
          if (thumbUrl) actor.thumb = thumbUrl;


          movieUpdated = true;
          console.log(`[ActorScraperManager] Updated actor in ${filename}: ${actor.name} -> ${actorData.id}`);
        }

        // Save updated movie JSON (preserve wrapper if it exists)
        if (movieUpdated) {
          // Enrichment can reveal that two cast entries are the same actor
          movieData.actor = require('./scraperManager').mergeActors([movieData.actor]);
          const dataToSave = hasWrapper ? fileData : movieData;
          fs.writeFileSync(filePath, JSON.stringify(dataToSave, null, 2), 'utf-8');
          updated++;
          console.log(`[ActorScraperManager] Updated movie: ${filename}`);
        }
      } catch (error) {
        failed++;
        console.error(`[ActorScraperManager] Failed to update ${filename}:`, error.message);
      }
    }

    const summary = {
      success: true,
      message: 'Movie update completed',
      total: total,
      updated: updated,
      failed: failed
    };

    console.log('[ActorScraperManager] Movie update summary:', summary);
    return summary;
  } catch (error) {
    console.error('[ActorScraperManager] Failed to update movies:', error.message);
    return {
      success: false,
      message: error.message,
      total: total,
      updated: updated,
      failed: failed
    };
  }
}

/**
 * Process actors for a single movie file
 * Scrapes only the actors found in the specified movie JSON
 *
 * @param {string} movieId - Movie ID (filename without .json extension)
 * @param {EventEmitter} emitter - Optional event emitter for progress updates
 * @returns {Promise<object>} - Summary of processing results
 */
async function processSingleMovieActors(movieId, emitter = null) {
  const config = loadConfig();

  // Check if actors feature is enabled
  const actorsEnabled = (config.scrapers && config.scrapers.actors && config.scrapers.actors.enabled !== false);

  if (!actorsEnabled) {
    console.error('[ActorScraperManager] Actor scraping is disabled in config');
    return {
      success: false,
      message: 'Actor scraping is disabled',
      total: 0,
      scraped: 0,
      cached: 0,
      failed: 0
    };
  }

  console.log(`[ActorScraperManager] Processing actors for movie: ${movieId}`);

  const scrapePath = getScrapePath();
  const movieFile = path.join(scrapePath, `${movieId}.json`);

  if (!fs.existsSync(movieFile)) {
    console.error(`[ActorScraperManager] Movie file not found: ${movieFile}`);
    return {
      success: false,
      message: 'Movie file not found',
      total: 0,
      scraped: 0,
      cached: 0,
      failed: 0
    };
  }

  // Extract actors from this movie only (with any alt-name hints)
  const actorEntries = new Map();

  try {
    const content = fs.readFileSync(movieFile, 'utf-8');
    let data = JSON.parse(content);

    // Handle wrapped format (with 'data' property from scrapeReader)
    if (data.data && typeof data.data === 'object') {
      data = data.data;
    }

    // Extract actors from movie data
    if (data.actor && Array.isArray(data.actor)) {
      data.actor.forEach(actor => {
        if (!actor.name) return;
        if (!actorEntries.has(actor.name)) actorEntries.set(actor.name, new Set());
        splitNameHints(actor.altName).forEach(hint => actorEntries.get(actor.name).add(hint));
      });
    }
  } catch (error) {
    console.error(`[ActorScraperManager] Failed to read movie file: ${error.message}`);
    return {
      success: false,
      message: error.message,
      total: 0,
      scraped: 0,
      cached: 0,
      failed: 0
    };
  }

  if (actorEntries.size === 0) {
    console.log('[ActorScraperManager] No actors found in movie');
    return {
      success: true,
      message: 'No actors to scrape',
      total: 0,
      scraped: 0,
      cached: 0,
      failed: 0
    };
  }

  const actorNamesArray = Array.from(actorEntries.keys());
  console.log(`[ActorScraperManager] Found ${actorNamesArray.length} actor(s) in movie: ${actorNamesArray.join(', ')}`);

  if (emitter) {
    emitter.emit('progress', {
      message: `[Actor Scrape] Found ${actorNamesArray.length} actor(s) to process`
    });
  }

  let scraped = 0;
  let cached = 0;
  let failed = 0;

  // Process each actor
  for (let i = 0; i < actorNamesArray.length; i++) {
    const actorName = actorNamesArray[i];
    console.log(`[ActorScraperManager] Processing ${i + 1}/${actorNamesArray.length}: ${actorName}`);

    if (emitter) {
      emitter.emit('progress', {
        message: `[Actor Scrape] Processing ${i + 1}/${actorNamesArray.length}: ${actorName}`
      });
    }

    try {
      const hints = Array.from(actorEntries.get(actorName) || []);
      const { actorData, cached: wasCached } = await ensureActorCached(actorName, hints, emitter);

      if (wasCached) {
        console.log(`[ActorScraperManager] Actor found locally: ${actorName}`);
        cached++;
        if (emitter) {
          emitter.emit('progress', {
            message: `[local] ✓ ${actorName} - found in library`
          });
        }
        continue;
      }

      if (actorData) {
        scraped++;
        console.log(`[ActorScraperManager] Successfully processed: ${actorName}`);
      } else {
        failed++;
        console.log(`[ActorScraperManager] Failed to process: ${actorName}`);
      }
    } catch (error) {
      failed++;
      console.error(`[ActorScraperManager] Error processing ${actorName}:`, error.message);

      if (emitter) {
        emitter.emit('progress', {
          message: `[Actor Scrape] ${actorName} - error: ${error.message}`
        });
      }
    }
  }

  // Update the single movie file with enriched actor data
  if (emitter) {
    emitter.emit('progress', {
      message: '[Actor Scrape] Updating movie file with actor data...'
    });
  }

  let movieUpdated = 0;
  try {
    const content = fs.readFileSync(movieFile, 'utf-8');
    const fileData = JSON.parse(content);

    // Handle wrapped format
    const hasWrapper = fileData.data && typeof fileData.data === 'object';
    const movieData = hasWrapper ? fileData.data : fileData;

    if (movieData.actor && Array.isArray(movieData.actor)) {
      let updated = false;

      for (const actor of movieData.actor) {
        if (!actor.name) continue;

          // Find actor via NFO scan (data/actors, the local index)
          const { scrapeLocal } = require('../../scrapers/actors/local/run');
          const actorData = await scrapeLocal(actor.name, splitNameHints(actor.altName)).catch(() => null);
          if (!actorData || actorData.error) {
            console.error(`[ActorScraperManager] Actor not found locally: ${actor.name}`);
            continue;
          }

        // Update actor fields in movie JSON (only if not empty)
        actor.altName = enrichedAltName(actor, actorData);
        if (actorData.birthdate) actor.birthdate = actorData.birthdate;
        if (actorData.height) actor.height = actorData.height;
        if (actorData.bust) actor.bust = actorData.bust;
        if (actorData.waist) actor.waist = actorData.waist;
        if (actorData.hips) actor.hips = actorData.hips;

        const thumbUrl = resolveActorThumb(actorData);
        if (thumbUrl) actor.thumb = thumbUrl;

        updated = true;
        console.log(`[ActorScraperManager] Updated actor in movie: ${actor.name}`);
      }

      // Save updated movie JSON (preserve wrapper if it exists)
      if (updated) {
        // Enrichment can reveal that two cast entries are the same actor
        movieData.actor = require('./scraperManager').mergeActors([movieData.actor]);
        const dataToSave = hasWrapper ? fileData : movieData;
        fs.writeFileSync(movieFile, JSON.stringify(dataToSave, null, 2), 'utf-8');
        movieUpdated = 1;
        console.log(`[ActorScraperManager] Updated movie: ${movieId}.json`);
      }
    }
  } catch (error) {
    console.error(`[ActorScraperManager] Failed to update movie file: ${error.message}`);
  }

  const summary = {
    success: true,
    message: 'Single movie actor processing completed',
    total: actorNamesArray.length,
    scraped: scraped,
    cached: cached,
    failed: failed,
    movieUpdated: movieUpdated
  };

  console.log('[ActorScraperManager] Single movie processing summary:', summary);
  return summary;
}

/**
 * Process actors for multiple specified movie files
 * Scrapes only the actors found in the specified movies
 *
 * @param {string[]} movieIds - Array of movie IDs (filenames without .json extension)
 * @param {EventEmitter} emitter - Optional event emitter for progress updates
 * @returns {Promise<object>} - Summary of processing results
 */
async function processMultipleMoviesActors(movieIds, emitter = null) {
  const config = loadConfig();

  // Check if actors feature is enabled
  const actorsEnabled = (config.scrapers && config.scrapers.actors && config.scrapers.actors.enabled !== false);

  if (!actorsEnabled) {
    console.error('[ActorScraperManager] Actor scraping is disabled in config');
    return {
      success: false,
      message: 'Actor scraping is disabled',
      scraping: { total: 0, scraped: 0, cached: 0, failed: 0 },
      updating: { total: 0, updated: 0, failed: 0 }
    };
  }

  console.log(`[ActorScraperManager] Processing actors for ${movieIds.length} movies: ${movieIds.join(', ')}`);

  const scrapePath = getScrapePath();
  const actorEntries = new Map();

  // Extract actors from specified movies only (with any alt-name hints)
  for (const movieId of movieIds) {
    const movieFile = path.join(scrapePath, `${movieId}.json`);

    if (!fs.existsSync(movieFile)) {
      console.error(`[ActorScraperManager] Movie file not found: ${movieFile}`);
      continue;
    }

    try {
      const content = fs.readFileSync(movieFile, 'utf-8');
      let data = JSON.parse(content);

      // Handle wrapped format (with 'data' property from scrapeReader)
      if (data.data && typeof data.data === 'object') {
        data = data.data;
      }

      // Extract actors from movie data
      if (data.actor && Array.isArray(data.actor)) {
        data.actor.forEach(actor => {
          if (!actor.name) return;
          if (!actorEntries.has(actor.name)) actorEntries.set(actor.name, new Set());
          splitNameHints(actor.altName).forEach(hint => actorEntries.get(actor.name).add(hint));
        });
      }
    } catch (error) {
      console.error(`[ActorScraperManager] Failed to read movie file ${movieId}: ${error.message}`);
    }
  }

  if (actorEntries.size === 0) {
    console.log('[ActorScraperManager] No actors found in specified movies');
    return {
      success: true,
      message: 'No actors to scrape',
      scraping: { total: 0, scraped: 0, cached: 0, failed: 0 },
      updating: { total: movieIds.length, updated: 0, failed: 0 }
    };
  }

  const actorNamesArray = Array.from(actorEntries.keys());
  console.log(`[ActorScraperManager] Found ${actorNamesArray.length} unique actor(s) in ${movieIds.length} movies`);

  if (emitter) {
    emitter.emit('progress', {
      message: `[Actor Scrape] Found ${actorNamesArray.length} unique actor(s) to process`
    });
  }

  let scraped = 0;
  let cached = 0;
  let failed = 0;

  // Process each actor
  for (let i = 0; i < actorNamesArray.length; i++) {
    const actorName = actorNamesArray[i];
    console.log(`[ActorScraperManager] Processing ${i + 1}/${actorNamesArray.length}: ${actorName}`);

    if (emitter) {
      emitter.emit('progress', {
        message: `[Actor Scrape] Processing ${i + 1}/${actorNamesArray.length}: ${actorName}`
      });
    }

    try {
      const hints = Array.from(actorEntries.get(actorName) || []);
      const { actorData, cached: wasCached } = await ensureActorCached(actorName, hints, emitter);

      if (wasCached) {
        console.log(`[ActorScraperManager] Actor found locally: ${actorName}`);
        cached++;
        if (emitter) {
          emitter.emit('progress', {
            message: `[local] ✓ ${actorName} - found in library`
          });
        }
        continue;
      }

      if (actorData) {
        scraped++;
        console.log(`[ActorScraperManager] Successfully processed: ${actorName}`);
      } else {
        failed++;
        console.log(`[ActorScraperManager] Failed to process: ${actorName}`);
      }
    } catch (error) {
      failed++;
      console.error(`[ActorScraperManager] Error processing ${actorName}:`, error.message);

      if (emitter) {
        emitter.emit('progress', {
          message: `[Actor Scrape] ${actorName} - error: ${error.message}`
        });
      }
    }
  }

  // Update the specified movie files with enriched actor data
  if (emitter) {
    emitter.emit('progress', {
      message: '[Actor Scrape] Updating movie files with actor data...'
    });
  }

  let moviesUpdated = 0;
  let moviesFailed = 0;

  for (const movieId of movieIds) {
    const movieFile = path.join(scrapePath, `${movieId}.json`);

    if (!fs.existsSync(movieFile)) {
      moviesFailed++;
      continue;
    }

    try {
      const content = fs.readFileSync(movieFile, 'utf-8');
      const fileData = JSON.parse(content);

      // Handle wrapped format
      const hasWrapper = fileData.data && typeof fileData.data === 'object';
      const movieData = hasWrapper ? fileData.data : fileData;

      if (movieData.actor && Array.isArray(movieData.actor)) {
        let updated = false;

        for (const actor of movieData.actor) {
          if (!actor.name) continue;

          // Find actor via NFO scan (data/actors, the local index)
          const { scrapeLocal } = require('../../scrapers/actors/local/run');
          const actorData = await scrapeLocal(actor.name, splitNameHints(actor.altName)).catch(() => null);
          if (!actorData || actorData.error) {
            console.error(`[ActorScraperManager] Actor not found locally: ${actor.name}`);
            continue;
          }

          // Update actor fields in movie JSON (only if not empty)
          actor.altName = enrichedAltName(actor, actorData);
          if (actorData.birthdate) actor.birthdate = actorData.birthdate;
          if (actorData.height) actor.height = actorData.height;
          if (actorData.bust) actor.bust = actorData.bust;
          if (actorData.waist) actor.waist = actorData.waist;
          if (actorData.hips) actor.hips = actorData.hips;

          const thumbUrl = resolveActorThumb(actorData);
          if (thumbUrl) actor.thumb = thumbUrl;


          updated = true;
        }

        // Save updated movie JSON (preserve wrapper if it exists)
        if (updated) {
          // Enrichment can reveal that two cast entries are the same actor
          movieData.actor = require('./scraperManager').mergeActors([movieData.actor]);
          const dataToSave = hasWrapper ? fileData : movieData;
          fs.writeFileSync(movieFile, JSON.stringify(dataToSave, null, 2), 'utf-8');
          moviesUpdated++;
          console.log(`[ActorScraperManager] Updated movie: ${movieId}.json`);
        }
      }
    } catch (error) {
      console.error(`[ActorScraperManager] Failed to update movie file ${movieId}: ${error.message}`);
      moviesFailed++;
    }
  }

  if (emitter) {
    emitter.emit('progress', {
      message: `[Actor Scrape] Updated ${moviesUpdated} movie file(s)`
    });
  }

  const summary = {
    success: true,
    message: 'Multiple movies actor processing completed',
    scraping: {
      total: actorNamesArray.length,
      scraped: scraped,
      cached: cached,
      failed: failed
    },
    updating: {
      total: movieIds.length,
      updated: moviesUpdated,
      failed: moviesFailed
    }
  };

  console.log('[ActorScraperManager] Multiple movies processing summary:', summary);
  return summary;
}

/**
 * Complete batch workflow: scrape actors + update movie JSONs
 *
 * @param {EventEmitter} emitter - Optional event emitter for progress updates
 * @returns {Promise<object>} - Complete workflow summary
 */
async function batchProcessActors(emitter = null) {
  console.log('[ActorScraperManager] Starting complete batch actor processing...');

  // Step 1: Scrape all actors
  const scrapeSummary = await batchScrapeActors(emitter);

  // Step 2: Update movie JSON files
  if (emitter) {
    emitter.emit('progress', {
      message: '[Actor Scrape] Updating movie files with actor data...'
    });
  }

  const updateSummary = await updateMovieActorData();

  if (emitter) {
    emitter.emit('progress', {
      message: `[Actor Scrape] Updated ${updateSummary.updated} movie file(s)`
    });
  }

  return {
    success: scrapeSummary.success && updateSummary.success,
    scraping: scrapeSummary,
    updating: updateSummary
  };
}

/**
 * Set an actor's central-index id and favorite flag (in place), the same way
 * localMediaMapper.js does on a library load — freshly scraped actors and
 * scrape-mode JSON don't carry them, so the favorite star would stay unlit
 * until the movie is reloaded from its NFO.
 *
 * @param {object} actor - Actor from a canonical model (modified in place)
 * @returns {object} - The same actor
 */
function applyActorIndexFields(actor) {
  if (!actor || !actor.name) return actor;
  const actorDb = require('../../scrapers/actors/actorDb');
  const dbActor = actorDb.findActorByName(actor.name);
  if (dbActor) {
    actor.id = dbActor.id;
    actor.favorite = dbActor.favorite;
  }
  return actor;
}

/**
 * Scrape actors and enrich an in-memory actor array.
 * Used by edit-mode rescrape where there is no scrape JSON file on disk.
 *
 * @param {Array} actors - Actor array from the canonical model (modified in place)
 * @param {EventEmitter} emitter - Optional emitter for progress events
 * @returns {Promise<{scraped, cached, failed, total}>}
 */
async function enrichActorArray(actors, emitter = null) {
  const summary = { scraped: 0, cached: 0, failed: 0, total: 0 };

  if (!actors || !Array.isArray(actors) || actors.length === 0) {
    return summary;
  }

  const { isPlaceholderActorName } = require('../../scrapers/actors/schema');
  const namedActors = actors.filter(a => a.name && !isPlaceholderActorName(a.name));
  summary.total = namedActors.length;

  if (emitter) emitter.emit('progress', { message: `[Actor Scrape] Found ${namedActors.length} actor(s) to process` });

  // Phase 1: scrape/cache each actor
  for (let i = 0; i < namedActors.length; i++) {
    const actorName = namedActors[i].name;
    if (emitter) emitter.emit('progress', { message: `[Actor Scrape] Processing ${i + 1}/${namedActors.length}: ${actorName}` });

    try {
      const { actorData, cached: wasCached } = await ensureActorCached(actorName, namedActors[i].altName || [], emitter);
      if (wasCached) {
        summary.cached++;
        if (emitter) emitter.emit('progress', { message: `[local] ✓ ${actorName} - found in library` });
        continue;
      }
      if (actorData) {
        summary.scraped++;
      } else {
        summary.failed++;
      }
    } catch (err) {
      summary.failed++;
      if (emitter) emitter.emit('progress', { message: `[Actor Scrape] ${actorName} - error: ${err.message}` });
    }
  }

  // Phase 2: enrich the in-memory actor array with scraped local data
  if (emitter) emitter.emit('progress', { message: '[Actor Scrape] Enriching actor data...' });

  for (const actor of actors) {
    if (!actor.name) continue;
    try {
      const { scrapeLocal } = require('../../scrapers/actors/local/run');
      const localData = await scrapeLocal(actor.name).catch(() => null);
      if (!localData || localData.error) continue;

      actor.altName = enrichedAltName(actor, localData);
      if (localData.birthdate) actor.birthdate = localData.birthdate;
      if (localData.height) actor.height = localData.height;
      if (localData.bust) actor.bust = localData.bust;
      if (localData.waist) actor.waist = localData.waist;
      if (localData.hips) actor.hips = localData.hips;

      const thumbUrl = resolveActorThumb(localData);
      if (thumbUrl) actor.thumb = thumbUrl;
    } catch (err) {
      console.error(`[ActorScraperManager] enrichActorArray failed for ${actor.name}: ${err.message}`);
    }
    applyActorIndexFields(actor);
  }

  // Enrichment can reveal that two cast entries are the same actor
  const deduped = require('./scraperManager').mergeActors([actors]);
  actors.splice(0, actors.length, ...deduped);

  return summary;
}

module.exports = {
  scrapeActor,
  getActor,
  saveActorLocal,
  batchScrapeActors,
  updateMovieActorData,
  batchProcessActors,
  processSingleMovieActors,
  processMultipleMoviesActors,
  enrichActorArray,
  applyActorIndexFields
};
