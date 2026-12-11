'use strict';

// ── Colour palette for route lines (kept in sync with COLOR_THEMES) ───────────
let BUS_ROUTE_COLORS = COLOR_THEMES[colorMode].busRoute;

// ── State ─────────────────────────────────────────────────────────────────────
// id → { id, ref, name, type, icon, color, chains, geom, bounds, stops,
//        variants, variantNames, state, problem, error, retries }
// type:    the OSM route type ('subway', 'tram', 'bus', …)
// state: 'loading' | 'ok' | 'failed'. A failed entry stays in the list (and in
// the saved map state) so a flaky Overpass server never silently drops a line
// from a map – it is retried automatically (busRouteAutoRetry) and by hand (↻).
// problem: why it failed – 'error' (worth retrying) | 'notfound' | 'nogeom'.
// chains:  the line as [[lat, lng], …] paths (mapgeom.js)
// geom:    { inside, outside } – the chains cut at the border of the play
//          area, as world paths ready to be painted
// stops:   [{ name, lat, lng, x, y, inside, station }] – station: the station
//          of the map this stop belongs to (stations.js), null outside the
//          play area
let busRouteItems = {};
let busRouteRefs = new Set();
let busRouteCounter = 0;

// Parts of a line (and stations) outside the play area are drawn in this grey
const ROUTE_OUTSIDE_COLOR = '#8b949e';
const ROUTE_OUTSIDE_FILL = '#d0d7de';
// … and stations that the answers have ruled out in these
const ROUTE_RULED_OUT_COLOR = '#6e7681';
const ROUTE_RULED_OUT_FILL = '#30363d';
// Line widths in pixels
const ROUTE_WEIGHT = 5;
const ROUTE_OUTSIDE_WEIGHT = 4;

// Automatic retries of lines that failed to load: how often per line, and the
// pause before each round (a busy Overpass server needs a moment to recover).
const ROUTE_RETRY_ROUNDS = 3;
let ROUTE_RETRY_DELAY_MS = 5000;

// Station dots can be hidden per device (many bus lines get crowded)
const ROUTE_STOPS_KEY = 'hs.routeStops';
let showRouteStops = localStorage.getItem(ROUTE_STOPS_KEY) !== '0';

// ── Route types we draw, with their popup icons ───────────────────────────────
// Doubles as a guard against same-ref relations of other kinds (cycle routes,
// motorways, …), e.g. Sydney has a cycle route "T1" and a motorway "M1".
const TRANSIT_ROUTE_ICONS = {
    bus: '🚌',
    trolleybus: '🚌',
    tram: '🚋',
    light_rail: '🚊',
    subway: '🚇',
    train: '🚆',
    monorail: '🚝',
    ferry: '⛴️',
};
const TRANSIT_ROUTE_REGEX = `^(${Object.keys(TRANSIT_ROUTE_ICONS).join('|')})$`;

// ── Overpass query: the route relations plus their stops ──────────────────────
// `out geom` on the relations carries the line geometry; the second statement
// adds the stop/platform members with their tags (for the station names).
function busRouteQuery(ref) {
    const safeRef = ref.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const bb = currentCity?.bbox;
    // Search within city bbox so "305" in Oldenburg doesn't match a city elsewhere.
    // Fall back to global search when no city is selected.
    const area = bb ? `(${bb[0]},${bb[2]},${bb[1]},${bb[3]})` : '';
    return `[out:json][timeout:90];
relation${area}["route"~"${TRANSIT_ROUTE_REGEX}"]["ref"="${safeRef}"]->.routes;
.routes out geom;
(
  node(r.routes);
  way(r.routes:"platform");
  way(r.routes:"platform_entry_only");
  way(r.routes:"platform_exit_only");
);
out center tags;`;
}

// ── Line geometry from an Overpass result ─────────────────────────────────────
// → { chains, names }: the track of all directions and branches of the line,
// every way once and joined into long paths, and the names of the variants.
function busRouteGeometry(data) {
    const ways = [];
    const names = [];
    for (const el of data.elements ?? []) {
        if (el.type !== 'relation') continue;
        let drawable = false;
        for (const m of el.members ?? []) {
            if (m.type !== 'way' || !m.geometry?.length) continue;
            // Platforms are members too – they are not part of the line
            if (/platform/.test(m.role ?? '')) continue;
            ways.push({
                id: m.ref,
                points: m.geometry.filter(Boolean).map((p) => [p.lat, p.lon]),
            });
            drawable = true;
        }
        const name = el.tags?.name ?? el.tags?.ref ?? '';
        if (drawable && name && !names.includes(name)) names.push(name);
    }
    return { chains: routeChains(ways), names };
}

