'use strict';

// ── Stations along a transit line ─────────────────────────────────────────────
// Pure helpers (no DOM, no Leaflet) that turn the Overpass answer for a route
// into one dot per station. Also loaded by the Node unit tests.
//
// A route relation lists its stops as members: stop positions on the track
// (role "stop…") and platforms next to it (role "platform…"), once per
// direction and variant. Drawing each of them would put two to six dots on
// every station, so nearby members are merged:
//   – anything within STOP_MERGE_M of each other is the same station
//     (stop position + its platform, both directions of a subway station)
//   – members with the same name within STOP_SAME_NAME_M are the same station
//     too (bus stops for opposite directions are often staggered along a road)
const STOP_MERGE_M = 60;
const STOP_SAME_NAME_M = 400;

function stopDistanceM(a, b) {
    const dLat = (b.lat - a.lat) * 111320;
    const dLng = (b.lng - a.lng) * 111320 * Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
    return Math.sqrt(dLat * dLat + dLng * dLng);
}

// Raw stop/platform members of all route relations in an Overpass response.
// → [{ name, lat, lng, isStop }]
function collectRouteStopPoints(data) {
    const elements = data?.elements ?? [];
    const byKey = new Map();
    for (const el of elements) {
        if (el.type === 'node' || el.type === 'way') byKey.set(`${el.type}/${el.id}`, el);
    }

    const points = [];
    const seen = new Set();
    for (const rel of elements) {
        if (rel.type !== 'relation') continue;
        for (const m of rel.members ?? []) {
            if (m.type !== 'node' && m.type !== 'way') continue;
            const role = m.role ?? '';
            const el = byKey.get(`${m.type}/${m.ref}`);
            const tags = el?.tags ?? {};

            const isStop = /stop/.test(role);
            const isPlatform = /platform/.test(role);
            // Old-style relations sometimes list their stops without a role
            const untaggedRoleStop =
                m.type === 'node' &&
                role === '' &&
                (tags.public_transport ||
                    tags.highway === 'bus_stop' ||
                    ['stop', 'halt', 'station', 'tram_stop'].includes(tags.railway));
            if (!isStop && !isPlatform && !untaggedRoleStop) continue;

            const key = `${m.type}/${m.ref}`;
            if (seen.has(key)) continue;

            const lat = el?.lat ?? el?.center?.lat ?? m.lat;
            const lng = el?.lon ?? el?.center?.lon ?? m.lon;
            if (typeof lat !== 'number' || typeof lng !== 'number') continue;

            seen.add(key);
            points.push({
                name: String(tags.name ?? '').trim(),
                lat,
                lng,
                isStop: isStop || !!untaggedRoleStop,
            });
        }
    }
    return points;
}

// Merge raw points into stations. → [{ name, lat, lng }] sorted by name
function clusterStopPoints(points) {
    const parent = points.map((_, i) => i);
    const find = (i) => {
        while (parent[i] !== i) {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }
        return i;
    };

    for (let i = 0; i < points.length; i++) {
        for (let j = i + 1; j < points.length; j++) {
            const d = stopDistanceM(points[i], points[j]);
            const sameName =
                points[i].name !== '' &&
                points[i].name.toLowerCase() === points[j].name.toLowerCase();
            if (d <= STOP_MERGE_M || (sameName && d <= STOP_SAME_NAME_M)) {
                parent[find(i)] = find(j);
            }
        }
    }

    const groups = new Map();
    points.forEach((p, i) => {
        const root = find(i);
        if (!groups.has(root)) groups.set(root, []);
        groups.get(root).push(p);
    });

    const stations = [];
    for (const group of groups.values()) {
        // Stop positions sit on the line itself – prefer them for the dot
        const stops = group.filter((p) => p.isStop);
        const anchor = stops.length ? stops : group;
        const lat = anchor.reduce((s, p) => s + p.lat, 0) / anchor.length;
        const lng = anchor.reduce((s, p) => s + p.lng, 0) / anchor.length;

        // Most frequent name; stop positions win ties because they come first
        const counts = new Map();
        for (const p of [...stops, ...group.filter((q) => !q.isStop)]) {
            if (p.name) counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
        }
        let name = '';
        let best = 0;
        for (const [n, c] of counts) {
            if (c > best) {
                best = c;
                name = n;
            }
        }
        stations.push({ name, lat, lng });
    }

    return stations.sort((a, b) => a.name.localeCompare(b.name) || a.lat - b.lat || a.lng - b.lng);
}

