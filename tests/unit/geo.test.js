'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const geo = require('../../js/geo.js');
const {
    geoDist,
    geoBearing,
    geoDest,
    geoCircle,
    geoBisectorDist,
    geoCell,
    geoCellInCircle,
    geoPointIndex,
    geoLineIndex,
    geoRingTest,
    geoAreaIndex,
    geoFormatDist,
    convexIntersect,
    M_PER_MILE,
} = geo;

// A small repeatable random generator, so a failure can be reproduced
function rng(seed) {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const BERLIN = [52.52, 13.405];
// Random points in a box of about 40 × 40 km around Berlin
const randomPoints = (rand, n, spread = 0.18) =>
    Array.from({ length: n }, () => ({
        lat: BERLIN[0] + (rand() - 0.5) * 2 * spread,
        lng: BERLIN[1] + (rand() - 0.5) * 2 * spread * 1.64,
    }));

const bruteNearest = (points, lat, lng) => {
    let best = -1;
    let bestD = Infinity;
    points.forEach((p, i) => {
        const d = geoDist(lat, lng, p.lat, p.lng);
        if (d < bestD) {
            bestD = d;
            best = i;
        }
    });
    return { i: best, d: bestD };
};

test('distances are those of the globe', () => {
    // Berlin → Hamburg, city centres: about 255 km
    const d = geoDist(52.52, 13.405, 53.5511, 9.9937);
    assert.ok(d > 254000 && d < 256500, String(d));
    assert.equal(geoDist(52.5, 13.4, 52.5, 13.4), 0);
    assert.ok(Math.abs(geoDist(0, 0, 0, 1) - 111195) < 5);
    assert.ok(Math.abs(geoDist(10, 20, 30, 40) - geoDist(30, 40, 10, 20)) < 1e-6);
});

test('a point reached by direction and distance is that far away, in that direction', () => {
    const rand = rng(1);
    for (let i = 0; i < 200; i++) {
        const bearing = rand() * 360;
        const dist = 10 + rand() * 200000;
        const [lat, lng] = geoDest(BERLIN[0], BERLIN[1], bearing, dist);
        assert.ok(Math.abs(geoDist(BERLIN[0], BERLIN[1], lat, lng) - dist) < 0.01);
        const back = geoBearing(BERLIN[0], BERLIN[1], lat, lng);
        const diff = Math.abs(((back - bearing + 540) % 360) - 180);
        assert.ok(diff < 0.001, `${bearing} vs ${back}`);
    }
});

test('a circle is a ring of points at its radius', () => {
    const ring = geoCircle(BERLIN[0], BERLIN[1], 3 * M_PER_MILE, 64);
    assert.equal(ring.length, 64);
    for (const [lat, lng] of ring) {
        assert.ok(Math.abs(geoDist(BERLIN[0], BERLIN[1], lat, lng) - 3 * M_PER_MILE) < 0.01);
    }
});

test('the line of equal distance between two points: sign, zero and size', () => {
    const a = [52.5, 13.3];
    const b = [52.54, 13.5];
    const rand = rng(2);
    for (let i = 0; i < 500; i++) {
        const lat = 52.3 + rand() * 0.4;
        const lng = 13.0 + rand() * 0.8;
        const s = geoBisectorDist(lat, lng, a, b);
        const nearerB = geoDist(lat, lng, b[0], b[1]) < geoDist(lat, lng, a[0], a[1]);
        if (Math.abs(s) > 0.5) assert.equal(s > 0, nearerB);
    }
    // Starting on the line and walking straight towards b by 700 m
    const mid = geoDest(a[0], a[1], geoBearing(a[0], a[1], b[0], b[1]), geoDist(...a, ...b) / 2);
    assert.ok(Math.abs(geoBisectorDist(mid[0], mid[1], a, b)) < 0.01);
    const step = geoDest(mid[0], mid[1], geoBearing(mid[0], mid[1], b[0], b[1]), 700);
    assert.ok(Math.abs(geoBisectorDist(step[0], step[1], a, b) - 700) < 0.5);
});

test('a nearest-place cell holds exactly the points that are nearest to its place', () => {
    const rand = rng(3);
    for (let round = 0; round < 6; round++) {
        const sites = randomPoints(rand, 3 + Math.floor(rand() * 60));
        const pick = Math.floor(rand() * sites.length);
        const site = [sites[pick].lat, sites[pick].lng];
        const others = sites.filter((_, i) => i !== pick).map((p) => [p.lat, p.lng]);
        const ring = geoCell(site, others);
        assert.ok(ring.length >= 3);
        const inCell = geoRingTest(ring);

        let checked = 0;
        for (const probe of randomPoints(rand, 800, 0.25)) {
            const d = sites.map((p) => geoDist(probe.lat, probe.lng, p.lat, p.lng));
            const own = d[pick];
            const rival = Math.min(...d.filter((_, i) => i !== pick));
            if (Math.abs(own - rival) < 2) continue; // on the border, within 2 m
            assert.equal(inCell(probe.lat, probe.lng), own < rival, `round ${round}`);
            checked++;
        }
        assert.ok(checked > 700);
    }
});

test('a place without rivals has a cell that covers everything around it', () => {
    const ring = geoCell(BERLIN, []);
    const inCell = geoRingTest(ring);
    assert.ok(inCell(48.1, 11.6)); // Munich
    assert.ok(inCell(53.55, 9.99)); // Hamburg
    // A second place at the same spot is not a rival
    assert.ok(geoRingTest(geoCell(BERLIN, [BERLIN]))(52.6, 13.5));
});

test('the cell of one of two places is the half that is nearer to it, also far away', () => {
    const a = [52.5, 13.3];
    const b = [52.54, 13.5];
    const inB = geoRingTest(geoCell(b, [a]));
    const rand = rng(4);
    for (let i = 0; i < 2000; i++) {
        // up to some 500 km away
        const lat = 48 + rand() * 9;
        const lng = 6 + rand() * 14;
        const s = geoBisectorDist(lat, lng, a, b);
        if (Math.abs(s) < 30) continue;
        assert.equal(inB(lat, lng), s > 0, `${lat},${lng}`);
    }
});

test('a cell cut down to a circle: in the circle and nearest to the place', () => {
    const rand = rng(5);
    const center = [52.51, 13.39];
    const radius = M_PER_MILE;
    const all = randomPoints(rand, 400, 0.05);
    const sites = all.filter((p) => geoDist(center[0], center[1], p.lat, p.lng) <= radius);
    assert.ok(sites.length >= 5);
    let checked = 0;
    sites.slice(0, 5).forEach((site, pick) => {
        const others = sites.filter((_, i) => i !== pick).map((p) => [p.lat, p.lng]);
        const ring = geoCellInCircle([site.lat, site.lng], others, center, radius);
        const inRegion = ring.length ? geoRingTest(ring) : () => false;
        for (const probe of randomPoints(rand, 600, 0.03)) {
            const reach = geoDist(center[0], center[1], probe.lat, probe.lng);
            const d = sites.map((p) => geoDist(probe.lat, probe.lng, p.lat, p.lng));
            const rival = Math.min(...d.filter((_, i) => i !== pick));
            // skip what is within 3 m of a border
            if (Math.abs(reach - radius) < 3 || Math.abs(d[pick] - rival) < 3) continue;
            assert.equal(inRegion(probe.lat, probe.lng), reach < radius && d[pick] < rival);
            checked++;
        }
    });
    assert.ok(checked > 2500);
});

test('convex polygons are cut to what they share, whichever way round the cutter runs', () => {
    const square = [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
    ];
    const other = [
        [2, 2],
        [6, 2],
        [6, 6],
        [2, 6],
    ];
    const area = (poly) =>
        Math.abs(
            poly.reduce((s, p, i) => {
                const q = poly[(i + 1) % poly.length];
                return s + p[0] * q[1] - q[0] * p[1];
            }, 0) / 2,
        );
    assert.equal(area(convexIntersect(square, other)), 4);
    assert.equal(area(convexIntersect(square, [...other].reverse())), 4);
    assert.deepEqual(
        convexIntersect(square, [
            [10, 10],
            [11, 10],
            [11, 11],
        ]),
        [],
    );
});

test('the nearest of many points is the same one a full search finds', () => {
    const rand = rng(6);
    for (const n of [1, 2, 7, 150, 3000]) {
        const points = randomPoints(rand, n);
        const index = geoPointIndex(points);
        assert.equal(index.size, n);
        // also from outside the area the points cover
        for (const probe of randomPoints(rand, 300, 0.3)) {
            const want = bruteNearest(points, probe.lat, probe.lng);
            const got = index.nearest(probe.lat, probe.lng);
            assert.equal(got.i, want.i);
            assert.ok(Math.abs(got.d - want.d) < 1e-6);
            assert.equal(got.point, points[want.i]);
        }
    }
    assert.equal(geoPointIndex([]).nearest(52.5, 13.4), null);
});

test('points can be left out of a nearest search, and found by radius', () => {
    const rand = rng(7);
    const points = randomPoints(rand, 500);
    const index = geoPointIndex(points);
    for (const probe of randomPoints(rand, 100)) {
        const first = index.nearest(probe.lat, probe.lng);
        const second = index.nearest(probe.lat, probe.lng, (_, i) => i === first.i);
        const rest = points.filter((_, i) => i !== first.i);
        assert.ok(Math.abs(second.d - bruteNearest(rest, probe.lat, probe.lng).d) < 1e-6);

        const radius = 500 + rand() * 6000;
        const want = points
            .map((p, i) => ({ i, d: geoDist(probe.lat, probe.lng, p.lat, p.lng) }))
            .filter((x) => x.d <= radius)
            .sort((a, b) => a.d - b.d);
        const got = index.within(probe.lat, probe.lng, radius);
        assert.deepEqual(
            got.map((x) => x.i),
            want.map((x) => x.i),
        );
    }
    // everything left out: nothing is nearest
    assert.equal(
        index.nearest(52.5, 13.4, () => true),
        null,
    );
});

// Distance from a point to a line, by walking along it in small steps
function slowLineDist(lines, lat, lng) {
    let best = Infinity;
    let bestLine = -1;
    lines.forEach((line, lineIndex) => {
        for (let i = 1; i < line.length; i++) {
            const [lat1, lng1] = line[i - 1];
            const [lat2, lng2] = line[i];
            const steps = Math.max(1, Math.ceil(geoDist(lat1, lng1, lat2, lng2) / 2));
            for (let s = 0; s <= steps; s++) {
                const f = s / steps;
                const d = geoDist(lat, lng, lat1 + f * (lat2 - lat1), lng1 + f * (lng2 - lng1));
                if (d < best) {
                    best = d;
                    bestLine = lineIndex;
                }
            }
        }
    });
    return { d: best, line: bestLine };
}

test('the distance to the nearest line is the same a walk along all lines finds', () => {
    const rand = rng(8);
    // wiggly lines of a few kilometres, plus one long straight one
    const lines = Array.from({ length: 12 }, () => {
        let [p] = randomPoints(rand, 1, 0.1);
        const line = [[p.lat, p.lng]];
        for (let i = 0; i < 25; i++) {
            p = { lat: p.lat + (rand() - 0.5) * 0.004, lng: p.lng + (rand() - 0.3) * 0.006 };
            line.push([p.lat, p.lng]);
        }
        return line;
    });
    lines.push([
        [52.4, 13.1],
        [52.62, 13.7],
    ]);
    const index = geoLineIndex(lines);
    assert.ok(index.size >= 12 * 25 + 1);

    for (const probe of randomPoints(rand, 150, 0.16)) {
        const want = slowLineDist(lines, probe.lat, probe.lng);
        const got = index.nearest(probe.lat, probe.lng);
        assert.ok(Math.abs(got.d - want.d) < 2.5 + want.d * 0.002, `${got.d} vs ${want.d}`);
        if (Math.abs(got.d - want.d) < 0.5) assert.equal(got.line, want.line);

        // a limit below the distance finds nothing
        assert.equal(index.nearest(probe.lat, probe.lng, want.d * 0.5 - 5), null);
        // only some of the lines
        const few = index.nearest(probe.lat, probe.lng, Infinity, (line) => line < 3);
        const wantFew = slowLineDist(lines.slice(0, 3), probe.lat, probe.lng);
        assert.ok(Math.abs(few.d - wantFew.d) < 2.5 + wantFew.d * 0.002);
        assert.ok(few.line < 3);
    }
    assert.equal(geoLineIndex([]).nearest(52.5, 13.4), null);
    assert.equal(geoLineIndex([[[52.5, 13.4]]]).size, 0);
});

test('an area with a hole: inside the outline, but not inside the hole', () => {
    const outer = [
        [52.4, 13.2],
        [52.4, 13.6],
        [52.6, 13.6],
        [52.6, 13.2],
    ];
    const hole = [
        [52.48, 13.35],
        [52.48, 13.45],
        [52.52, 13.45],
        [52.52, 13.35],
    ];
    const island = [
        [52.7, 13.2],
        [52.7, 13.3],
        [52.75, 13.3],
    ];
    const area = geoAreaIndex([[outer, hole], [island]]);
    assert.ok(area.contains(52.45, 13.3));
    assert.ok(!area.contains(52.5, 13.4)); // in the hole
    assert.ok(area.contains(52.71, 13.28)); // the second part
    assert.ok(!area.contains(52.3, 13.3));
    assert.ok(!area.contains(52.65, 13.4));
    assert.deepEqual(area.bbox, [52.4, 13.2, 52.75, 13.6]);
    assert.ok(!geoAreaIndex([]).contains(52.5, 13.4));
});

test('distances are written the way people say them', () => {
    assert.equal(geoFormatDist(402.336), '402 m');
    assert.equal(geoFormatDist(4828.03), '4.83 km');
    assert.equal(geoFormatDist(16093.4), '16.1 km');
    assert.equal(geoFormatDist(160934), '161 km');
    assert.equal(geoFormatDist(402.336, true), '0.25 mi');
    assert.equal(geoFormatDist(4828.032, true), '3 mi');
    assert.equal(geoFormatDist(100, true), '328 ft');
});