// ── Cut a line at the border of the play area ─────────────────────────────────
// Fills item.geom (and the stations' inside flags) from item.chains. Done when
// the line arrives and again whenever the play area changes.
function busRouteBuildGeom(item) {
    let inside = item.chains;
    let outside = [];
    if (gameZoneActive()) {
        inside = [];
        for (const chain of item.chains) {
            const parts = splitPathByZone(chain, gameZoneContains);
            for (const part of parts.inside) inside.push(part);
            for (const part of parts.outside) outside.push(part);
        }
    }
    item.insideChains = inside; // as [[lat, lng], …], for the questions (qgame.js)
    item.geom = { inside: inside.map(worldPath), outside: outside.map(worldPath) };
    for (const stop of item.stops) stop.inside = gameZoneContains(stop.lat, stop.lng);
    item.stopsInside = item.stops.filter((stop) => stop.inside);
    item.stopsOutside = item.stops.filter((stop) => !stop.inside);
    busRouteSortStops(item);
}

// ── Painting (called by the two canvases of mapcanvas.js) ─────────────────────
// The lines that are on the map, in the order they were added
function busRoutesDrawn() {
    return Object.values(busRouteItems).filter((item) => item.state === 'ok');
}

// Grey parts first, so that a line never disappears under another line's
// stretch outside the play area.
function busRoutePaintLines(ctx, view) {
    const items = busRoutesDrawn();
    for (const item of items) {
        canvasPaintPaths(ctx, view, item.geom.outside, {
            color: ROUTE_OUTSIDE_COLOR,
            weight: ROUTE_OUTSIDE_WEIGHT,
            opacity: 0.75,
        });
    }
    for (const item of items) {
        canvasPaintPaths(ctx, view, item.geom.inside, {
            color: item.color,
            weight: ROUTE_WEIGHT,
            opacity: 0.85,
        });
    }
}

// One dot per station: white with a ring in the line colour, grey outside the
// play area. The dots shrink when zoomed out, so a whole network stays readable.
function routeStopStyle(zoom) {
    if (zoom >= 14) return { radius: 6, weight: 3 };
    if (zoom >= 12) return { radius: 5, weight: 2.5 };
    if (zoom >= 11) return { radius: 4, weight: 2 };
    return { radius: 3, weight: 1.5 };
}

function busRoutePaintStops(ctx, view) {
    if (!showRouteStops) return;
    const style = routeStopStyle(view.zoom);
    const drawn = busRoutesDrawn();
    for (const item of drawn) {
        canvasPaintDots(ctx, view, item.stopsOutside, {
            ...style,
            color: ROUTE_OUTSIDE_COLOR,
            fill: ROUTE_OUTSIDE_FILL,
        });
    }
    // Stations the answers have ruled out: small and pale, below the others
    const small = { radius: Math.max(2, style.radius - 2), weight: 1 };
    for (const item of drawn) {
        canvasPaintDots(ctx, view, item.stopsRuledOut, {
            ...small,
            color: ROUTE_RULED_OUT_COLOR,
            fill: ROUTE_RULED_OUT_FILL,
        });
    }
    for (const item of drawn) {
        canvasPaintDots(ctx, view, item.stopsPossible, {
            ...style,
            color: item.color,
            fill: '#ffffff',
        });
    }
}

// Sort a line's stations inside the play area into those that can still be
// the hider's and those that are ruled out (stations.js decides which)
function busRouteSortStops(item) {
    item.stopsPossible = item.stopsInside.filter((stop) => !stop.station?.out);
    item.stopsRuledOut = item.stopsInside.filter((stop) => stop.station?.out);
}

function busRoutesRedraw() {
    baseCanvas.redraw();
    topCanvas.redraw();
}

// The play area changed: cut every line again.
// Several areas usually arrive in one go (a saved map), hence the timer.
let _routeZoneTimer = null;
function busRoutesZoneChanged() {
    clearTimeout(_routeZoneTimer);
    _routeZoneTimer = setTimeout(() => {
        busRoutesDrawn().forEach(busRouteBuildGeom);
        busRoutesRedraw();
        stationsChanged();
    }, 0);
}

