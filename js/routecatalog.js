'use strict';

// ── All rail lines of a city ──────────────────────────────────────────────────
// One Overpass query lists every rail route relation inside the city (tags
// only, no geometry); parseRouteCatalog() turns the answer into groups for the
// pick list in the sidebar (routepicker.js). Pure functions, also used by the
// Node tests.

// Route kinds that are listed. Buses are left out on purpose – a city has
// hundreds of them; they stay available through the line number field.
const CATALOG_ROUTE_TYPES = ['subway', 'light_rail', 'tram', 'monorail', 'train'];

// route=train relations whose service=* is one of these are long-distance
const CATALOG_LONG_DISTANCE = new Set([
    'long_distance',
    'high_speed',
    'international',
    'national',
    'night',
    'car',
    'car_shuttle',
]);

// Groups in display order
const CATALOG_KINDS = ['subway', 'light_rail', 'tram', 'monorail', 'train', 'train_long'];

// city: { osm_type, osm_id, bbox: [south, north, west, east] } (see city.js)
function routeCatalogQuery(city) {
    const filter = `["type"="route"]["route"~"^(${CATALOG_ROUTE_TYPES.join('|')})$"]`;
    const id = Number(city.osm_id);
    if (city.osm_type === 'relation' && Number.isSafeInteger(id) && id > 0) {
        // Exactly the city: Overpass names the area of relation N 3600000000 + N
        return `[out:json][timeout:90];
area(${3600000000 + id})->.city;
rel${filter}(area.city);
out tags;`;
    }
    // A place without a boundary relation: everything in its bounding box
    const [south, north, west, east] = city.bbox;
    return `[out:json][timeout:90];
rel${filter}(${south},${west},${north},${east});
out tags;`;
}

// Overpass answer → [{ kind, lines: [{ ref, name, variants }] }]
// One entry per line number and route type (the directions and branches of a
// line are separate relations), sorted naturally: U2 before U10.
function parseRouteCatalog(data) {
    const lines = new Map(); // route type + ref → line
    for (const el of data?.elements ?? []) {
        if (el.type !== 'relation') continue;
        const tags = el.tags ?? {};
        const ref = String(tags.ref ?? '').trim();
        if (!ref || !CATALOG_ROUTE_TYPES.includes(tags.route)) continue;
        if (tags.state === 'proposed') continue;

        const key = `${tags.route}\n${ref}`;
        let line = lines.get(key);
        if (!line) {
            line = { ref, route: tags.route, name: '', variants: 0, longDistance: true };
            lines.set(key, line);
        }
        line.variants++;
        line.name ||= catalogLineName(tags);
        // A line counts as long-distance only if every variant says so
        line.longDistance &&= CATALOG_LONG_DISTANCE.has(tags.service);
    }

    const byKind = new Map(CATALOG_KINDS.map((kind) => [kind, []]));
    for (const line of lines.values()) {
        const kind = line.route === 'train' && line.longDistance ? 'train_long' : line.route;
        byKind.get(kind).push({ ref: line.ref, name: line.name, variants: line.variants });
    }

    const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
    return CATALOG_KINDS.filter((kind) => byKind.get(kind).length).map((kind) => ({
        kind,
        lines: byKind.get(kind).sort((a, b) => collator.compare(a.ref, b.ref)),
    }));
}

// Text for the tooltip of a line: its two ends, or the relation's name
function catalogLineName(tags) {
    if (tags.from && tags.to) return `${tags.from} – ${tags.to}`;
    return tags.name ?? '';
}

if (typeof module !== 'undefined') {
    module.exports = { routeCatalogQuery, parseRouteCatalog };
}
