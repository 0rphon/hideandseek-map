'use strict';

// ── Colour palette for route lines (kept in sync with COLOR_THEMES) ───────────
let BUS_ROUTE_COLORS = COLOR_THEMES[colorMode].busRoute;

// ── State ─────────────────────────────────────────────────────────────────────
// id → { id, ref, name, color, layers, stopLayers, stops, state, error }
// state: 'loading' | 'ok' | 'failed'. A failed entry stays in the list (and in
// the saved map state) so a flaky Overpass server never silently drops a line
// from a shared game – it can be retried with ↻.
let busRouteItems = {};
let busRouteRefs = new Set();
let busRouteCounter = 0;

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

// ── Render route geometry from Overpass result ────────────────────────────────
function renderBusRoute(data, color) {
    const layers = [];
    (data.elements ?? []).forEach((el) => {
        if (el.type !== 'relation') return;
        const name = el.tags?.name ?? el.tags?.ref ?? '';
        const icon = TRANSIT_ROUTE_ICONS[el.tags?.route] ?? '🚌';
        (el.members ?? []).forEach((m) => {
            if (m.type !== 'way' || !m.geometry?.length) return;
            // Platforms are members too – they are not part of the line
            if (/platform/.test(m.role ?? '')) return;
            const line = L.polyline(
                m.geometry.map((p) => [p.lat, p.lon]),
                { color, weight: 5, opacity: 0.85 },
            );
            line.bindPopup(`<div class="popup-name">${icon} ${esc(name)}</div>`);
            layers.push(line);
        });
    });
    return layers;
}

// ── Render one dot per station ────────────────────────────────────────────────
// White dot with a ring in the line colour, drawn in its own pane above all
// route lines so a later line never paints over an earlier line's stations.
// The dots shrink when zoomed out, so a whole network stays readable.
function routeStopStyle() {
    const z = map.getZoom();
    if (z >= 14) return { radius: 6, weight: 3 };
    if (z >= 12) return { radius: 5, weight: 2.5 };
    if (z >= 11) return { radius: 4, weight: 2 };
    return { radius: 3, weight: 1.5 };
}

map.on('zoomend', () => {
    const style = routeStopStyle();
    Object.values(busRouteItems).forEach((item) =>
        item.stopLayers.forEach((l) => {
            l.setRadius(style.radius);
            l.setStyle({ weight: style.weight });
        }),
    );
});

function renderRouteStops(item, icon) {
    const style = routeStopStyle();
    return item.stops.map((stop) => {
        const name = stop.name || t('route_stop_unnamed');
        const marker = L.circleMarker([stop.lat, stop.lng], {
            pane: 'routeStops',
            ...style,
            color: item.color,
            opacity: 1,
            fillColor: '#ffffff',
            fillOpacity: 1,
        });
        marker.bindTooltip(esc(name), { direction: 'top', offset: [0, -6] });
        marker.bindPopup(`
            <div class="popup-name">${icon} ${esc(name)}</div>
            <div class="popup-type">${t('lbl_line')} ${esc(item.ref)}</div>
            <div class="popup-coords">${stop.lat.toFixed(5)}, ${stop.lng.toFixed(5)}</div>`);
        // Clicking a station also sets the radius centre point (same as POI layers)
        marker.on('click', () => {
            setClickedPoint(L.latLng(stop.lat, stop.lng));
            setStatus(tf('status_center', name), 'ok');
        });
        return marker;
    });
}

