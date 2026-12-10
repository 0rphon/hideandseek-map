'use strict';

// ── Saving and restoring the map state ────────────────────────────────────────
// serialiseState() reads the current map into the small object described in
// statemerge.js; applyState() changes the map to match such an object by only
// touching what differs. Where the state is kept depends on the mode:
//   local – this browser's localStorage
//   game  – the server (game.js), shared live with everyone who has joined
// A shareable URL (🔗) carries the same data as query parameters.

const LOCAL_STATE_KEY = 'hs.localState';
const VIEW_KEY = 'hs.view';
const URL_LIST_PARAMS = ['r', 'route', 'tent', 'rq', 'gz']; // repeated params
const URL_CSV_PARAMS = ['layers', 'bnd']; // one comma-separated param

let applyingState = false;
let _stateTimer = null;

// ── One async queue for everything that reads or rewrites the whole state ─────
// Restoring a state takes several awaits; a save that ran in the middle would
// store a half-restored map (and, in a game, delete the missing half for
// everyone). So applying, saving and merging all run strictly one at a time.
let _stateLock = Promise.resolve();
function withStateLock(fn) {
    const run = _stateLock.then(fn);
    _stateLock = run.catch((e) => console.error('[state]', e));
    return run;
}

// ── Read the current map ──────────────────────────────────────────────────────
function serialiseState() {
    return normaliseState({
        city: cityQuery,
        layers: layersSerialise(),
        bnd: boundarySerialise(),
        gz: gzSerialise(),
        route: busRouteSerialise(),
        r: radiusSerialise(),
        rq: rqSerialise(),
        tent: tentSerialise(),
    });
}

// ── Change the map to match `target` ──────────────────────────────────────────
// fit: zoom to the city if it changes (off when a saved view is restored).
function applyState(target, opts) {
    return withStateLock(() => applyStateLocked(target, opts));
}

async function applyStateLocked(target, { fit = true } = {}) {
    applyingState = true;
    try {
        // 1) Removals first (all synchronous) – nothing that is about to go
        //    gets reloaded when the city changes.
        let cur = serialiseState();
        listDiff(cur.layers, target.layers).remove.forEach((id) => layerSetWanted(id, false));
        listDiff(cur.bnd, target.bnd).remove.forEach((id) => boundarySetWanted(id, false));
        listDiff(cur.gz, target.gz).remove.forEach(gzRemoveBySpec);
        listDiff(cur.route, target.route).remove.forEach(busRouteRemoveBySpec);
        listDiff(cur.r, target.r).remove.forEach(radiusRemoveBySpec);
        listDiff(cur.tent, target.tent).remove.forEach(tentRemoveBySpec);

        // 2) City – everything below is looked up inside its bounding box
        if (target.city !== cityQuery || (target.city && !currentCity)) {
            cityQuery = target.city;
            document.getElementById('cityInput').value = target.city;
            if (target.city) await searchCity({ fit });
        }

        // 3) Additions, in parallel (answered from the server cache)
        cur = serialiseState();
        const jobs = [
            ...listDiff(cur.layers, target.layers).add.map((id) => layerSetWanted(id, true)),
            ...listDiff(cur.bnd, target.bnd).add.map((id) => boundarySetWanted(id, true)),
            ...listDiff(cur.gz, target.gz).add.map(gzAddFromSpec),
            ...listDiff(cur.route, target.route).add.map(busRouteAddFromSpec),
            ...listDiff(cur.tent, target.tent).add.map(tentAddFromSpec),
        ];
        listDiff(cur.r, target.r).add.forEach(radiusAddFromSpec);
        const rq = listDiff(cur.rq, target.rq);
        if (rq.add.length || rq.remove.length) rqApplySpecs(target.rq);

        await Promise.all(jobs);
    } finally {
        applyingState = false;
        // Picks up anything the player changed while the map was being rebuilt
        scheduleStateFlush();
    }
}

// ── Change notification ───────────────────────────────────────────────────────
// Every tool calls updatePermalink() after it changed something (the name is
// from the time when the URL was the only place the state lived).
function updatePermalink() {
    if (gameMode === 'boot' || applyingState) return;
    scheduleStateFlush();
}

function scheduleStateFlush() {
    if (gameMode === 'boot') return;
    clearTimeout(_stateTimer);
    _stateTimer = setTimeout(flushState, 400);
}

function flushState() {
    clearTimeout(_stateTimer);
    _stateTimer = null;
    return withStateLock(async () => {
        if (gameMode === 'game') await gamePushLocked();
        else if (gameMode === 'local') saveLocalState();
    });
}

// Leaving the page (reload, tab closed, phone switched to another app) must
// not lose an edit that is still waiting for the save timer.
function flushStateOnLeave() {
    if (_stateTimer === null || applyingState) return;
    clearTimeout(_stateTimer);
    _stateTimer = null;
    if (gameMode === 'local') saveLocalState();
    else if (gameMode === 'game') flushState();
}
window.addEventListener('pagehide', flushStateOnLeave);
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushStateOnLeave();
});