// ── What is under the pointer? ────────────────────────────────────────────────
// pos: see mapEventPosition(); reachPx: how far off a hit still counts.
// Stations are on top, and of several the nearest counts.
function busRouteHitStop(pos, reachPx) {
    if (!showRouteStops) return null;
    const style = routeStopStyle(pos.zoom);
    const reach = (style.radius + style.weight / 2 + reachPx) * pos.perPixel;
    let nearest = reach * reach;
    let hit = null;
    const items = busRoutesDrawn();
    for (let i = items.length - 1; i >= 0; i--) {
        for (const stop of items[i].stops) {
            const dx = stop.x - pos.x;
            const dy = stop.y - pos.y;
            const d2 = dx * dx + dy * dy;
            // of equally near dots, the one painted last (the first found here)
            if (d2 < nearest || (d2 === nearest && !hit)) {
                nearest = d2;
                hit = { item: items[i], stop };
            }
        }
    }
    return hit;
}

function busRouteHitLine(pos, reachPx) {
    const items = busRoutesDrawn();
    for (const [part, weight] of [
        ['inside', ROUTE_WEIGHT],
        ['outside', ROUTE_OUTSIDE_WEIGHT],
    ]) {
        const reach = (weight / 2 + reachPx) * pos.perPixel;
        for (let i = items.length - 1; i >= 0; i--) {
            const near = (path) => pathNear(path, pos.zoom, pos.x, pos.y, reach);
            if (items[i].geom[part].some(near)) return { item: items[i] };
        }
    }
    return null;
}

// True for events on things that lie above the stations: markers, popups,
// tooltips and the map's controls. Those keep their own clicks.
function routeEventAboveStations(e) {
    return !!e.target.closest?.(
        '.leaflet-marker-pane, .leaflet-tooltip-pane, .leaflet-popup-pane, .leaflet-control-container',
    );
}

// A finger is less precise than a mouse pointer
function busRouteReach(e) {
    return e.pointerType === 'touch' || e.pointerType === 'pen' ? 10 : 4;
}

function busRouteHit(e) {
    if (!busRoutesDrawn().length || routeEventAboveStations(e)) return null;
    const pos = mapEventPosition(e);
    const reach = busRouteReach(e);
    return (
        busRouteHitStop(pos, reach) ??
        (e.target.closest?.('.leaflet-interactive') ? null : busRouteHitLine(pos, reach))
    );
}

// ── Clicks ────────────────────────────────────────────────────────────────────
// Caught before the map and its other layers see them (capture phase). A
// click on a station counts as a map click exactly at the station: whoever is
// waiting for a tap on the map (the seekers' position, a corner of the play
// area) gets the station's coordinates. If nobody is, the station's popup
// opens (stations.js). A click on a line opens the line's popup.
const routePopup = L.popup({ offset: [0, -2], maxWidth: 300, autoPanPadding: [16, 80] });

map.getContainer().addEventListener(
    'click',
    (e) => {
        if (map.dragging?.moved() || map.boxZoom?.moved()) return; // the end of a drag
        const hit = busRouteHit(e);
        if (!hit) return;
        e.stopPropagation();

        const { item, stop } = hit;
        const latlng = stop ? L.latLng(stop.lat, stop.lng) : map.mouseEventToLatLng(e);
        const containerPoint = map.latLngToContainerPoint(latlng);
        const data = {
            latlng,
            containerPoint,
            layerPoint: map.containerPointToLayerPoint(containerPoint),
            originalEvent: e,
            station: stop?.station ?? null,
            stop: stop ?? null,
        };
        map.fire('preclick', data); // closes the popup that is open
        if (mapDispatchClick(data)) return;
        if (stop) stationOpenPopup(stop, item);
        else routePopup.setLatLng(latlng).setContent(busRouteLinePopup(item)).openOn(map);
    },
    true,
);

// The lines that stop at this station: the same spot, or the same name nearby
function busRouteLinesAt(stop) {
    if (stop.station) {
        return busRoutesDrawn().filter((item) => stop.station.lines.includes(item.ref));
    }
    const name = stop.name.toLowerCase();
    return busRoutesDrawn().filter((item) =>
        item.stops.some((other) => {
            const d = stopDistanceM(stop, other);
            return (
                d <= STOP_MERGE_M ||
                (name !== '' && d <= STOP_SAME_NAME_M && other.name.toLowerCase() === name)
            );
        }),
    );
}

