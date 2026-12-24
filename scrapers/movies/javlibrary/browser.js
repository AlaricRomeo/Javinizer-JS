/**
 * Browser management for javlibrary scraper
 * Handles Cloudflare protection with a real, shared browser (see ../cfBrowser.js)
 */

const { createCfBrowser } = require('../cfBrowser');

module.exports = createCfBrowser({
  dir: __dirname,
  tag: 'JavLibrary Scrape',
  siteName: 'JavLibrary',
  homeUrl: 'https://www.javlibrary.com/en/',
  promptKey: 'javlibraryCloudflare',
  // Runs in the page: 'adult' (age agreement), 'unknown' (not a recognizable
  // javlibrary page) or null when the page is usable as-is
  siteBlocker: () => {
    const adult = document.querySelector('#adultwarningprompt, .btnAdultAgree, #btnAdultAgree');
    if (adult && adult.offsetParent !== null) return 'adult';
    if (!document.querySelector('#idsearchbox, form[action*="vl_searchbyid"], a[href*="vl_searchbyid"]')) return 'unknown';
    return null;
  }
});
