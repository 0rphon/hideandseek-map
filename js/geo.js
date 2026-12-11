'use strict';

// ── Geometry on the globe ─────────────────────────────────────────────────────
// Pure helpers (no DOM, no Leaflet) – also loaded by the Node unit tests.
// Everything the questions need to be worked out: distances, circles, "which
// of these places is nearest", "how far is the nearest line", "which area is
// this point in" and the nearest-place cell of a place.
//
// Points are [lat, lng] in degrees, distances are metres on a sphere.

const GEO_R = 6371008.8; // mean radius of the Earth
const GEO_RAD = Math.PI / 180;
const GEO_M_PER_DEG = GEO_R * GEO_RAD; // metres per degree of latitude
const M_PER_MILE = 1609.344;

function geoDist(lat1, lng1, lat2, lng2) {
    const p1 = lat1 * GEO_RAD;
    const p2 = lat2 * GEO_RAD;
    const sp = Math.sin((p2 - p1) / 2);
    const sl = Math.sin(((lng2 - lng1) * GEO_RAD) / 2);
    const a = sp * sp + Math.cos(p1) * Math.cos(p2) * sl * sl;
    return 2 * GEO_R * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Direction from the first point to the second, degrees clockwise from north
function geoBearing(lat1, lng1, lat2, lng2) {
    const p1 = lat1 * GEO_RAD;
    const p2 = lat2 * GEO_RAD;
    const dl = (lng2 - lng1) * GEO_RAD;
    const y = Math.sin(dl) * Math.cos(p2);
    const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return (Math.atan2(y, x) / GEO_RAD + 360) % 360;
}

// The point `dist` metres from the start in the given direction
function geoDest(lat, lng, bearing, dist) {
    const p1 = lat * GEO_RAD;
    const b = bearing * GEO_RAD;
    const a = dist / GEO_R;
    const sinP2 = Math.sin(p1) * Math.cos(a) + Math.cos(p1) * Math.sin(a) * Math.cos(b);
    const p2 = Math.asin(Math.max(-1, Math.min(1, sinP2)));
    const l2 =
        lng * GEO_RAD +
        Math.atan2(Math.sin(b) * Math.sin(a) * Math.cos(p1), Math.cos(a) - Math.sin(p1) * sinP2);
    return [p2 / GEO_RAD, ((l2 / GEO_RAD + 540) % 360) - 180];
}

// A circle as a ring of n points
function geoCircle(lat, lng, radius, n = 96) {
    const ring = [];
    for (let i = 0; i < n; i++) ring.push(geoDest(lat, lng, (i * 360) / n, radius));
    return ring;
}

// ── The globe as a ball: unit vectors ─────────────────────────────────────────
function geoVec(lat, lng) {
    const p = lat * GEO_RAD;
    const l = lng * GEO_RAD;
    const c = Math.cos(p);
    return [c * Math.cos(l), c * Math.sin(l), Math.sin(p)];
}

const geoDot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// How far a point is on the `b` side of the line of equal distance between a
// and b, in metres (negative: on a's side). That line is a great circle, so
// this is exact on the sphere – no flat-map approximation.
function geoBisectorDist(lat, lng, a, b) {
    const va = geoVec(a[0], a[1]);
    const vb = geoVec(b[0], b[1]);
    const m = [vb[0] - va[0], vb[1] - va[1], vb[2] - va[2]];
    const len = Math.hypot(m[0], m[1], m[2]);
    if (len === 0) return 0;
    const s = geoDot(geoVec(lat, lng), m) / len;
    return Math.asin(Math.max(-1, Math.min(1, s))) * GEO_R;
}

// ── A flat view of the surroundings of a point ────────────────────────────────
// Gnomonic projection: every great circle is a straight line in it, so the
// border between "nearer to A" and "nearer to B" is a straight line and a
// nearest-place cell a convex polygon. Coordinates are tangents of angles;
// times GEO_R they are metres close to the centre.
function geoFrame(lat, lng) {
    const p = lat * GEO_RAD;
    const l = lng * GEO_RAD;
    const c = geoVec(lat, lng);
    const e = [-Math.sin(l), Math.cos(l), 0];
    const n = [-Math.sin(p) * Math.cos(l), -Math.sin(p) * Math.sin(l), Math.cos(p)];
    return {
        c,
        e,
        n,
        // null for points on the far half of the globe
        to(lat2, lng2) {
            const v = geoVec(lat2, lng2);
            const d = geoDot(v, c);
            return d > 1e-6 ? [geoDot(v, e) / d, geoDot(v, n) / d] : null;
        },
        from(x, y) {
            const vx = x * e[0] + y * n[0] + c[0];
            const vy = x * e[1] + y * n[1] + c[1];
            const vz = x * e[2] + y * n[2] + c[2];
            return [Math.atan2(vz, Math.hypot(vx, vy)) / GEO_RAD, Math.atan2(vy, vx) / GEO_RAD];
        },
    };
}

// Cut a convex polygon [[x, y], …] down to the half plane a·x + b·y + d ≤ 0
function clipHalfPlane(poly, a, b, d) {
    const out = [];
    for (let i = 0; i < poly.length; i++) {
        const p = poly[i];
        const q = poly[(i + 1) % poly.length];
        const fp = a * p[0] + b * p[1] + d;
        const fq = a * q[0] + b * q[1] + d;
        if (fp <= 0) out.push(p);
        if ((fp < 0 && fq > 0) || (fp > 0 && fq < 0)) {
            const k = fp / (fp - fq);
            out.push([p[0] + k * (q[0] - p[0]), p[1] + k * (q[1] - p[1])]);
        }
    }
    return out;
}

// The part of convex polygon `poly` that lies inside convex polygon `clip`
function convexIntersect(poly, clip) {
    let area2 = 0;
    for (let i = 0; i < clip.length; i++) {
        const p = clip[i];
        const q = clip[(i + 1) % clip.length];
        area2 += p[0] * q[1] - q[0] * p[1];
    }
    const sign = area2 >= 0 ? 1 : -1; // counter-clockwise: inside is on the left
    let out = poly;
    for (let i = 0; i < clip.length && out.length >= 3; i++) {
        const p = clip[i];
        const q = clip[(i + 1) % clip.length];
        // left of p→q:  (q−p) × (v−p) ≥ 0
        const a = sign * (q[1] - p[1]);
        const b = -sign * (q[0] - p[0]);
        out = clipHalfPlane(out, a, b, -(a * p[0] + b * p[1]));
    }
    return out.length >= 3 ? out : [];
}

// How far (metres) a nearest-place cell is followed from its place when
// nothing else limits it – beyond any map this tool is used for
const GEO_CELL_REACH_M = 2000000;

// The nearest-place cell of `site` among `others` (its Voronoi cell on the
// sphere), as a convex polygon in the flat view around the site:
// → { frame, poly }.
function geoCellFlat(site, others, reach = GEO_CELL_REACH_M) {
    const frame = geoFrame(site[0], site[1]);
    const h = Math.tan(reach / GEO_R);
    let poly = [
        [-h, -h],
        [h, -h],
        [h, h],
        [-h, h],
    ];
    let maxR = h * Math.SQRT2;
    const a = frame.c;
    const sorted = others
        .map((o) => ({ o, d: geoDist(site[0], site[1], o[0], o[1]) }))
        .filter((x) => x.d > 0.01) // the same spot is no rival
        .sort((x, y) => x.d - y.d);
    for (const { o, d } of sorted) {
        // The border to a rival runs half way to it: once that is beyond the
        // farthest corner, no rival that is further away can cut the cell
        if (Math.tan(Math.min(d / 2 / GEO_R, 1.5)) > maxR) break;
        const b = geoVec(o[0], o[1]);
        const m = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        poly = clipHalfPlane(poly, geoDot(frame.e, m), geoDot(frame.n, m), geoDot(frame.c, m));
        if (poly.length < 3) return { frame, poly: [] };
        maxR = 0;
        for (const [x, y] of poly) maxR = Math.max(maxR, Math.hypot(x, y));
    }
    return { frame, poly };
}

// A flat polygon back on the globe: [[lat, lng], …]. Its edges are great
// circles; long ones get points in between (every `step` metres), so that
// they are still right when a map draws them as straight lines.
function geoFlatToRing(frame, poly, step = 20000) {
    const ring = [];
    const k = step / GEO_R;
    for (let i = 0; i < poly.length; i++) {
        const p = poly[i];
        const q = poly[(i + 1) % poly.length];
        const parts = Math.min(
            400,
            Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / k)),
        );
        for (let j = 0; j < parts; j++) {
            const f = j / parts;
            ring.push(frame.from(p[0] + f * (q[0] - p[0]), p[1] + f * (q[1] - p[1])));
        }
    }
    return ring;
}

