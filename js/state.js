'use strict';

// ── Saving and restoring the map state ────────────────────────────────────────
// serialiseState() reads the current map into the small object described in
// statemerge.js; applyState() changes the map to match such an object by only
// touching what differs. Where the state is kept depends on the mode (modes.js):
//   map maker – a draft in this browser, until the map is saved to the server
//   play      – the server's game, shared live with everyone who has joined

const VIEW_KEY = 'hs.view';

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
        if (!target.city) {
            clearCity();
        } else if (target.city !== cityQuery || !currentCity) {
            cityQuery = target.city;
            document.getElementById('cityInput').value = target.city;
            await searchCity({ fit });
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
        // Lines that could not be fetched get further attempts, now that the
        // rest of the map is there (not awaited – the map is usable meanwhile)
        busRouteAutoRetry();
        // Picks up anything the player changed while the map was being rebuilt
        scheduleStateFlush();
    }
}

// ── Change notification ───────────────────────────────────────────────────────
// Every tool calls updatePermalink() after it changed something (the name is
// from the time when the URL was the only place the state lived).
function updatePermalink() {
    if (appMode === 'boot' || applyingState) return;
    scheduleStateFlush();
}

function scheduleStateFlush() {
    if (appMode === 'boot') return;
    clearTimeout(_stateTimer);
    _stateTimer = setTimeout(flushState, 400);
}

function flushState() {
    clearTimeout(_stateTimer);
    _stateTimer = null;
    return withStateLock(async () => {
        if (inGame()) await gamePushLocked();
        else if (appMode === 'maker') makerStateChanged();
    });
}

// Leaving the page (reload, tab closed, phone switched to another app) must
// not lose an edit that is still waiting for the save timer.
function flushStateOnLeave() {
    if (_stateTimer === null || applyingState) return;
    clearTimeout(_stateTimer);
    _stateTimer = null;
    if (appMode === 'maker') makerStateChanged();
    else if (inGame()) flushState();
}
window.addEventListener('pagehide', flushStateOnLeave);
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushStateOnLeave();
});

// ── Map view (per device, never shared) ───────────────────────────────────────
// Remembered separately for the map maker, the joined game and the lobby.
function _readViews() {
    try {
        return JSON.parse(localStorage.getItem(VIEW_KEY)) ?? {};
    } catch (_) {
        return {};
    }
}

// Which remembered view belongs to what is on screen: { key, id } – none
// while starting up and in the lobby without a game.
function _viewSlot() {
    if (appMode === 'maker') return { key: 'maker', id: null };
    if (inGame()) return { key: 'game', id: gameInfo.id };
    if (viewingGameMap()) return { key: 'lobby', id: lobbyMap.id };
    return null;
}

function saveView() {
    const slot = _viewSlot();
    if (!slot) return;
    const c = map.getCenter();
    const view = { lat: +c.lat.toFixed(5), lng: +c.lng.toFixed(5), zoom: map.getZoom() };
    const views = _readViews();
    views[slot.key] = slot.id ? { id: slot.id, ...view } : view;
    try {
        localStorage.setItem(VIEW_KEY, JSON.stringify(views));
    } catch (_) {
        /* ignore */
    }
}

// Returns true when a remembered view was applied.
function restoreView() {
    const slot = _viewSlot();
    if (!slot) return false;
    let view = _readViews()[slot.key];
    if (slot.id && view?.id !== slot.id) view = null;
    if (!view || isNaN(view.lat) || isNaN(view.lng) || isNaN(view.zoom)) return false;
    map.setView([view.lat, view.lng], view.zoom, { animate: false });
    return true;
}

// ── Display preferences of this device ────────────────────────────────────────
function restorePrefs() {
    if (localStorage.getItem('hs.units') === 'imperial') setUnits('imperial');

    const styleKey = localStorage.getItem('hs.style');
    if (styleKey && TILE_LAYERS[styleKey]) {
        setTileLayer(styleKey);
        document.querySelectorAll('.style-opt').forEach((b) => {
            b.classList.toggle('active', b.dataset.tile === styleKey);
        });
    }

    const cb = document.getElementById('routeStopsToggle');
    if (cb) cb.checked = showRouteStops;
}
