'use strict';

// ── Map data for the questions ────────────────────────────────────────────────
// "Is your nearest museum the same as mine?" needs every museum of the map.
// There is one data set per kind of place (questions.js) and per level of
// administrative division, covering the play area. Each is one Overpass query
// that the server caches – fetched when the map is saved (prefetch.js), so
// that during a game it is a quick download from our own server – and each is
// only loaded on a device when a question first needs it.
//
// Places outside the play area do not exist for the game; they are left out
// here, once, so that nothing else has to think about it.
//
// Names of data sets:
//   'museum', 'water', …   a kind of place (Q_PLACES)
//   'adm:9'                the areas of OSM admin_level 9
//   'adm:0'                the national borders
//   'adm:overview'         which levels exist, and what their areas are called

/* global osmtogeojson, geoPointIndex, geoLineIndex, geoAreaIndex, geoDist, geoDest */
/* global Q_PLACES, qPlaceQuery, qAdminLevelQuery, qCountryBorderQuery, qAdminOverviewQuery */
if (typeof module !== 'undefined') {
    Object.assign(globalThis, require('./geo.js'), require('./questions.js'));
    globalThis.osmtogeojson ??= require('osmtogeojson');
}

// Two entries of the same name this close together are one place (OSM often
// has a building and a point for the same museum)
const QD_SAME_PLACE_M = 200;

// ── From Overpass answers to what the questions work with (pure) ──────────────
function qdElementCenter(el) {
    if (el.type === 'node') return typeof el.lat === 'number' ? [el.lat, el.lon] : null;
    if (el.center) return [el.center.lat, el.center.lon];
    return null;
}

// Places that count where their icon is. Only named ones: what has no name
// on the map cannot be talked about.
// inside(lat, lng): is this on the map?   off: Set of ids that do not count
// added: [{ id, name, at: [lat, lng] }] places put on the map by hand
// → { all: [{ id, name, lat, lng, off, added }], sites: those that count }
function qdSites(elements, { inside = null, off = null, added = [] } = {}) {
    const all = [];
    const seen = new Set();
    const byName = new Map();
    const push = (site) => {
        const key = site.name.toLowerCase();
        const twins = byName.get(key) ?? [];
        if (twins.some((o) => geoDist(o.lat, o.lng, site.lat, site.lng) <= QD_SAME_PLACE_M)) return;
        twins.push(site);
        byName.set(key, twins);
        all.push(site);
    };
    for (const record of added) {
        if (!record.at || !record.name) continue;
        push({
            id: 'x' + record.id,
            name: record.name,
            lat: record.at[0],
            lng: record.at[1],
            added: true,
        });
    }
    for (const el of elements) {
        const name = el.tags?.name;
        const center = qdElementCenter(el);
        if (!name || !center) continue;
        const id = el.type[0] + el.id;
        if (seen.has(id)) continue;
        seen.add(id);
        if (inside && !inside(center[0], center[1])) continue;
        push({ id, name, lat: center[0], lng: center[1] });
    }
    for (const site of all) site.off = !!off?.has(site.id);
    all.sort((a, b) => a.name.localeCompare(b.name) || a.lat - b.lat);
    const sites = all.filter((site) => !site.off);
    return { all, sites, index: geoPointIndex(sites) };
}

const qdFlip = (ring) => ring.map(([lng, lat]) => [lat, lng]);

// Lines and outlines (rivers, coasts, the shores of lakes) → { lines, polygons }
// lines:    [[[lat, lng], …], …] everything distance is measured to
// polygons: [[outer, hole, …], …] the areas among it (a point in a lake is
//           0 m from the water)
function qdShapes(data) {
    const lines = [];
    const polygons = [];
    for (const feature of osmtogeojson(data).features) {
        const geom = feature.geometry;
        if (!geom) continue;
        if (geom.type === 'LineString') lines.push(qdFlip(geom.coordinates));
        else if (geom.type === 'MultiLineString')
            geom.coordinates.forEach((c) => lines.push(qdFlip(c)));
        else if (geom.type === 'Polygon' || geom.type === 'MultiPolygon') {
            const parts = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
            for (const part of parts) {
                const rings = part.map(qdFlip);
                polygons.push(rings);
                // GeoJSON rings end where they start: as lines they are closed
                rings.forEach((ring) => lines.push(ring));
            }
        }
    }
    return { lines, polygons };
}

// Cut lines down to the map. clip(path) → [path, …] the parts on the map.
function qdLineSet(shapes, { clip = null, areas = false } = {}) {
    const lines = clip ? shapes.lines.flatMap(clip) : shapes.lines;
    return {
        lines,
        index: geoLineIndex(lines),
        areas: areas && shapes.polygons.length ? geoAreaIndex(shapes.polygons) : null,
        fill: areas ? shapes.polygons.flat() : [],
    };
}

// The areas of one admin level
// → { divisions: [{ id, name, rings, index, border, bbox }], lines, index }
function qdDivisions(data, { clip = null, lang = null } = {}) {
    const divisions = [];
    const borders = [];
    for (const feature of osmtogeojson(data).features) {
        const geom = feature.geometry;
        if (!geom || (geom.type !== 'Polygon' && geom.type !== 'MultiPolygon')) continue;
        const tags = feature.properties?.tags ?? feature.properties ?? {};
        if (tags.boundary !== 'administrative') continue;
        const parts = (geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates).map(
            (part) => part.map(qdFlip),
        );
        const rings = parts.flat();
        const index = geoAreaIndex(parts);
        divisions.push({
            id: String(feature.id ?? feature.properties?.id ?? '').replace('relation/', 'r'),
            name: (lang && tags['name:' + lang]) || tags.name || '?',
            rings,
            index,
            border: geoLineIndex(rings),
            bbox: index.bbox,
        });
        rings.forEach((ring) => borders.push(ring));
    }
    divisions.sort((a, b) => a.name.localeCompare(b.name));
    const lines = clip ? borders.flatMap(clip) : borders;
    return { divisions, lines, index: geoLineIndex(lines) };
}