function busRouteLinePopup(item) {
    const shown = item.variantNames.slice(0, 6);
    const more = item.variantNames.length - shown.length;
    return `
        <div class="popup-name">${item.icon} ${t('lbl_line')} ${esc(item.ref)}</div>
        ${shown.map((name) => `<div class="popup-type">${esc(name)}</div>`).join('')}
        ${more > 0 ? `<div class="popup-type">+${more}</div>` : ''}`;
}

// ── Mouse pointer: a hand over lines and stations, and the station's name ─────
const routeTooltip = L.tooltip({ direction: 'top', offset: [0, -6] });
let _routeHoverStop = null;
let _routeHoverEvent = null;
let _routeHoverFrame = null;

function busRouteSetHover(hit) {
    map.getContainer().classList.toggle('hs-route-hover', !!hit);
    const stop = hit?.stop ?? null;
    if (stop === _routeHoverStop) return;
    _routeHoverStop = stop;
    if (stop) {
        routeTooltip
            .setLatLng([stop.lat, stop.lng])
            .setContent(
                esc(
                    stop.station ? stationName(stop.station) : stop.name || t('route_stop_unnamed'),
                ),
            )
            .addTo(map);
    } else {
        routeTooltip.remove();
    }
}

map.getContainer().addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse') return;
    _routeHoverEvent = e;
    // at most one look per frame, however fast the mouse reports
    _routeHoverFrame ??= requestAnimationFrame(() => {
        _routeHoverFrame = null;
        const event = _routeHoverEvent;
        busRouteSetHover(event.buttons === 0 ? busRouteHit(event) : null);
    });
});
map.getContainer().addEventListener('pointerleave', () => busRouteSetHover(null));

// ── Sidebar list entry (created once, re-rendered on every state change) ──────
function busRouteRenderEntry(item) {
    const list = document.getElementById('busRouteList');
    let el = document.getElementById('br-' + item.id);
    if (!el) {
        el = document.createElement('div');
        el.className = 'item';
        el.id = 'br-' + item.id;
        el.addEventListener('click', (e) => {
            if (e.target.closest('button')) return;
            if (item.bounds) map.fitBounds(L.latLngBounds(item.bounds).pad(0.05));
        });
        list.appendChild(el);
    }

    let sub;
    if (item.state === 'loading') sub = t('route_loading');
    else if (item.state === 'failed') sub = t('route_failed');
    else {
        sub = esc(item.name);
        if (item.stops.length) sub += ` · ${tf('route_stops_n', item.stops.length)}`;
    }

    el.classList.toggle('route-failed', item.state === 'failed');
    el.title = item.state === 'failed' ? (item.error ?? '') : '';
    el.innerHTML = `
        <div class="dot" style="background:${item.color};flex-shrink:0"></div>
        <div class="item-text">
            <div>${t('lbl_line')} ${esc(item.ref)}</div>
            <div class="item-sub">${sub}</div>
        </div>
        ${
            item.state === 'failed'
                ? `<button class="ghost" data-act="retry" title="${esc(t('route_retry'))}">↻</button>`
                : ''
        }
        <button class="danger" data-act="remove" title="✕">✕</button>
    `;
    el.querySelector('[data-act="remove"]').addEventListener('click', () =>
        removeBusRoute(item.id),
    );
    el.querySelector('[data-act="retry"]')?.addEventListener('click', () => {
        item.retries = 0;
        busRouteFetch(item, true);
    });
    routeCatalogSync();
}

// ── Fetch + draw the route of an existing list entry ──────────────────────────
// Resolves to 'ok' | 'notfound' | 'nogeom' | 'error' | 'removed'.
// keepFailed: leave a failed entry in the list (a line of a saved map, or one
//             picked from the list of the city's lines) instead of discarding
//             it (a line number the player just typed).
// quiet:      do not report a failure – the caller retries or reports itself.
const _routeJobs = new Set();

function busRouteFetch(item, keepFailed, { quiet = false } = {}) {
    const job = busRouteFetchNow(item, keepFailed, quiet);
    _routeJobs.add(job);
    job.finally(() => _routeJobs.delete(job));
    return job;
}

