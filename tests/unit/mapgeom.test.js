'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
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
} = require('../../js/mapgeom.js');

const flat = (points) => Float64Array.from(points.flat());
const pairs = (xy) => Array.from({ length: xy.length / 2 }, (_, i) => [xy[2 * i], xy[2 * i + 1]]);
const near = (a, b, eps = 1e-12) => Math.abs(a - b) <= eps;

// ── World coordinates ─────────────────────────────────────────────────────────
test('world coordinates are Web Mercator scaled to 0…1', () => {
    assert.equal(worldX(-180), 0);
    assert.equal(worldX(0), 0.5);
    assert.equal(worldX(180), 1);
    assert.ok(near(worldY(0), 0.5));
    // The map ends where Mercator makes it a square
    assert.ok(near(worldY(85.0511287798), 0, 1e-9));
    assert.ok(near(worldY(-85.0511287798), 1, 1e-9));
    assert.equal(worldY(90), worldY(85.0511287798), 'the poles are clamped');
    // North is up: a smaller y
    assert.ok(worldY(52.5) < worldY(48.1));
});

test('a world coordinate times the size of the map at a zoom level is the pixel on it', () => {
    // The textbook form of the projection ("slippy map" tile names), which is
    // also what Leaflet computes; the browser tests check against Leaflet itself
    const pixel = (lat, lng, zoom) => {
        const size = 256 * 2 ** zoom;
        const rad = (lat * Math.PI) / 180;
        return [
            ((lng + 180) / 360) * size,
            ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * size,
        ];
    };
    for (const [lat, lng] of [
        [52.52143, 13.41356], // Berlin
        [35.68123, 139.76712], // Tokyo
        [-33.86785, 151.20732], // Sydney
        [64.14658, -21.94222], // Reykjavík
    ]) {
        for (const zoom of [3, 11, 14, 18]) {
            const size = 256 * 2 ** zoom;
            const [x, y] = pixel(lat, lng, zoom);
            assert.ok(near(worldX(lng) * size, x, 1e-6), `x of ${lat},${lng} at z${zoom}`);
            assert.ok(near(worldY(lat) * size, y, 1e-6), `y of ${lat},${lng} at z${zoom}`);
        }
    }
    assert.equal(worldPerPixel(14) * 256 * 2 ** 14, 1);
    assert.equal(worldPerPixel(0), 1 / 256);
});

// ── Ways of a line ────────────────────────────────────────────────────────────
test('a way listed by both directions of a line is kept once', () => {
    const a = [
        [52.5, 13.4],
        [52.51, 13.41],
    ];
    const b = [
        [52.51, 13.41],
        [52.52, 13.42],
    ];
    const paths = uniqueWays([
        { id: 1, points: a },
        { id: 2, points: b },
        { id: 1, points: a },
        { id: 2, points: [...b].reverse() },
    ]);
    assert.deepEqual(paths, [a, b]);
});

test('ways without an id are compared by their shape, in either direction', () => {
    const a = [
        [52.5, 13.4],
        [52.505, 13.405],
        [52.51, 13.41],
    ];
    const other = [
        [52.5, 13.4],
        [52.507, 13.402],
        [52.51, 13.41],
    ];
    const paths = uniqueWays([
        { points: a },
        { points: [...a].reverse() },
        { points: other }, // same ends, another way there
    ]);
    assert.deepEqual(paths, [a, other]);
});

test('ways without a length are dropped', () => {
    assert.deepEqual(
        uniqueWays([{ id: 1, points: [[52.5, 13.4]] }, { id: 2 }, { id: 3, points: [] }]),
        [],
    );
});

test('ways that meet end to end become one chain, whatever their order and direction', () => {
    const p = (i) => [52 + i / 100, 13 + i / 100];
    const chains = stitchPaths([
        [p(2), p(3)],
        [p(1), p(0)], // backwards
        [p(4), p(3)], // backwards
        [p(1), p(2)],
    ]);
    assert.equal(chains.length, 1);
    const chain = chains[0];
    assert.equal(chain.length, 5);
    // 0→4 or 4→0, no point twice
    const order = chain.map((point) => Math.round((point[0] - 52) * 100));
    assert.ok(order.join() === '0,1,2,3,4' || order.join() === '4,3,2,1,0', `got ${order.join()}`);
});

test('at a branch one way goes on and the other starts a chain of its own; nothing is lost', () => {
    const trunk = [
        [52.5, 13.4],
        [52.51, 13.4],
    ];
    const left = [
        [52.51, 13.4],
        [52.52, 13.39],
    ];
    const right = [
        [52.51, 13.4],
        [52.52, 13.41],
    ];
    const island = [
        [48.1, 11.5],
        [48.2, 11.6],
    ];
    const chains = stitchPaths([trunk, left, right, island]);
    assert.equal(chains.length, 3);
    const segments = (path) => path.length - 1;
    assert.equal(
        chains.reduce((n, chain) => n + segments(chain), 0),
        4,
        'every segment is in exactly one chain',
    );
    assert.deepEqual(chains.map(segments).sort(), [1, 1, 2]);
});

