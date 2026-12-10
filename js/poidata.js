'use strict';

// ── POI data sets for the "nearest …" questions ───────────────────────────────
// Same Nearest, Nearest POIs and Tentacles all need "every X within some
// kilometres of a point". Asking Overpass per clicked point means waiting on a
// public server in the middle of a game. Instead there is one data set per
// kind of POI, covering the city's bounding box plus a margin; it is fetched
// once (when the map is saved, see prefetch.js), cached by the server, and
// the tools filter it by distance themselves.

// The margin is the search radius of the nearest-POI tools: for any point in
// the city a circle of this size lies completely inside the data set.
const POI_AREA_MARGIN_KM = 25;
const KM_PER_DEG_LAT = 111.32;

// Data sets only exist for a "city" whose bounding box is at most this big –
// a metropolitan region. Someone searching for a whole country gets the old
// behaviour (one small query around the clicked point) instead of downloading
// every hospital of Japan.
const POI_AREA_MAX_KM2 = 25000;

// Area of a [south, north, west, east] box
function bboxAreaKm2(bbox) {
    const [south, north, west, east] = bbox;
    const midLat = ((south + north) / 2) * (Math.PI / 180);
    return (
        Math.max(0, north - south) *
        KM_PER_DEG_LAT *
        Math.max(0, east - west) *
        KM_PER_DEG_LAT *
        Math.cos(midLat)
    );
}

function poiAreaAvailable(bbox) {
    return bboxAreaKm2(bbox) <= POI_AREA_MAX_KM2;
}

// bbox: [south, north, west, east] as city.js stores it.
// Rounded outwards to 0.01°, so the query text (= the cache key) is stable.
function poiAreaBbox(bbox) {
    const [south, north, west, east] = bbox;
    const dLat = POI_AREA_MARGIN_KM / KM_PER_DEG_LAT;
    // Degrees of longitude are shortest at the edge farthest from the equator
    const farLat = Math.min(89, Math.max(Math.abs(south), Math.abs(north)) + dLat);
    const dLng = POI_AREA_MARGIN_KM / (KM_PER_DEG_LAT * Math.cos((farLat * Math.PI) / 180));
    const down = (v) => Math.floor(v * 100) / 100;
    const up = (v) => Math.ceil(v * 100) / 100;
    return [
        Math.max(-90, down(south - dLat)),
        Math.min(90, up(north + dLat)),
        Math.max(-180, down(west - dLng)),
        Math.min(180, up(east + dLng)),
    ];
}

// Is the whole circle around the point inside the data set of a city with
// this bounding box?
function poiAreaCovers(bbox, lat, lng, radiusKm) {
    if (!poiAreaAvailable(bbox)) return false;
    const [south, north, west, east] = poiAreaBbox(bbox);
    const dLat = radiusKm / KM_PER_DEG_LAT;
    const farLat = Math.min(89, Math.abs(lat) + dLat);
    const dLng = radiusKm / (KM_PER_DEG_LAT * Math.cos((farLat * Math.PI) / 180));
    return lat - dLat >= south && lat + dLat <= north && lng - dLng >= west && lng + dLng <= east;
}

// filter: Overpass tag filter(s) such as '["amenity"="hospital"]'
function poiAreaQuery(filter, areaBbox) {
    const [south, north, west, east] = areaBbox;
    const bb = `${south},${west},${north},${east}`;
    return `[out:json][timeout:90];
(
  node(${bb})${filter};
  way(${bb})${filter};
  relation(${bb})${filter};
);
out center tags;`;
}

// ── Browser side ──────────────────────────────────────────────────────────────
// query → Promise of its elements. A data set is a few hundred kB at most, so
// it is kept for the session once loaded.
const _poiAreaLoaded = new Map();

function poiAreaLoad(query) {
    let job = _poiAreaLoaded.get(query);
    if (!job) {
        job = overpassFetch(query).then((data) => data.elements ?? []);
        _poiAreaLoaded.set(query, job);
        job.catch(() => _poiAreaLoaded.delete(query)); // a failure may be retried
    }
    return job;
}

// All elements matching any of the filters within radiusKm of the point – or
// null when the city's data sets cannot answer that (no city, a "city" too big
// to have data sets, or the circle reaches beyond them); the caller then asks
// Overpass around the point.
async function poiAreaAround(filters, lat, lng, radiusKm) {
    if (!currentCity || !poiAreaCovers(currentCity.bbox, lat, lng, radiusKm)) return null;

    const area = poiAreaBbox(currentCity.bbox);
    const sets = await Promise.all(filters.map((f) => poiAreaLoad(poiAreaQuery(f, area))));
    const seen = new Set();
    const result = [];
    for (const el of sets.flat()) {
        const key = `${el.type}/${el.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const center = getElementCenter(el);
        if (center && haversineKm({ lat, lng }, center) <= radiusKm) result.push(el);
    }
    return result;
}

// Every filter the tools may ask for – what a saved map gets prefetched.
function poiAreaAllFilters() {
    const filters = new Set();
    Object.values(NC_LAYER_FILTERS).forEach((def) => def.filters.forEach((f) => filters.add(f)));
    NP_FILTERS.forEach((f) => filters.add(f));
    Object.values(TENT_TYPES).forEach((type) => filters.add(`[${type.nodeQ}]`));
    return [...filters];
}

if (typeof module !== 'undefined') {
    module.exports = {
        poiAreaBbox,
        poiAreaCovers,
        poiAreaQuery,
        poiAreaAvailable,
        bboxAreaKm2,
        POI_AREA_MARGIN_KM,
        POI_AREA_MAX_KM2,
    };
}