// The nearest-place cell of `site` among `others` as a ring [[lat, lng], …]
function geoCell(site, others, reach = GEO_CELL_REACH_M) {
    const { frame, poly } = geoCellFlat(site, others, reach);
    return geoFlatToRing(frame, poly);
}

// The cell of `site`, cut down to a circle around `center` (which need not be
// the site): where the tentacles question puts the hider.
function geoCellInCircle(site, others, center, radius) {
    const { frame, poly } = geoCellFlat(site, others, radius * 4 + 1000);
    if (!poly.length) return [];
    const circle = geoCircle(center[0], center[1], radius, 120).map((p) => frame.to(p[0], p[1]));
    if (circle.some((p) => !p)) return [];
    return geoFlatToRing(frame, convexIntersect(poly, circle), 2000);
}

// ── Nearest of many points ────────────────────────────────────────────────────
// points: [{ lat, lng, … }]. The points are sorted into a grid, so a search
// only looks at the cells around the place asked about.
function geoPointIndex(points) {
    const n = points.length;
    const empty = { size: 0, nearest: () => null, within: () => [] };
    if (!n) return empty;

    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLng = Infinity;
    let maxLng = -Infinity;
    for (const p of points) {
        if (p.lat < minLat) minLat = p.lat;
        if (p.lat > maxLat) maxLat = p.lat;
        if (p.lng < minLng) minLng = p.lng;
        if (p.lng > maxLng) maxLng = p.lng;
    }
    const midCos = Math.cos(((minLat + maxLat) / 2) * GEO_RAD);
    const farCos = Math.cos(Math.min(89, Math.max(Math.abs(minLat), Math.abs(maxLat))) * GEO_RAD);
    const heightM = (maxLat - minLat) * GEO_M_PER_DEG;
    const widthM = (maxLng - minLng) * GEO_M_PER_DEG * midCos;
    const cell = Math.min(50000, Math.max(150, Math.sqrt((heightM * widthM) / n) * 1.5));
    const dLat = cell / GEO_M_PER_DEG;
    const dLng = cell / (GEO_M_PER_DEG * midCos);
    const cols = Math.floor((maxLng - minLng) / dLng) + 1;
    const rows = Math.floor((maxLat - minLat) / dLat) + 1;
    // The narrowest a cell gets anywhere in the grid, in metres
    const cellMin = Math.min(cell, dLng * GEO_M_PER_DEG * farCos);

    const grid = new Map();
    points.forEach((p, i) => {
        const key =
            Math.floor((p.lat - minLat) / dLat) * cols + Math.floor((p.lng - minLng) / dLng);
        const list = grid.get(key);
        if (list) list.push(i);
        else grid.set(key, [i]);
    });

    const bruteNearest = (lat, lng, skip) => {
        let best = -1;
        let bestD = Infinity;
        for (let i = 0; i < n; i++) {
            if (skip && skip(points[i], i)) continue;
            const d = geoDist(lat, lng, points[i].lat, points[i].lng);
            if (d < bestD) {
                bestD = d;
                best = i;
            }
        }
        return best < 0 ? null : { i: best, d: bestD, point: points[best] };
    };

    // The nearest point → { i, d, point }, or null when there is none.
    // skip(point, i): leave these out.
    function nearest(lat, lng, skip = null) {
        const cx = Math.floor((lng - minLng) / dLng);
        const cy = Math.floor((lat - minLat) / dLat);
        if (cx < 0 || cx >= cols || cy < 0 || cy >= rows) return bruteNearest(lat, lng, skip);

        let best = -1;
        let bestD = Infinity;
        const visit = (x, y) => {
            if (x < 0 || x >= cols || y < 0 || y >= rows) return;
            const list = grid.get(y * cols + x);
            if (!list) return;
            for (const i of list) {
                if (skip && skip(points[i], i)) continue;
                const d = geoDist(lat, lng, points[i].lat, points[i].lng);
                if (d < bestD || (d === bestD && i < best)) {
                    bestD = d;
                    best = i;
                }
            }
        };
        const maxRing = Math.max(cols, rows);
        for (let k = 0; k <= maxRing; k++) {
            if (k === 0) visit(cx, cy);
            else {
                for (let x = cx - k; x <= cx + k; x++) {
                    visit(x, cy - k);
                    visit(x, cy + k);
                }
                for (let y = cy - k + 1; y <= cy + k - 1; y++) {
                    visit(cx - k, y);
                    visit(cx + k, y);
                }
            }
            // Whatever lies beyond ring k is at least k cells away
            if (bestD <= k * cellMin) break;
        }
        return best < 0 ? null : { i: best, d: bestD, point: points[best] };
    }

    // All points within `radius` metres → [{ i, d, point }], nearest first
    function within(lat, lng, radius) {
        const found = [];
        const reachLat = radius / GEO_M_PER_DEG;
        const reachLng = radius / (GEO_M_PER_DEG * Math.max(0.01, farCos));
        const x0 = Math.max(0, Math.floor((lng - reachLng - minLng) / dLng));
        const x1 = Math.min(cols - 1, Math.floor((lng + reachLng - minLng) / dLng));
        const y0 = Math.max(0, Math.floor((lat - reachLat - minLat) / dLat));
        const y1 = Math.min(rows - 1, Math.floor((lat + reachLat - minLat) / dLat));
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                const list = grid.get(y * cols + x);
                if (!list) continue;
                for (const i of list) {
                    const d = geoDist(lat, lng, points[i].lat, points[i].lng);
                    if (d <= radius) found.push({ i, d, point: points[i] });
                }
            }
        }
        return found.sort((a, b) => a.d - b.d || a.i - b.i);
    }

    return { size: n, nearest, within };
}