async function busRouteFetchNow(item, keepFailed, quiet) {
    item.state = 'loading';
    item.problem = null;
    item.error = null;
    busRouteRenderEntry(item);

    let problem;
    try {
        const data = await overpassFetch(busRouteQuery(item.ref));
        if (busRouteItems[item.id] !== item) return 'removed'; // removed while loading

        const relations = (data.elements ?? []).filter((el) => el.type === 'relation');
        if (!relations.length) {
            problem = 'notfound';
        } else {
            const { chains, names } = busRouteGeometry(data);
            if (!chains.length) {
                problem = 'nogeom';
            } else {
                item.chains = chains;
                item.bounds = pathsBounds(chains);
                item.variantNames = names;
                item.stops = extractRouteStops(data).map((stop) => ({
                    ...stop,
                    x: worldX(stop.lng),
                    y: worldY(stop.lat),
                    inside: true,
                }));
                item.type = relations[0].tags?.route ?? 'bus';
                item.icon = TRANSIT_ROUTE_ICONS[item.type] ?? '🚌';
                item.name = relations[0].tags?.name ?? item.ref;
                item.variants = relations.length;
                item.state = 'ok';

                busRouteBuildGeom(item);
                busRoutesRedraw();
                stationsChanged();
                busRouteRenderEntry(item);
                return 'ok';
            }
        }
    } catch (e) {
        if (busRouteItems[item.id] !== item) return 'removed';
        problem = 'error';
        item.error = e.message;
    }

    if (keepFailed) {
        item.state = 'failed';
        item.problem = problem;
        item.error ??= t('route_' + problem);
        busRouteRenderEntry(item);
        if (!quiet) busRouteReportFailure(item);
    } else {
        busRouteDiscard(item.id);
    }
    return problem;
}

// Make sure a failure is seen: open the section, say which line
function busRouteReportFailure(item) {
    revealSection(document.getElementById('br-' + item.id));
    setStatus(tf('status_route_failed', item.ref), 'error');
}

// ── Try failed lines again, once everything else has finished loading ─────────
// Called after a batch of lines was requested (a whole group ticked, a saved
// map restored). A line that Overpass could not deliver gets up to
// ROUTE_RETRY_ROUNDS further attempts; what still fails then is reported and
// keeps its ↻ button. Lines that do not exist are not retried.
// Resolves to the number of lines that are still failed.
let _routeRetryJob = null;
let _routeRetryAgain = false;

function busRouteAutoRetry() {
    _routeRetryAgain = true; // a running loop takes another look before it ends
    _routeRetryJob ??= busRouteRetryLoop();
    return _routeRetryJob;
}

function busRoutesFailed() {
    return Object.values(busRouteItems).filter((item) => item.state === 'failed');
}

async function busRouteRetryLoop() {
    // Never finish in the caller's own turn: busRouteAutoRetry() must have
    // stored this run before it can clear itself at the end.
    await null;
    let retried = false;
    while (_routeRetryAgain) {
        _routeRetryAgain = false;
        while (_routeJobs.size) await Promise.allSettled([..._routeJobs]);

        const retryable = (item) =>
            busRouteItems[item.id] === item &&
            item.state === 'failed' &&
            item.problem === 'error' &&
            item.retries < ROUTE_RETRY_ROUNDS;
        const waiting = busRoutesFailed().filter(retryable);
        if (!waiting.length) continue;

        setStatus(tf('status_routes_retrying', waiting.length), 'loading');
        await sleep(ROUTE_RETRY_DELAY_MS);
        retried = true;
        await Promise.all(
            // the pause was long enough for a line to be removed or retried by hand
            waiting.filter(retryable).map((item) => {
                item.retries++;
                return busRouteFetch(item, true, { quiet: true });
            }),
        );
        _routeRetryAgain = true;
    }
    // No await between the last look and here: a call arriving later starts anew
    _routeRetryJob = null;

    const failed = busRoutesFailed();
    if (failed.length === 1) {
        busRouteReportFailure(failed[0]);
    } else if (failed.length) {
        revealSection(document.getElementById('br-' + failed[0].id));
        setStatus(tf('status_routes_failed', failed.length), 'error');
    } else if (retried) {
        setStatus(t('status_routes_recovered'), 'ok');
    }
    return failed.length;
}

// ── Add a line by its ref ─────────────────────────────────────────────────────
// The list entry (and with it the colour) is reserved synchronously, so
// several lines restored in parallel keep their order and colours.
function busRouteAdd(ref, { keepFailed = false, quiet = false } = {}) {
    if (busRouteRefs.has(ref)) return Promise.resolve('duplicate');

    const id = ++busRouteCounter;
    const item = {
        id,
        ref,
        name: ref,
        type: 'bus',
        icon: '🚌',
        color: BUS_ROUTE_COLORS[(id - 1) % BUS_ROUTE_COLORS.length],
        chains: [],
        geom: { inside: [], outside: [] },
        bounds: null,
        stops: [],
        stopsInside: [],
        stopsOutside: [],
        stopsPossible: [],
        stopsRuledOut: [],
        variants: 0,
        variantNames: [],
        state: 'loading',
        problem: null,
        error: null,
        retries: 0,
    };
    busRouteItems[id] = item;
    busRouteRefs.add(ref);
    return busRouteFetch(item, keepFailed, { quiet });
}