// Which admin levels exist → [{ level, name, bbox: [south, west, north, east] }]
function qdOverview(data, lang = null) {
    const areas = [];
    for (const el of data.elements ?? []) {
        const level = Number(el.tags?.admin_level);
        const b = el.bounds;
        if (!Number.isInteger(level) || !b) continue;
        areas.push({
            level,
            name: (lang && el.tags['name:' + lang]) || el.tags.name,
            bbox: [b.minlat, b.minlon, b.maxlat, b.maxlon],
        });
    }
    return areas.sort((a, b) => a.level - b.level || a.name.localeCompare(b.name));
}

if (typeof module !== 'undefined') {
    module.exports = { qdSites, qdShapes, qdLineSet, qdDivisions, qdOverview };
}

// ── Browser side ──────────────────────────────────────────────────────────────

// The area the data is fetched for: the play area, or the whole city while
// there is none. [south, west, north, east], rounded (questions.js); null
// without a city.
function qDataArea() {
    const zone = gzBounds();
    if (zone) return qDataBbox(zone);
    if (!currentCity) return null;
    const [south, north, west, east] = currentCity.bbox;
    return qDataBbox([south, west, north, east]);
}

// The query behind a data set – also what prefetch.js asks the server for
function qDataQuery(name, area) {
    if (name === 'adm:overview') return qAdminOverviewQuery(area);
    if (name === 'adm:0') return qCountryBorderQuery(area);
    if (name.startsWith('adm:')) return qAdminLevelQuery(Number(name.slice(4)), area);
    return qPlaceQuery(name, area);
}

// On the map, give or take 60 m: a border that runs along the edge of the
// play area is part of the map
function qdOnMap(lat, lng) {
    if (!gameZoneActive() || gameZoneContains(lat, lng)) return true;
    for (const bearing of [0, 90, 180, 270]) {
        const p = geoDest(lat, lng, bearing, 60);
        if (gameZoneContains(p[0], p[1])) return true;
    }
    return false;
}
const qdClip = (path) => (gameZoneActive() ? splitPathByZone(path, qdOnMap).inside : [path]);

// Raw Overpass answers, kept for the session (the corrections of the players
// – a place that does not count, a place that is missing – only change what
// is made of them)
const _qdRaw = new Map();
function qdRaw(query) {
    let job = _qdRaw.get(query);
    if (!job) {
        job = overpassFetch(query);
        _qdRaw.set(query, job);
        job.catch(() => _qdRaw.delete(query)); // a failure may be retried
    }
    return job;
}

async function qdBuild(name, area) {
    const data = await qdRaw(qDataQuery(name, area));
    if (name === 'adm:overview') return qdOverview(data, _activeLang);
    if (name === 'adm:0') return { divisions: [], ...qdLineSet(qdShapes(data), { clip: qdClip }) };
    if (name.startsWith('adm:')) return qdDivisions(data, { clip: qdClip, lang: _activeLang });
    const def = Q_PLACES[name];
    if (def.lines) return qdLineSet(qdShapes(data), { clip: qdClip, areas: !!def.areas });
    return qdSites(data.elements ?? [], {
        inside: gameZoneContains,
        off: placesOffIds(name),
        added: placesAdded(name),
    });
}

// name → { state: 'loading' | 'ok' | 'failed', set, error, promise }
let _qdSets = new Map();
let _qdSignature = '';

const qDataGet = (name) => _qdSets.get(name)?.set ?? null;
const qDataState = (name) => _qdSets.get(name)?.state ?? 'none';
const qDataError = (name) => _qdSets.get(name)?.error ?? null;

// Start loading a data set (once). Resolves to it, or to null when it cannot
// be fetched – everything that shows data is told when it arrives (qgame.js).
function qDataLoad(name) {
    if (_qdAreaTimer !== null) qDataAreaCheck(); // never for the area of a moment ago
    const sets = _qdSets;
    let entry = sets.get(name);
    if (entry && entry.state !== 'failed') return entry.promise;
    const area = qDataArea();
    if (!area) return Promise.resolve(null);

    entry = { state: 'loading', set: null, error: null, promise: null };
    entry.promise = qdBuild(name, area).then(
        (set) => {
            entry.state = 'ok';
            entry.set = set;
            if (_qdSets === sets) qWorldChanged();
            return set;
        },
        (err) => {
            entry.state = 'failed';
            entry.error = err.message;
            if (_qdSets === sets) qWorldChanged();
            return null;
        },
    );
    sets.set(name, entry);
    return entry.promise;
}

// The city or the play area changed: every data set is for another area now.
// Several changes usually arrive in one go (a saved map), hence the timer.
let _qdAreaTimer = null;
function qDataAreaChanged() {
    clearTimeout(_qdAreaTimer);
    _qdAreaTimer = setTimeout(qDataAreaCheck, 0);
}

function qDataAreaCheck() {
    clearTimeout(_qdAreaTimer);
    _qdAreaTimer = null;
    const area = qDataArea();
    const signature = `${area}|${gzSerialise().join(';')}`;
    if (signature === _qdSignature) return;
    _qdSignature = signature;
    _qdSets = new Map();
    qWorldChanged();
    divisionsAreaChanged();
    placesRender();
}

// The players corrected the places of a kind: make its data set again
function qDataPlacesChanged(kind) {
    if (!_qdSets.has(kind)) return;
    _qdSets.delete(kind);
    qDataLoad(kind);
}
