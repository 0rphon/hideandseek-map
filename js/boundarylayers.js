'use strict';

// The lookup behind a boundary polygon – also what prefetch.js asks for
function boundaryReverseParams(latlng, zoom) {
    return { lat: latlng.lat, lon: latlng.lng, format: 'json', polygon_geojson: 1, zoom };
}

// ── Shared Nominatim polygon helper ──────────────────────────────────────────
// Fetches a reverse-geocode polygon for `latlng` at `zoom` and adds it to the
// map with `style`. Returns { layer, uid } or null on any failure.
async function nominatimBoundaryLayer(latlng, zoom, style) {
    try {
        const data = await nominatimFetch('reverse', boundaryReverseParams(latlng, zoom));
        if (!data.geojson) return null;
        return {
            layer: L.geoJSON(data.geojson, { style, interactive: false }).addTo(map),
            uid: `${data.osm_type}${data.osm_id}`,
        };
    } catch (_) {
        return null;
    }
}

// ── Admin boundary layers (Nominatim polygon) ─────────────────────────────────
const adminBoundaryMap = {}; // id → L.Layer | null
// Levels the player switched on – kept even when loading failed, so the saved
// map state never loses a level to a server hiccup (off + on retries).
const wantedBoundaries = new Set();

const ADMIN_BOUNDARY_DEFS = {
    admin1: { zoom: 14, color: '#a68500', fillOpacity: 0.2 },
    admin2: { zoom: 10, color: '#e36206', fillOpacity: 0.18 },
    admin3: { zoom: 8, color: '#2289ff', fillOpacity: 0.14 },
    admin4: { zoom: 5, color: '#ae63ff', fillOpacity: 0.1 },
};

// ── Popover toggle ────────────────────────────────────────────────────────────
function toggleBoundaryPopover() {
    document.getElementById('boundaryPopover').classList.toggle('open');
}

registerPopoverClickOutside('boundaryPopover', 'boundaryFab');

// ── Remove all boundary layers from the popover (admin levels + PLZ button) ──
// The PLZ layer itself lives in activeLayers and is removed by clearAllLayers();
// here we only reset its button state.
function clearAllBoundaryLayers() {
    [...wantedBoundaries].forEach((id) => boundarySetWanted(id, false));
    document.getElementById('bnd-plz')?.classList.remove('active');
    updatePermalink();
}

// ── Toggle a boundary layer on/off ───────────────────────────────────────────
async function toggleBoundaryLayer(id) {
    const btn = document.getElementById('bnd-' + id);

    if (id === 'plz') {
        const turnOn = !wantedLayers.has('plz');
        if (btn) btn.classList.toggle('active', turnOn);
        await toggleLayer('plz', turnOn);
        return;
    }

    const turnOn = !wantedBoundaries.has(id);
    const done = boundarySetWanted(id, turnOn);
    updatePermalink();
    await done;
}

// Switch an admin level on/off (also used when restoring a saved map state).
async function boundarySetWanted(id, on) {
    if (!Object.hasOwn(ADMIN_BOUNDARY_DEFS, id)) return;
    const btn = document.getElementById('bnd-' + id);

    if (!on) {
        wantedBoundaries.delete(id);
        if (adminBoundaryMap[id]) map.removeLayer(adminBoundaryMap[id]);
        delete adminBoundaryMap[id];
        if (btn) btn.classList.remove('active');
        return;
    }

    wantedBoundaries.add(id);
    if (btn) btn.classList.add('active');
    setStatus(t('status_admin_loading'), 'loading');

    try {
        const layer = await _loadAdminBoundaryLayer(id);
        // Switched off again (or loaded twice) while the request was running
        if (!wantedBoundaries.has(id)) {
            map.removeLayer(layer);
            return;
        }
        if (adminBoundaryMap[id]) map.removeLayer(adminBoundaryMap[id]);
        adminBoundaryMap[id] = layer;
        setStatus(t('status_ready'), '');
    } catch (e) {
        setStatus(tf('status_err', e.message), 'error');
    }
}

function boundarySerialise() {
    return [...wantedBoundaries].sort();
}

// ── Internal: fetch + draw one panel boundary layer ──────────────────────────
async function _loadAdminBoundaryLayer(id) {
    const def = ADMIN_BOUNDARY_DEFS[id];
    const ref = currentCity ?? map.getCenter();
    const result = await nominatimBoundaryLayer({ lat: ref.lat, lng: ref.lng }, def.zoom, {
        color: def.color,
        weight: 2.5,
        opacity: 0.85,
        fillColor: def.color,
        fillOpacity: def.fillOpacity,
    });
    if (!result) throw new Error(t('err_no_geojson'));
    return result.layer;
}

// ── Reload all active admin boundary layers after city change ─────────────────
async function reloadActiveBoundaryLayers() {
    const plzBtn = document.getElementById('bnd-plz');
    if (plzBtn) plzBtn.classList.toggle('active', wantedLayers.has('plz'));

    await Promise.all([...wantedBoundaries].map((id) => boundarySetWanted(id, true)));
}
