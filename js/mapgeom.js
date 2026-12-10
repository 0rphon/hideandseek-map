'use strict';

// ── Map geometry prepared for fast drawing (pure) ─────────────────────────────
// A rail network is a lot of geometry: Berlin's 49 lines arrive from Overpass
// as 11,666 short ways with 102,379 points, most of them far below a pixel
// apart at the zoom levels the map is used at. Handing each way to the
// browser as its own shape made every zoom step a noticeable pause.
// So a line is prepared once, when it is loaded:
//   – ways listed by several directions / branches of the line are kept once
//   – ways are joined end to end into long chains
//   – coordinates are stored as "world" coordinates: Web Mercator scaled to
//     0…1, so that drawing at any zoom is a multiplication, not a projection
//   – per zoom level a chain is thinned out to what a pixel can show
//     (worked out on first use, then kept)
// The border of the play area is kept the same way. mapcanvas.js draws the
// result. Also loaded by the Node unit tests.

const WORLD_MAX_LAT = 85.0511287798;
// How far a thinned-out chain may stray from the real one, in screen pixels
const MAP_LOD_PX = 0.8;

function worldX(lng) {
    return (lng + 180) / 360;
}

function worldY(lat) {
    const clamped = Math.max(-WORLD_MAX_LAT, Math.min(WORLD_MAX_LAT, lat));
    const sin = Math.sin((clamped * Math.PI) / 180);
    return 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI);
}

// World units per screen pixel at a zoom level (tiles are 256 px)
function worldPerPixel(zoom) {
    return 1 / (256 * 2 ** zoom);
}

// ── Each way once ─────────────────────────────────────────────────────────────
// ways: [{ id, points: [[lat, lng], …] }]. The two directions of a line
// usually list the same track ways on shared sections; ways without an id are
// compared by their shape.
function uniqueWays(ways) {
    const seen = new Set();
    const paths = [];
    for (const way of ways) {
        const points = way.points;
        if (!points || points.length < 2) continue;
        let key = way.id;
        if (key === undefined || key === null) {
            const a = points[0];
            const b = points[points.length - 1];
            const mid = points[points.length >> 1];
            const ends = [`${a[0]},${a[1]}`, `${b[0]},${b[1]}`].sort();
            key = `${ends[0]}|${ends[1]}|${mid[0]},${mid[1]}|${points.length}`;
        }
        if (seen.has(key)) continue;
        seen.add(key);
        paths.push(points);
    }
    return paths;
}

// ── Join paths that meet end to end ───────────────────────────────────────────
// paths: [[[lat, lng], …], …] → fewer, longer paths covering the same ground.
// Where more than two paths meet (a branch), one of them goes on and the
// others start chains of their own.
function stitchPaths(paths) {
    const keyOf = (point) => `${point[0]},${point[1]}`;
    const ends = new Map(); // end point → indices of the paths starting or ending there
    paths.forEach((path, i) => {
        for (const point of [path[0], path[path.length - 1]]) {
            const key = keyOf(point);
            if (!ends.has(key)) ends.set(key, []);
            ends.get(key).push(i);
        }
    });

    const used = new Array(paths.length).fill(false);
    // The unused path that goes on from `point`, turned so that it starts there
    const next = (point) => {
        const key = keyOf(point);
        for (const i of ends.get(key) ?? []) {
            if (used[i]) continue;
            used[i] = true;
            const path = paths[i];
            return keyOf(path[0]) === key ? path : [...path].reverse();
        }
        return null;
    };

    const chains = [];
    paths.forEach((path, i) => {
        if (used[i]) return;
        used[i] = true;

        const chain = [...path];
        for (let more; (more = next(chain[chain.length - 1]));) {
            for (let j = 1; j < more.length; j++) chain.push(more[j]);
        }
        // … and backwards from where it started
        const before = [];
        let first = chain[0];
        for (let more; (more = next(first));) {
            for (let j = 1; j < more.length; j++) before.push(more[j]);
            first = more[more.length - 1];
        }
        chains.push(before.length ? [...before.reverse(), ...chain] : chain);
    });
    return chains;
}