// ── Distance to the nearest of many lines ─────────────────────────────────────
// lines: [[[lat, lng], …], …]. → { size, nearest(lat, lng, maxDist) } where
// nearest answers { d, line } (line: index into `lines`) or null when no line
// is within maxDist.
function geoLineIndex(lines) {
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLng = Infinity;
    let maxLng = -Infinity;
    let count = 0;
    let lengthM = 0;
    for (const line of lines) {
        for (let i = 0; i < line.length; i++) {
            const [lat, lng] = line[i];
            if (lat < minLat) minLat = lat;
            if (lat > maxLat) maxLat = lat;
            if (lng < minLng) minLng = lng;
            if (lng > maxLng) maxLng = lng;
            if (i) {
                count++;
                lengthM += geoDist(line[i - 1][0], line[i - 1][1], lat, lng);
            }
        }
    }
    if (!count) return { size: 0, nearest: () => null };

    const midCos = Math.cos(((minLat + maxLat) / 2) * GEO_RAD);
    const farCos = Math.cos(Math.min(89, Math.max(Math.abs(minLat), Math.abs(maxLat))) * GEO_RAD);
    const heightM = (maxLat - minLat) * GEO_M_PER_DEG;
    const widthM = (maxLng - minLng) * GEO_M_PER_DEG * midCos;
    // Cells about as big as the gaps between the lines, a quarter of a
    // million of them at most
    let cell = Math.max(120, (heightM * widthM) / Math.max(lengthM, 1));
    cell = Math.max(cell, Math.sqrt((heightM * widthM) / 250000));
    const dLat = cell / GEO_M_PER_DEG;
    const dLng = cell / (GEO_M_PER_DEG * midCos);
    const cols = Math.floor((maxLng - minLng) / dLng) + 1;
    const rows = Math.floor((maxLat - minLat) / dLat) + 1;
    const cellMin = Math.min(cell, dLng * GEO_M_PER_DEG * farCos);

    // Segments as lat1, lng1, lat2, lng2 – long ones in pieces, so that each
    // piece only touches a few cells
    const seg = [];
    const owner = [];
    const grid = new Map();
    const add = (lat1, lng1, lat2, lng2, line) => {
        const index = owner.length;
        seg.push(lat1, lng1, lat2, lng2);
        owner.push(line);
        const x0 = Math.floor((Math.min(lng1, lng2) - minLng) / dLng);
        const x1 = Math.floor((Math.max(lng1, lng2) - minLng) / dLng);
        const y0 = Math.floor((Math.min(lat1, lat2) - minLat) / dLat);
        const y1 = Math.floor((Math.max(lat1, lat2) - minLat) / dLat);
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                const key = y * cols + x;
                const list = grid.get(key);
                if (list) list.push(index);
                else grid.set(key, [index]);
            }
        }
    };
    lines.forEach((line, lineIndex) => {
        for (let i = 1; i < line.length; i++) {
            const [lat1, lng1] = line[i - 1];
            const [lat2, lng2] = line[i];
            const spanLat = Math.abs(lat2 - lat1) / dLat;
            const spanLng = Math.abs(lng2 - lng1) / dLng;
            const parts = Math.min(2000, Math.max(1, Math.ceil(Math.max(spanLat, spanLng) / 2)));
            for (let j = 0; j < parts; j++) {
                const f0 = j / parts;
                const f1 = (j + 1) / parts;
                add(
                    lat1 + f0 * (lat2 - lat1),
                    lng1 + f0 * (lng2 - lng1),
                    lat1 + f1 * (lat2 - lat1),
                    lng1 + f1 * (lng2 - lng1),
                    lineIndex,
                );
            }
        }
    });

    // Distance to one segment, in a flat view around the point
    const segDist = (lat, lng, kx, i) => {
        const ax = (seg[i * 4 + 1] - lng) * kx;
        const ay = (seg[i * 4] - lat) * GEO_M_PER_DEG;
        const bx = (seg[i * 4 + 3] - lng) * kx;
        const by = (seg[i * 4 + 2] - lat) * GEO_M_PER_DEG;
        const dx = bx - ax;
        const dy = by - ay;
        const len2 = dx * dx + dy * dy;
        const f = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
        return Math.hypot(ax + f * dx, ay + f * dy);
    };

    // only(line): look at these lines alone
    function nearest(lat, lng, maxDist = Infinity, only = null) {
        const kx = GEO_M_PER_DEG * Math.cos(lat * GEO_RAD);
        let best = -1;
        let bestD = Infinity;
        const consider = (i) => {
            if (only && !only(owner[i])) return;
            const d = segDist(lat, lng, kx, i);
            if (d < bestD) {
                bestD = d;
                best = i;
            }
        };

        const cx = Math.floor((lng - minLng) / dLng);
        const cy = Math.floor((lat - minLat) / dLat);
        if (cx < 0 || cx >= cols || cy < 0 || cy >= rows) {
            for (let i = 0; i < owner.length; i++) consider(i);
        } else {
            const visit = (x, y) => {
                if (x < 0 || x >= cols || y < 0 || y >= rows) return;
                const list = grid.get(y * cols + x);
                if (list) for (const i of list) consider(i);
            };
            const maxRing = Math.max(cols, rows);
            for (let k = 0; k <= maxRing; k++) {
                if (k === 0) visit(cx, cy);
                else {
                    for (let x = cx - k; x <= cx + k; x++) {
                        visit(x, cy - k);
                        visit(x, cy + k);
                    }
                    for (let y = cy - k + 1; y <= cy + k - 1; y++) {
                        visit(cx - k, y);
                        visit(cx + k, y);
                    }
                }
                if (bestD <= k * cellMin || k * cellMin > maxDist) break;
            }
        }
        return best < 0 || bestD > maxDist ? null : { d: bestD, line: owner[best] };
    }

    return { size: owner.length, nearest };
}