// ── "Draw" button: load the line typed into the sidebar ───────────────────────
async function addBusRoute() {
    const input = document.getElementById('busRouteInput');
    const ref = input.value.trim();
    if (!ref) return;

    if (busRouteRefs.has(ref)) {
        setStatus(tf('status_route_duplicate', ref), 'error');
        return;
    }

    setStatus(tf('status_loading_route', ref), 'loading');
    const id = busRouteCounter + 1;
    const result = await busRouteAdd(ref);
    const item = busRouteItems[id];

    if (result === 'ok') {
        setStatus(tf('status_route_loaded', ref, item.variants), 'ok');
        // the next line may already have been typed
        if (input.value.trim() === ref) input.value = '';
        updatePermalink();
    } else if (result === 'notfound') {
        setStatus(tf('status_route_not_found', ref), 'error');
    } else if (result === 'nogeom') {
        setStatus(tf('status_route_no_geom', ref), 'error');
    } else if (result === 'error') {
        setStatus(t('status_err_popup'), 'error');
        showErrorPopup(tf('err_busroute', ref, busRouteLastError ?? ''));
    }
}

// Error text of the most recently discarded line (for the popup above)
let busRouteLastError = null;

// ── Remove a line without touching the saved state (failed user input) ────────
function busRouteDiscard(id) {
    const item = busRouteItems[id];
    if (!item) return;
    busRouteLastError = item.error;
    busRouteRefs.delete(item.ref);
    delete busRouteItems[id];
    busRouteGone();
    document.getElementById('br-' + id)?.remove();
    // Hand the colour back if nothing was added after this line
    if (id === busRouteCounter) busRouteCounter--;
    routeCatalogSync();
}

// ── Remove a single bus route ─────────────────────────────────────────────────
function removeBusRoute(id) {
    if (!busRouteItems[id]) return;
    const item = busRouteItems[id];
    busRouteRefs.delete(item.ref);
    delete busRouteItems[id];
    busRouteGone();
    document.getElementById('br-' + id)?.remove();
    routeCatalogSync();
    updatePermalink();
}

// A line left the map: repaint, and nothing of it may stay under the pointer
function busRouteGone() {
    busRouteSetHover(null);
    busRoutesRedraw();
    stationsChanged();
}

// ── Remove all bus routes ─────────────────────────────────────────────────────
function clearAllBusRoutes() {
    Object.keys(busRouteItems).forEach((id) => removeBusRoute(Number(id)));
}

// ── Show / hide the station dots of all lines ─────────────────────────────────
function setRouteStopsVisible(visible) {
    showRouteStops = !!visible;
    localStorage.setItem(ROUTE_STOPS_KEY, showRouteStops ? '1' : '0');
    busRouteSetHover(null);
    topCanvas.redraw();
}

// ── Re-colour existing routes after a theme change ───────────────────────────
function recolorBusRoutes() {
    const palette = COLOR_THEMES[colorMode].busRoute;
    Object.entries(busRouteItems).forEach(([id, item]) => {
        item.color = palette[(parseInt(id) - 1) % palette.length];
        const dot = document.querySelector('#br-' + id + ' .dot');
        if (dot) dot.style.background = item.color;
    });
    busRoutesRedraw();
    routeCatalogSync();
}

// ── Saved-state interface (see state.js) ──────────────────────────────────────
// A line is stored as its ref; everything else is re-derived from Overpass.
function busRouteSerialise() {
    return Object.values(busRouteItems)
        .sort((a, b) => a.id - b.id)
        .map((item) => item.ref);
}

// Failures are not reported here: state.js starts busRouteAutoRetry() once
// the whole map has been restored, and that reports what stays failed.
function busRouteAddFromSpec(ref) {
    return busRouteAdd(ref, { keepFailed: true, quiet: true });
}

function busRouteRemoveBySpec(ref) {
    const item = Object.values(busRouteItems).find((i) => i.ref === ref);
    if (item) removeBusRoute(item.id);
}