// ways → the chains of a line: [[[lat, lng], …], …]
function routeChains(ways) {
    return stitchPaths(uniqueWays(ways));
}

// ── A path in world coordinates ───────────────────────────────────────────────
// path: [[lat, lng], …] → { xy, box, lods }
//   xy:   Float64Array [x0, y0, x1, y1, …]
//   box:  [minX, minY, maxX, maxY]
//   lods: zoom level → thinned-out xy (filled by pathAtZoom)
function worldPath(path) {
    const xy = new Float64Array(path.length * 2);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < path.length; i++) {
        const x = worldX(path[i][1]);
        const y = worldY(path[i][0]);
        xy[2 * i] = x;
        xy[2 * i + 1] = y;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
    }
    return { xy, box: [minX, minY, maxX, maxY], lods: new Map() };
}

function segmentDistance2(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const ex = px - ax - t * dx;
    const ey = py - ay - t * dy;
    return ex * ex + ey * ey;
}

// ── Thin out a path (Douglas–Peucker) ─────────────────────────────────────────
// Drops every point that lies within `tolerance` of the line through the
// points that are kept. Both ends always stay.
function simplifyXY(xy, tolerance) {
    const n = xy.length / 2;
    if (n <= 2) return xy;

    const keep = new Uint8Array(n);
    keep[0] = 1;
    keep[n - 1] = 1;
    let kept = 2;
    const tol2 = tolerance * tolerance;
    const stack = [0, n - 1];
    while (stack.length) {
        const last = stack.pop();
        const first = stack.pop();
        const ax = xy[2 * first];
        const ay = xy[2 * first + 1];
        const bx = xy[2 * last];
        const by = xy[2 * last + 1];
        let worst = tol2;
        let index = -1;
        for (let i = first + 1; i < last; i++) {
            const d2 = segmentDistance2(xy[2 * i], xy[2 * i + 1], ax, ay, bx, by);
            if (d2 > worst) {
                worst = d2;
                index = i;
            }
        }
        if (index !== -1) {
            keep[index] = 1;
            kept++;
            stack.push(first, index, index, last);
        }
    }
    if (kept === n) return xy;

    const out = new Float64Array(kept * 2);
    let o = 0;
    for (let i = 0; i < n; i++) {
        if (!keep[i]) continue;
        out[o++] = xy[2 * i];
        out[o++] = xy[2 * i + 1];
    }
    return out;
}

// The coordinates of a path to use at a zoom level
function pathAtZoom(path, zoom) {
    const level = Math.max(0, Math.min(22, Math.round(zoom)));
    let xy = path.lods.get(level);
    if (!xy) {
        xy = simplifyXY(path.xy, MAP_LOD_PX * worldPerPixel(level));
        path.lods.set(level, xy);
    }
    return xy;
}

// Is the point (x, y) within `reach` (world units) of the path as it is
// drawn at this zoom level?
function pathNear(path, zoom, x, y, reach) {
    const box = path.box;
    if (x < box[0] - reach || x > box[2] + reach || y < box[1] - reach || y > box[3] + reach) {
        return false;
    }
    const xy = pathAtZoom(path, zoom);
    const reach2 = reach * reach;
    for (let i = 2; i < xy.length; i += 2) {
        if (segmentDistance2(x, y, xy[i - 2], xy[i - 1], xy[i], xy[i + 1]) <= reach2) return true;
    }
    return false;
}

// ── Clipping to the painted area ──────────────────────────────────────────────
// Zoomed in, a line or a border runs far beyond the canvas. Coordinates tens
// of thousands of pixels off are slow to paint and can come out wrong, so
// only the part inside a box is handed to the canvas.

