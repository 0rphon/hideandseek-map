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

// ── Panes: what is drawn above what ───────────────────────────────────────────
// Leaflet's own: tiles (200) · overlayPane (400: radii, question shading, POI
// areas, …) · markers (600) · popups (700). In between, one canvas each
// (mapcanvas.js):
//   baseCanvas  the play area (its outline, and the dimming of what is
//               outside) and on top of it the transit lines, whose grey parts
//               outside the play area stay readable that way – all of it
//               below what the questions draw
//   topCanvas   the station dots – above all areas, so stations stay visible
map.createPane('baseCanvas').style.zIndex = 350;
map.createPane('topCanvas').style.zIndex = 450;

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
