'use strict';

// ── Map initialisation ────────────────────────────────────────────────────────
// No +/- buttons: the map is zoomed by pinching, the mouse wheel or a double
// click, and the corner stays free.
const map = L.map('map', {
    zoomControl: false,
}).setView([50, 10], 5);

// ── Active tile layer ─────────────────────────────────────────────────────────
let currentTileLayer = L.tileLayer(TILE_LAYERS.osm.url, {
    attribution: TILE_LAYERS.osm.attr,
    maxZoom: TILE_LAYERS.osm.maxZoom,
}).addTo(map);

// ── Pane for the station dots of transit lines ───────────────────────────────
// Above the route lines and area polygons (overlayPane, 400), below markers
// and popups, so stations stay visible where several lines overlap.
map.createPane('routeStops');
map.getPane('routeStops').style.zIndex = 450;

// ── Close a popover when clicking outside it or its trigger button ────────────
function registerPopoverClickOutside(popId, fabId) {
    document.addEventListener('click', (e) => {
        const pop = document.getElementById(popId);
        const fab = document.getElementById(fabId);
        if (pop?.classList.contains('open') && !pop.contains(e.target) && !fab.contains(e.target)) {
            pop.classList.remove('open');
        }
    });
}

// ── Map click hook registry ───────────────────────────────────────────────────
// Feature files call addMapClickHook(fn) to register handlers that run before
// the default click behaviour (radius centre). A handler returning true consumes
// the click.
const _mapClickHooks = [];
function addMapClickHook(fn) {
    _mapClickHooks.push(fn);
}

// ── Switch map style ──────────────────────────────────────────────────────────
function setTileLayer(key) {
    const def = TILE_LAYERS[key];
    if (!def) return;
    map.removeLayer(currentTileLayer);
    currentTileLayer = L.tileLayer(def.url, {
        attribution: def.attr,
        maxZoom: def.maxZoom,
    }).addTo(map);
}