// ── "Is this point inside?" for areas with holes ──────────────────────────────
// One ring [[lat, lng], …] → test(lat, lng). The ring's edges are sorted into
// bands of latitude; a test only looks at the edges of the point's band.
function geoRingTest(ring) {
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLng = Infinity;
    let maxLng = -Infinity;
    for (const [lat, lng] of ring) {
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
        if (lng < minLng) minLng = lng;
        if (lng > maxLng) maxLng = lng;
    }
    const n = ring.length;
    const bands = Math.min(512, Math.max(1, Math.ceil(n / 6)));
    const height = (maxLat - minLat) / bands || 1;
    const bandOf = (lat) => Math.max(0, Math.min(bands - 1, Math.floor((lat - minLat) / height)));
    const buckets = Array.from({ length: bands }, () => []);
    for (let i = 0; i < n; i++) {
        const [lat1, lng1] = ring[i];
        const [lat2, lng2] = ring[(i + 1) % n];
        if (lat1 === lat2) continue;
        const from = bandOf(Math.min(lat1, lat2));
        const to = bandOf(Math.max(lat1, lat2));
        for (let b = from; b <= to; b++) buckets[b].push(lng1, lat1, lng2, lat2);
    }
    return (lat, lng) => {
        if (lat < minLat || lat > maxLat || lng < minLng || lng > maxLng) return false;
        const edges = buckets[bandOf(lat)];
        let inside = false;
        for (let i = 0; i < edges.length; i += 4) {
            const y1 = edges[i + 1];
            const y2 = edges[i + 3];
            if (y1 > lat !== y2 > lat) {
                const crossX = edges[i] + ((lat - y1) / (y2 - y1)) * (edges[i + 2] - edges[i]);
                if (lng < crossX) inside = !inside;
            }
        }
        return inside;
    };
}