test('a ring of ways closes into one chain', () => {
    const a = [52.5, 13.4];
    const b = [52.51, 13.4];
    const c = [52.51, 13.41];
    const chains = stitchPaths([
        [a, b],
        [b, c],
        [c, a],
    ]);
    assert.equal(chains.length, 1);
    assert.equal(chains[0].length, 4);
    assert.deepEqual(chains[0][0], chains[0][3]);
});

test('the real U2: two directions on mostly the same track become a few long chains', () => {
    const data = JSON.parse(
        fs.readFileSync(path.join(__dirname, '../fixtures/overpass-u2.json'), 'utf8'),
    );
    const ways = [];
    for (const el of data.elements) {
        if (el.type !== 'relation') continue;
        for (const m of el.members) {
            if (m.type !== 'way' || !m.geometry?.length || /platform/.test(m.role ?? '')) continue;
            ways.push({ id: m.ref, points: m.geometry.map((g) => [g.lat, g.lon]) });
        }
    }
    const unique = uniqueWays(ways);
    const chains = routeChains(ways);
    const segments = (paths) => paths.reduce((n, p) => n + p.length - 1, 0);
    assert.ok(ways.length > unique.length, 'shared track is listed by both directions');
    assert.ok(
        chains.length * 4 <= unique.length,
        `${unique.length} ways → ${chains.length} chains`,
    );
    assert.equal(segments(chains), segments(unique), 'the same track, joined');
});

// ── World paths and thinning ──────────────────────────────────────────────────
test('a world path knows its coordinates and the box around them', () => {
    const p = worldPath([
        [52.5, 13.4],
        [52.6, 13.3],
        [52.4, 13.5],
    ]);
    assert.equal(p.xy.length, 6);
    assert.equal(p.xy[0], worldX(13.4));
    assert.equal(p.xy[1], worldY(52.5));
    assert.deepEqual(p.box, [worldX(13.3), worldY(52.6), worldX(13.5), worldY(52.4)]);
});

test('thinning drops points that lie on the line, keeps corners and both ends', () => {
    const xy = flat([
        [0, 0],
        [1, 0.001], // as good as on the line
        [2, 0],
        [3, 0.0005],
        [4, 0],
        [4, 3], // a corner
        [4.001, 6],
        [4, 9],
    ]);
    assert.deepEqual(pairs(simplifyXY(xy, 0.01)), [
        [0, 0],
        [4, 0],
        [4, 9],
    ]);
    // Nothing to drop: the very same array comes back
    assert.equal(simplifyXY(xy, 0.0001), xy);
    const two = flat([
        [0, 0],
        [1, 1],
    ]);
    assert.equal(simplifyXY(two, 5), two);
});

test('a thinned-out path never strays further than the tolerance', () => {
    // A wobbly path of 2,000 points
    const points = Array.from({ length: 2000 }, (_, i) => [
        i / 100,
        Math.sin(i / 37) * 3 + Math.sin(i / 3.1) * 0.02,
    ]);
    const xy = flat(points);
    const tolerance = 0.05;
    const thin = simplifyXY(xy, tolerance);
    assert.ok(thin.length < xy.length / 5, `${xy.length / 2} → ${thin.length / 2} points`);
    assert.deepEqual([thin[0], thin[1]], points[0]);
    assert.deepEqual([thin.at(-2), thin.at(-1)], points.at(-1));

    const kept = pairs(thin);
    const distance = ([px, py], [ax, ay], [bx, by]) => {
        const dx = bx - ax;
        const dy = by - ay;
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
        return Math.hypot(px - ax - t * dx, py - ay - t * dy);
    };
    for (const point of points) {
        let best = Infinity;
        for (let i = 1; i < kept.length; i++) {
            best = Math.min(best, distance(point, kept[i - 1], kept[i]));
        }
        assert.ok(best <= tolerance + 1e-9, `strays ${best}`);
    }
});

test('per zoom level a path is thinned to what a pixel can show, and only once', () => {
    // 1,001 points along a gentle arc of 0.1° – about 7 km
    const points = Array.from({ length: 1001 }, (_, i) => [
        52.5 + Math.sin((i / 1000) * Math.PI) * 0.002,
        13.4 + i / 10000,
    ]);
    const p = worldPath(points);
    const far = pathAtZoom(p, 8);
    const close = pathAtZoom(p, 16);
    assert.ok(
        far.length < close.length,
        `${far.length / 2} points at z8, ${close.length / 2} at z16`,
    );
    assert.equal(far.length / 2, 2, 'from far away the arc is a straight line');
    assert.ok(close.length / 2 >= 8);
    assert.equal(pathAtZoom(p, 8), far, 'worked out once, then kept');
    assert.equal(pathAtZoom(p, 8.4), far, 'between two levels the nearest one is used');
    assert.deepEqual([...p.lods.keys()].sort(), [16, 8]);

    // What is left out is below a pixel
    const tolerance = MAP_LOD_PX * worldPerPixel(16);
    const reach = tolerance * 1.01;
    for (let i = 0; i < p.xy.length; i += 2) {
        assert.ok(pathNear(p, 16, p.xy[i], p.xy[i + 1], reach));
    }
});

