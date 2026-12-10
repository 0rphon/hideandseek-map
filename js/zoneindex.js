'use strict';

// ── Play area geometry helpers (pure) ─────────────────────────────────────────
// buildZoneIndex() answers "is this point inside the play area?" fast enough
// to be asked for every vertex of every transit line (a city boundary has
// thousands of corners, a network hundreds of thousands of vertices).
// splitPathByZone() cuts a line where it crosses the border, so the part
// outside can be drawn grey.

// One ring ([[lng, lat], …]) → point test. The ring's edges are sorted into
// horizontal bands; a test only looks at the edges of the point's band.
function zoneRingIndex(ring) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [x, y] of ring) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
    }

    const n = ring.length;
    const bands = Math.min(512, Math.max(1, Math.ceil(n / 6)));
    const height = (maxY - minY) / bands || 1;
    const bandOf = (y) => Math.max(0, Math.min(bands - 1, Math.floor((y - minY) / height)));
    const buckets = Array.from({ length: bands }, () => []);
    for (let i = 0; i < n; i++) {
        const [x1, y1] = ring[i];
        const [x2, y2] = ring[(i + 1) % n];
        if (y1 === y2) continue; // never crossed by a horizontal ray
        const from = bandOf(Math.min(y1, y2));
        const to = bandOf(Math.max(y1, y2));
        for (let b = from; b <= to; b++) buckets[b].push(x1, y1, x2, y2);
    }

    return (x, y) => {
        if (x < minX || x > maxX || y < minY || y > maxY) return false;
        const edges = buckets[bandOf(y)];
        let inside = false;
        for (let i = 0; i < edges.length; i += 4) {
            const y1 = edges[i + 1];
            const y2 = edges[i + 3];
            if (y1 > y !== y2 > y) {
                const crossX = edges[i] + ((y - y1) / (y2 - y1)) * (edges[i + 2] - edges[i]);
                if (x < crossX) inside = !inside;
            }
        }
        return inside;
    };
}

// features: GeoJSON Polygon / MultiPolygon features (or bare geometries).
// A point is inside when any polygon's outer ring contains it – holes are
// ignored, so an enclave inside an allowed area stays allowed (the dimming
// mask in gamezone.js treats them the same way).
function buildZoneIndex(features) {
    const rings = [];
    for (const feature of features) {
        const geom = feature?.geometry ?? feature;
        const polygons =
            geom?.type === 'Polygon'
                ? [geom.coordinates]
                : geom?.type === 'MultiPolygon'
                  ? geom.coordinates
                  : [];
        for (const polygon of polygons) {
            if (polygon[0]?.length >= 3) rings.push(zoneRingIndex(polygon[0]));
        }
    }
    return {
        empty: rings.length === 0,
        contains: (lat, lng) => rings.some((ringContains) => ringContains(lng, lat)),
    };
}

// The point where the segment a→b crosses the border (a and b lie on
// different sides), found by halving the segment 18 times: far below a metre.
function zoneCrossing(a, b, aInside, contains) {
    let lo = a;
    let hi = b;
    for (let i = 0; i < 18; i++) {
        const mid = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2];
        if (contains(mid[0], mid[1]) === aInside) lo = mid;
        else hi = mid;
    }
    return [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2];
}

// path: [[lat, lng], …]; contains(lat, lng) → boolean
// Returns { inside: [path, …], outside: [path, …] }. Neighbouring pieces
// share the crossing point, so the line stays visually connected.
function splitPathByZone(path, contains) {
    const result = { inside: [], outside: [] };
    if (!path.length) return result;

    let current = [path[0]];
    let currentInside = contains(path[0][0], path[0][1]);
    const close = () => {
        if (current.length > 1) (currentInside ? result.inside : result.outside).push(current);
    };

    for (let i = 1; i < path.length; i++) {
        const point = path[i];
        const inside = contains(point[0], point[1]);
        if (inside !== currentInside) {
            const cut = zoneCrossing(path[i - 1], point, currentInside, contains);
            current.push(cut);
            close();
            current = [cut];
            currentInside = inside;
        }
        current.push(point);
    }
    close();
    return result;
}

if (typeof module !== 'undefined') {
    module.exports = { buildZoneIndex, splitPathByZone };
}
