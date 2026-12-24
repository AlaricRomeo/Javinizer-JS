# R18Dev-FS Scraper

Variante dello scraper `r18dev` che usa FlareSolverr invece di un browser locale per superare Cloudflare.

## Differenze rispetto a r18dev

- **r18dev**: browser reale condiviso; se Cloudflare non passa da solo, l'utente risolve la verifica nella finestra che si apre
- **r18dev-fs**: FlareSolverr (servizio esterno), nessuna interazione

## Requisiti

- FlareSolverr attivo e raggiungibile (default: `http://localhost:8191`)
- Variabile d'ambiente `FLARESOLVERR_URL` (opzionale, per override dell'URL)

## Output

Identico allo scraper `r18dev`: stessa conversione del JSON di r18.dev.