// ── Local mode storage ────────────────────────────────────────────────────────
function saveLocalState() {
    try {
        localStorage.setItem(LOCAL_STATE_KEY, JSON.stringify(serialiseState()));
    } catch (_) {
        /* storage full or disabled – the map still works for this session */
    }
}

function loadLocalState() {
    try {
        const raw = localStorage.getItem(LOCAL_STATE_KEY);
        return raw ? normaliseState(JSON.parse(raw)) : null;
    } catch (_) {
        return null;
    }
}

// ── Map view (per device, never shared) ───────────────────────────────────────
// Remembered separately for the local map and for the joined game.
function _readViews() {
    try {
        return JSON.parse(localStorage.getItem(VIEW_KEY)) ?? {};
    } catch (_) {
        return {};
    }
}

function saveView() {
    if (gameMode === 'boot') return;
    const c = map.getCenter();
    const view = { lat: +c.lat.toFixed(5), lng: +c.lng.toFixed(5), zoom: map.getZoom() };
    const views = _readViews();
    if (gameMode === 'game') views.game = { id: gameInfo.id, ...view };
    else views.local = view;
    try {
        localStorage.setItem(VIEW_KEY, JSON.stringify(views));
    } catch (_) {
        /* ignore */
    }
}

// Returns true when a remembered view was applied.
function restoreView() {
    const views = _readViews();
    const view =
        gameMode === 'game' ? (views.game?.id === gameInfo.id ? views.game : null) : views.local;
    if (!view || isNaN(view.lat) || isNaN(view.lng) || isNaN(view.zoom)) return false;
    map.setView([view.lat, view.lng], view.zoom, { animate: false });
    return true;
}

// ── Shareable link ────────────────────────────────────────────────────────────
function buildPermalink() {
    const state = serialiseState();
    const p = new URLSearchParams();

    if (_activeLang !== 'de') p.set('lang', _activeLang);
    if (state.city) p.set('city', state.city);

    // Exact map position so the recipient sees the same view
    const c = map.getCenter();
    p.set('view', `${c.lat.toFixed(5)},${c.lng.toFixed(5)},${map.getZoom()}`);

    for (const key of URL_CSV_PARAMS) {
        if (state[key].length) p.set(key, state[key].join(','));
    }
    if (units !== 'metric') p.set('units', units);
    const styleKey = document.querySelector('.style-opt.active')?.dataset.tile;
    if (styleKey && styleKey !== 'osm') p.set('style', styleKey);

    for (const key of URL_LIST_PARAMS) state[key].forEach((spec) => p.append(key, spec));

    return `${location.origin}${location.pathname}?${p.toString()}`;
}

function copyPermalink() {
    const btn = document.getElementById('permalinkFab');
    const flash = (symbol) => {
        btn.textContent = symbol;
        setTimeout(() => {
            btn.textContent = '🔗';
        }, 1500);
    };
    if (!navigator.clipboard?.writeText) {
        // No clipboard access (plain http://) – show the link for manual copying
        window.prompt(t('fab_permalink_title'), buildPermalink());
        return;
    }
    navigator.clipboard
        .writeText(buildPermalink())
        .then(() => flash('✅'))
        .catch(() => flash('✗'));
}

// A map state passed in the URL (shared link). Returns null when there is none.
// → { state, view: [lat, lng, zoom] | null, units, style }
function stateFromUrl() {
    const p = new URLSearchParams(location.search);
    const keys = ['city', ...URL_CSV_PARAMS, ...URL_LIST_PARAMS];
    if (!keys.some((k) => p.has(k))) return null;

    const raw = { city: p.get('city') ?? '' };
    for (const key of URL_CSV_PARAMS) raw[key] = (p.get(key) ?? '').split(',').filter(Boolean);
    for (const key of URL_LIST_PARAMS) raw[key] = p.getAll(key);

    const view = (p.get('view') ?? '').split(',').map(Number);
    return {
        state: normaliseState(raw),
        view: view.length === 3 && view.every((n) => !isNaN(n)) ? view : null,
        units: p.get('units'),
        style: p.get('style'),
    };
}

// ── Display preferences of this device ────────────────────────────────────────
function restorePrefs(url) {
    const wantUnits = url?.units ?? localStorage.getItem('hs.units');
    if (wantUnits === 'imperial') setUnits('imperial');

    const styleKey = url?.style ?? localStorage.getItem('hs.style');
    if (styleKey && TILE_LAYERS[styleKey]) {
        setTileLayer(styleKey);
        document.querySelectorAll('.style-opt').forEach((b) => {
            b.classList.toggle('active', b.dataset.tile === styleKey);
        });
    }

    const cb = document.getElementById('routeStopsToggle');
    if (cb) cb.checked = showRouteStops;
}
