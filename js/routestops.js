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

if (typeof module !== 'undefined') {
    module.exports = { extractRouteStops, collectRouteStopPoints, clusterStopPoints };
}
