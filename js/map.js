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
// Leaflet's own: tiles (200) · overlayPane (400) · markers (600) · popups
// (700). In between, one canvas each (mapcanvas.js):
//   baseCanvas  the shading (outside the play area, and what the answers rule
//               out), the outline of the play area, the transit lines and the
//               outlines of the questions
//   topCanvas   the station dots, places, pins of the questions – above all
//               areas, so they stay visible
map.createPane('baseCanvas').style.zIndex = 350;
map.createPane('topCanvas').style.zIndex = 450;

// ── Clicks on the map ─────────────────────────────────────────────────────────
// Whoever is waiting for a tap on the map (drawing the play area, setting the
// seekers' position, adding a place) registers a handler; the first one that
// returns true has taken the click. A click on a station arrives here too,
// exactly at the station, with the station in e.station (busroutes.js).
const _mapClickHooks = [];
function addMapClickHook(fn) {
    _mapClickHooks.push(fn);
}
// True when somebody took the click
function mapDispatchClick(e) {
    for (const hook of _mapClickHooks) {
        if (hook(e)) return true;
    }
    return false;
}
map.on('click', mapDispatchClick);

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