// ── Sidebar list entry (created once, re-rendered on every state change) ──────
function busRouteRenderEntry(item) {
    const list = document.getElementById('busRouteList');
    let el = document.getElementById('br-' + item.id);
    if (!el) {
        el = document.createElement('div');
        el.className = 'radius-item';
        el.id = 'br-' + item.id;
        el.addEventListener('click', (e) => {
            if (e.target.closest('button')) return;
            const bounds = L.featureGroup(item.layers).getBounds();
            if (bounds.isValid()) map.fitBounds(bounds.pad(0.05));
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
        <div class="ri-info">
            <div>${t('lbl_line')} ${esc(item.ref)}</div>
            <div class="ri-lat">${sub}</div>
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
    el.querySelector('[data-act="retry"]')?.addEventListener('click', () =>
        busRouteFetch(item, true),
    );
    routeCatalogSync();
}

// ── Fetch + draw the route of an existing list entry ──────────────────────────
// Resolves to 'ok' | 'notfound' | 'nogeom' | 'error' | 'removed'.
// keepFailed: leave a failed entry in the list (restoring a saved map) instead
// of discarding it (a line number the player just typed).
async function busRouteFetch(item, keepFailed) {
    item.state = 'loading';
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
            const layers = renderBusRoute(data, item.color);
            if (!layers.length) {
                problem = 'nogeom';
            } else {
                item.layers = layers;
                item.stops = extractRouteStops(data);
                item.stopLayers = renderRouteStops(
                    item,
                    TRANSIT_ROUTE_ICONS[relations[0].tags?.route] ?? '🚌',
                );
                item.name = relations[0].tags?.name ?? item.ref;
                item.variants = relations.length;
                item.state = 'ok';

                item.layers.forEach((l) => l.addTo(map));
                if (showRouteStops) item.stopLayers.forEach((l) => l.addTo(map));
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
        item.error ??= t('route_' + problem);
        busRouteRenderEntry(item);
        // Make sure the failure is seen: open the section, say which line
        revealSection(document.getElementById('br-' + item.id));
        setStatus(tf('status_route_failed', item.ref), 'error');
    } else {
        busRouteDiscard(item.id);
    }
    return problem;
}

// ── Add a line by its ref ─────────────────────────────────────────────────────
// The list entry (and with it the colour) is reserved synchronously, so
// several lines restored in parallel keep their order and colours.
function busRouteAdd(ref, { keepFailed = false } = {}) {
    if (busRouteRefs.has(ref)) return Promise.resolve('duplicate');

    const id = ++busRouteCounter;
    const item = {
        id,
        ref,
        name: ref,
        color: BUS_ROUTE_COLORS[(id - 1) % BUS_ROUTE_COLORS.length],
        layers: [],
        stopLayers: [],
        stops: [],
        variants: 0,
        state: 'loading',
        error: null,
    };
    busRouteItems[id] = item;
    busRouteRefs.add(ref);
    return busRouteFetch(item, keepFailed);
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
        input.value = '';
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
    item.layers.forEach((l) => map.removeLayer(l));
    item.stopLayers.forEach((l) => map.removeLayer(l));
    delete busRouteItems[id];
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
    item.layers.forEach((l) => map.removeLayer(l));
    item.stopLayers.forEach((l) => map.removeLayer(l));
    delete busRouteItems[id];
    document.getElementById('br-' + id)?.remove();
    routeCatalogSync();
    updatePermalink();
}

// ── Remove all bus routes ─────────────────────────────────────────────────────
function clearAllBusRoutes() {
    Object.keys(busRouteItems).forEach((id) => removeBusRoute(Number(id)));
}

// ── Show / hide the station dots of all lines ─────────────────────────────────
function setRouteStopsVisible(visible) {
    showRouteStops = !!visible;
    localStorage.setItem(ROUTE_STOPS_KEY, showRouteStops ? '1' : '0');
    Object.values(busRouteItems).forEach((item) => {
        item.stopLayers.forEach((l) => (showRouteStops ? l.addTo(map) : map.removeLayer(l)));
    });
}

// ── Re-colour existing routes after a theme change ───────────────────────────
function recolorBusRoutes() {
    const palette = COLOR_THEMES[colorMode].busRoute;
    Object.entries(busRouteItems).forEach(([id, item]) => {
        const newColor = palette[(parseInt(id) - 1) % palette.length];
        item.layers.forEach((l) => l.setStyle?.({ color: newColor }));
        item.stopLayers.forEach((l) => l.setStyle?.({ color: newColor }));
        item.color = newColor;
        const dot = document.querySelector('#br-' + id + ' .dot');
        if (dot) dot.style.background = newColor;
    });
    routeCatalogSync();
}

// ── Saved-state interface (see state.js) ──────────────────────────────────────
// A line is stored as its ref; everything else is re-derived from Overpass.
function busRouteSerialise() {
    return Object.values(busRouteItems)
        .sort((a, b) => a.id - b.id)
        .map((item) => item.ref);
}

function busRouteAddFromSpec(ref) {
    return busRouteAdd(ref, { keepFailed: true });
}

function busRouteRemoveBySpec(ref) {
    const item = Object.values(busRouteItems).find((i) => i.ref === ref);
    if (item) removeBusRoute(item.id);
}