// The part of the segment a→b inside the box [left, top, right, bottom]:
// [ax, ay, bx, by], or null when it misses the box (Liang–Barsky).
function clipSegment(ax, ay, bx, by, box) {
    const dx = bx - ax;
    const dy = by - ay;
    let t0 = 0;
    let t1 = 1;
    const edges = [
        [-dx, ax - box[0]],
        [dx, box[2] - ax],
        [-dy, ay - box[1]],
        [dy, box[3] - ay],
    ];
    for (const [p, q] of edges) {
        if (p === 0) {
            if (q < 0) return null;
            continue;
        }
        const t = q / p;
        if (p < 0) {
            if (t > t1) return null;
            if (t > t0) t0 = t;
        } else {
            if (t < t0) return null;
            if (t < t1) t1 = t;
        }
    }
    return [ax + t0 * dx, ay + t0 * dy, ax + t1 * dx, ay + t1 * dy];
}

// The part of a closed ring (flat [x0, y0, …]) inside the box, as a ring
// again (Sutherland–Hodgman; fine for filling – where a concave ring leaves
// and re-enters the box, the pieces are joined along the box's edge).
function clipRing(xy, box) {
    const sides = [
        [0, box[0], 1], // x >= left
        [0, box[2], -1], // x <= right
        [1, box[1], 1], // y >= top
        [1, box[3], -1], // y <= bottom
    ];
    let ring = xy;
    for (const [axis, limit, sign] of sides) {
        const n = ring.length / 2;
        if (n === 0) break;
        const out = [];
        let px = ring[2 * (n - 1)];
        let py = ring[2 * (n - 1) + 1];
        let pIn = ((axis ? py : px) - limit) * sign >= 0;
        for (let i = 0; i < n; i++) {
            const x = ring[2 * i];
            const y = ring[2 * i + 1];
            const isIn = ((axis ? y : x) - limit) * sign >= 0;
            if (isIn !== pIn) {
                const t = (limit - (axis ? py : px)) / ((axis ? y : x) - (axis ? py : px));
                out.push(axis ? px + t * (x - px) : limit, axis ? limit : py + t * (y - py));
            }
            if (isIn) out.push(x, y);
            px = x;
            py = y;
            pIn = isIn;
        }
        ring = out;
    }
    return ring;
}

// Twice the signed area of a ring – its sign tells which way round it runs
function ringArea2(xy) {
    let sum = 0;
    const n = xy.length / 2;
    for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        sum += xy[2 * i] * xy[2 * j + 1] - xy[2 * j] * xy[2 * i + 1];
    }
    return sum;
}

// A ring ([[lat, lng], …]) as a world path that always runs the same way
// round. Several of them filled together then add up to their union –
// overlapping areas do not cancel each other out.
function worldRing(ring) {
    const path = worldPath(ring);
    if (ringArea2(path.xy) < 0) {
        const xy = path.xy;
        for (let i = 0, j = xy.length - 2; i < j; i += 2, j -= 2) {
            [xy[i], xy[j]] = [xy[j], xy[i]];
            [xy[i + 1], xy[j + 1]] = [xy[j + 1], xy[i + 1]];
        }
    }
    return path;
}

// Smallest box around paths given as [[lat, lng], …]:
// [[south, west], [north, east]], or null without a point
function pathsBounds(paths) {
    let south = Infinity;
    let west = Infinity;
    let north = -Infinity;
    let east = -Infinity;
    for (const path of paths) {
        for (const [lat, lng] of path) {
            if (lat < south) south = lat;
            if (lat > north) north = lat;
            if (lng < west) west = lng;
            if (lng > east) east = lng;
        }
    }
    return south === Infinity
        ? null
        : [
              [south, west],
              [north, east],
          ];
}

if (typeof module !== 'undefined') {
    module.exports = {
        worldX,
        worldY,
        worldPerPixel,
        uniqueWays,
        stitchPaths,
        routeChains,
        worldPath,
        simplifyXY,
        pathAtZoom,
        pathNear,
        clipSegment,
        clipRing,
        ringArea2,
        worldRing,
        pathsBounds,
        MAP_LOD_PX,
    };
}