test('pathNear: within reach of a segment, not just of its corners', () => {
    const p = worldPath([
        [52.5, 13.4],
        [52.5, 13.5],
    ]);
    const y = worldY(52.5);
    const mid = worldX(13.45);
    const px = worldPerPixel(14);
    assert.equal(pathNear(p, 14, mid, y + 3 * px, 4 * px), true);
    assert.equal(pathNear(p, 14, mid, y + 5 * px, 4 * px), false);
    // beyond the end of the line
    assert.equal(pathNear(p, 14, worldX(13.5) + 3 * px, y, 4 * px), true);
    assert.equal(pathNear(p, 14, worldX(13.5) + 5 * px, y, 4 * px), false);
    assert.equal(pathNear(p, 14, worldX(13.9), y, 4 * px), false);
});

// ── Clipping ──────────────────────────────────────────────────────────────────
const BOX = [0, 0, 10, 10];

test('clipSegment: inside stays, crossing is cut at the border, outside is dropped', () => {
    assert.deepEqual(clipSegment(1, 1, 9, 9, BOX), [1, 1, 9, 9]);
    assert.deepEqual(clipSegment(-5, 5, 5, 5, BOX), [0, 5, 5, 5]);
    assert.deepEqual(clipSegment(5, 5, 5, 25, BOX), [5, 5, 5, 10]);
    // right through, corner to corner and beyond
    assert.deepEqual(clipSegment(-5, -5, 15, 15, BOX), [0, 0, 10, 10]);
    assert.equal(clipSegment(-5, 2, -1, 8, BOX), null, 'left of the box');
    assert.equal(clipSegment(12, 12, 20, 13, BOX), null);
    // both ends outside on different sides, but the segment misses the corner
    assert.equal(clipSegment(-4, 7, 3, 14, BOX), null);
    // parallel to an edge, outside
    assert.equal(clipSegment(-1, 0, -1, 10, BOX), null);
    // a point
    assert.deepEqual(clipSegment(3, 3, 3, 3, BOX), [3, 3, 3, 3]);
});

test('clipRing: the part of a ring inside the box, as a ring', () => {
    const area = (xy) => Math.abs(ringArea2(xy)) / 2;
    // inside: unchanged
    const small = flat([
        [2, 2],
        [4, 2],
        [4, 4],
        [2, 4],
    ]);
    assert.equal(area(clipRing(small, BOX)), 4);
    // half over the right edge
    const half = flat([
        [8, 2],
        [12, 2],
        [12, 6],
        [8, 6],
    ]);
    const cut = clipRing(half, BOX);
    assert.equal(area(cut), 8);
    assert.ok(pairs(cut).every(([x, y]) => x >= 0 && x <= 10 && y >= 0 && y <= 10));
    // around the whole box: the box itself is left
    const huge = flat([
        [-100, -100],
        [100, -100],
        [100, 100],
        [-100, 100],
    ]);
    assert.equal(area(clipRing(huge, BOX)), 100);
    // beside the box: nothing
    const away = flat([
        [20, 20],
        [30, 20],
        [30, 30],
    ]);
    assert.equal(clipRing(away, BOX).length, 0);
});

// ── Rings ─────────────────────────────────────────────────────────────────────
test('rings are turned to run the same way round, so overlapping areas add up when filled', () => {
    const clockwise = [
        [52.495, 13.39],
        [52.505, 13.39],
        [52.505, 13.408],
        [52.495, 13.408],
    ];
    const a = worldRing(clockwise);
    const b = worldRing([...clockwise].reverse());
    assert.ok(ringArea2(a.xy) > 0);
    assert.ok(ringArea2(b.xy) > 0);
    assert.ok(near(ringArea2(a.xy), ringArea2(b.xy), 1e-18));
    // turned round, not scrambled: the same corners in opposite order
    const ax = pairs(a.xy).map(String).sort();
    const bx = pairs(b.xy).map(String).sort();
    assert.deepEqual(ax, bx);
    assert.deepEqual(a.box, b.box);
});

test('pathsBounds: the box around all paths, null without a point', () => {
    assert.deepEqual(
        pathsBounds([
            [
                [52.5, 13.4],
                [52.6, 13.3],
            ],
            [[52.4, 13.5]],
        ]),
        [
            [52.4, 13.3],
            [52.6, 13.5],
        ],
    );
    assert.equal(pathsBounds([]), null);
    assert.equal(pathsBounds([[]]), null);
});