function extractRouteStops(data) {
    return clusterStopPoints(collectRouteStopPoints(data));
}

// ── The stations of the whole map ─────────────────────────────────────────────
// Every line brings its own stops; a station where several lines meet is in
// each of them. For the game there has to be one entry per station – "the
// stations a hider can be at" – so the stops of all lines are merged by the
// same two rules as above.
// lines: [{ ref, stops: [{ name, lat, lng }, …] }, …]
// → [{ id, name, lat, lng, lines: [ref, …], spread, stops: [stop, …] }]
//   lat / lng: the middle of its stops; spread: how far (m) the farthest of
//   them is from there; id: its position, stable while the lines stay the same
function mergeLineStations(lines) {
    const entries = [];
    for (const line of lines) {
        for (const stop of line.stops) entries.push({ stop, ref: line.ref });
    }
    if (!entries.length) return [];

    const parent = entries.map((_, i) => i);
    const find = (i) => {
        while (parent[i] !== i) {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }
        return i;
    };

    // Only stops in the same or a neighbouring cell can be near enough
    const midLat = entries.reduce((s, e) => s + e.stop.lat, 0) / entries.length;
    const dLat = STOP_SAME_NAME_M / 111320;
    const dLng = STOP_SAME_NAME_M / (111320 * Math.max(0.05, Math.cos((midLat * Math.PI) / 180)));
    const cells = new Map();
    const cellOf = (stop) => [Math.floor(stop.lat / dLat), Math.floor(stop.lng / dLng)];
    entries.forEach((entry, i) => {
        const [cy, cx] = cellOf(entry.stop);
        const name = entry.stop.name.toLowerCase();
        for (let y = cy - 1; y <= cy + 1; y++) {
            for (let x = cx - 1; x <= cx + 1; x++) {
                for (const j of cells.get(`${y}/${x}`) ?? []) {
                    const other = entries[j].stop;
                    const d = stopDistanceM(entry.stop, other);
                    const sameName = name !== '' && other.name.toLowerCase() === name;
                    if (d <= STOP_MERGE_M || (sameName && d <= STOP_SAME_NAME_M)) {
                        parent[find(i)] = find(j);
                    }
                }
            }
        }
        const key = `${cy}/${cx}`;
        if (cells.has(key)) cells.get(key).push(i);
        else cells.set(key, [i]);
    });

    const groups = new Map();
    entries.forEach((entry, i) => {
        const root = find(i);
        if (!groups.has(root)) groups.set(root, []);
        groups.get(root).push(entry);
    });

    const stations = [];
    for (const group of groups.values()) {
        const lat = group.reduce((s, e) => s + e.stop.lat, 0) / group.length;
        const lng = group.reduce((s, e) => s + e.stop.lng, 0) / group.length;
        const counts = new Map();
        for (const { stop } of group) {
            if (stop.name) counts.set(stop.name, (counts.get(stop.name) ?? 0) + 1);
        }
        let name = '';
        let best = 0;
        for (const [n, c] of counts) {
            if (c > best) {
                best = c;
                name = n;
            }
        }
        stations.push({
            id: `${lat.toFixed(5)},${lng.toFixed(5)}`,
            name,
            lat,
            lng,
            lines: [...new Set(group.map((e) => e.ref))],
            spread: Math.max(...group.map((e) => stopDistanceM({ lat, lng }, e.stop))),
            stops: group.map((e) => e.stop),
        });
    }
    return stations.sort((a, b) => a.name.localeCompare(b.name) || a.lat - b.lat || a.lng - b.lng);
}

if (typeof module !== 'undefined') {
    module.exports = {
        extractRouteStops,
        collectRouteStopPoints,
        clusterStopPoints,
        mergeLineStations,
        stopDistanceM,
    };
}