// polygons: [[outer, hole, …], …] with rings as [[lat, lng], …]
// → { contains(lat, lng), bbox: [south, west, north, east] }
function geoAreaIndex(polygons) {
    const tests = [];
    const bbox = [Infinity, Infinity, -Infinity, -Infinity];
    for (const polygon of polygons) {
        if (!polygon[0] || polygon[0].length < 3) continue;
        for (const [lat, lng] of polygon[0]) {
            if (lat < bbox[0]) bbox[0] = lat;
            if (lng < bbox[1]) bbox[1] = lng;
            if (lat > bbox[2]) bbox[2] = lat;
            if (lng > bbox[3]) bbox[3] = lng;
        }
        tests.push(polygon.filter((ring) => ring.length >= 3).map(geoRingTest));
    }
    return {
        bbox,
        contains(lat, lng) {
            if (lat < bbox[0] || lat > bbox[2] || lng < bbox[1] || lng > bbox[3]) return false;
            return tests.some(
                ([outer, ...holes]) => outer(lat, lng) && !holes.some((hole) => hole(lat, lng)),
            );
        },
    };
}

// ── Showing distances ─────────────────────────────────────────────────────────
// metric:   "350 m", "4.8 km"       imperial: "1,150 ft", "3 mi"
function geoFormatDist(metres, imperial = false) {
    const round = (v) => (v >= 100 ? Math.round(v) : v >= 10 ? +v.toFixed(1) : +v.toFixed(2));
    if (imperial) {
        const miles = metres / M_PER_MILE;
        if (miles < 0.19) return `${Math.round(metres / 0.3048)} ft`;
        return `${round(miles)} mi`;
    }
    if (metres < 995) return `${Math.round(metres)} m`;
    return `${round(metres / 1000)} km`;
}

if (typeof module !== 'undefined') {
    module.exports = {
        GEO_R,
        GEO_M_PER_DEG,
        M_PER_MILE,
        geoDist,
        geoBearing,
        geoDest,
        geoCircle,
        geoVec,
        geoBisectorDist,
        geoFrame,
        clipHalfPlane,
        convexIntersect,
        geoCellFlat,
        geoFlatToRing,
        geoCell,
        geoCellInCircle,
        geoPointIndex,
        geoLineIndex,
        geoRingTest,
        geoAreaIndex,
        geoFormatDist,
    };
}
