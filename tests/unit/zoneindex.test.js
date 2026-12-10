'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const turf = require('@turf/turf');
const { buildZoneIndex, splitPathByZone } = require('../../js/zoneindex.js');

// A unit square from (lng 0, lat 0) to (lng 10, lat 10)
const square = turf.polygon([
    [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
        [0, 0],
    ],
]);

test('no areas: the index is empty and contains nothing', () => {
    const index = buildZoneIndex([]);
    assert.equal(index.empty, true);
    assert.equal(index.contains(5, 5), false);
});

test('a point is tested as (lat, lng) against [lng, lat] rings', () => {
    // 2° of longitude wide, 20° of latitude tall
    const tall = turf.polygon([
        [
            [0, 0],
            [2, 0],
            [2, 20],
            [0, 20],
            [0, 0],
        ],
    ]);
    const index = buildZoneIndex([tall]);
    assert.equal(index.empty, false);
    assert.equal(index.contains(15, 1), true, 'lat 15, lng 1');
    assert.equal(index.contains(1, 15), false, 'lat 1, lng 15');
});

test('agrees with turf for a ragged polygon with thousands of corners', () => {
    // A star-ish ring: the radius wobbles with the angle
    const ring = [];
    const corners = 4000;
    for (let i = 0; i < corners; i++) {
        const angle = (i / corners) * 2 * Math.PI;
        const radius = 1 + 0.4 * Math.sin(angle * 37) + 0.2 * Math.cos(angle * 5);
        ring.push([13.4 + radius * Math.cos(angle), 52.5 + 0.6 * radius * Math.sin(angle)]);
    }
    ring.push(ring[0]);
    const polygon = turf.polygon([ring]);
    const index = buildZoneIndex([polygon]);

    let inside = 0;
    let seed = 12345;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 5000; i++) {
        const lng = 11.6 + random() * 3.6;
        const lat = 51.4 + random() * 2.2;
        const expected = turf.booleanPointInPolygon([lng, lat], polygon);
        assert.equal(index.contains(lat, lng), expected, `lat ${lat}, lng ${lng}`);
        if (expected) inside++;
    }
    assert.ok(inside > 500 && inside < 4500, 'the sample covers both sides');
});

test('several areas and multipolygons count as one play area', () => {
    const far = turf.multiPolygon([
        [
            [
                [20, 20],
                [21, 20],
                [21, 21],
                [20, 21],
                [20, 20],
            ],
        ],
        [
            [
                [30, 30],
                [31, 30],
                [31, 31],
                [30, 31],
                [30, 30],
            ],
        ],
    ]);
    const index = buildZoneIndex([square, far]);
    assert.equal(index.contains(5, 5), true);
    assert.equal(index.contains(20.5, 20.5), true);
    assert.equal(index.contains(30.5, 30.5), true);
    assert.equal(index.contains(25, 25), false);
    // bare geometries work as well as features
    assert.equal(buildZoneIndex([far.geometry]).contains(30.5, 30.5), true);
});

test('an enclave (hole) inside an allowed area stays allowed', () => {
    const withHole = turf.polygon([
        [
            [0, 0],
            [10, 0],
            [10, 10],
            [0, 10],
            [0, 0],
        ],
        [
            [4, 4],
            [6, 4],
            [6, 6],
            [4, 6],
            [4, 4],
        ],
    ]);
    assert.equal(buildZoneIndex([withHole]).contains(5, 5), true);
});

test('degenerate geometry is ignored', () => {
    const index = buildZoneIndex([
        null,
        { type: 'Point', coordinates: [1, 1] },
        { type: 'Polygon', coordinates: [[]] },
    ]);
    assert.equal(index.empty, true);
});

// ── splitPathByZone ───────────────────────────────────────────────────────────
const inSquare = buildZoneIndex([square]).contains;
const near = (a, b) => Math.abs(a - b) < 1e-4;

test('a path completely inside or outside is returned whole', () => {
    const insidePath = [
        [1, 1],
        [5, 5],
        [9, 2],
    ];
    assert.deepEqual(splitPathByZone(insidePath, inSquare), { inside: [insidePath], outside: [] });

    const outsidePath = [
        [20, 20],
        [25, 25],
    ];
    assert.deepEqual(splitPathByZone(outsidePath, inSquare), {
        inside: [],
        outside: [outsidePath],
    });
});

test('a path leaving the area is cut on the border, the pieces share the cut', () => {
    // along lat 5 from lng 2 (inside) to lng 14 (outside): crosses at lng 10
    const { inside, outside } = splitPathByZone(
        [
            [5, 2],
            [5, 6],
            [5, 14],
            [5, 18],
        ],
        inSquare,
    );
    assert.equal(inside.length, 1);
    assert.equal(outside.length, 1);
    assert.deepEqual(inside[0].slice(0, 2), [
        [5, 2],
        [5, 6],
    ]);
    const cut = inside[0].at(-1);
    assert.ok(near(cut[0], 5) && near(cut[1], 10), `cut at ${cut}`);
    assert.deepEqual(outside[0][0], cut);
    assert.deepEqual(outside[0].slice(1), [
        [5, 14],
        [5, 18],
    ]);
});

test('a path passing through the area yields outside – inside – outside', () => {
    const { inside, outside } = splitPathByZone(
        [
            [5, -5],
            [5, 5],
            [5, 15],
        ],
        inSquare,
    );
    assert.equal(inside.length, 1);
    assert.equal(outside.length, 2);
    assert.ok(near(inside[0][0][1], 0) && near(inside[0].at(-1)[1], 10));
    assert.equal(inside[0].length, 3, 'entry cut, the inner vertex, exit cut');
});

test('every vertex ends up in exactly one piece, in order', () => {
    // zig-zag in and out of the square
    const path = [];
    for (let i = 0; i <= 40; i++) path.push([5 + (i % 2 ? 7 : -1), i * 0.5 - 5]);
    const { inside, outside } = splitPathByZone(path, inSquare);
    const key = (p) => p.join(',');
    const original = new Set(path.map(key));
    const seen = [...inside, ...outside]
        .flat()
        .map(key)
        .filter((k) => original.has(k));
    assert.equal(seen.length, path.length);
    assert.equal(new Set(seen).size, path.length);
    for (const piece of inside) {
        for (const [lat, lng] of piece.slice(1, -1)) assert.ok(inSquare(lat, lng));
    }
});

test('empty and single-point paths produce nothing to draw', () => {
    assert.deepEqual(splitPathByZone([], inSquare), { inside: [], outside: [] });
    assert.deepEqual(splitPathByZone([[5, 5]], inSquare), { inside: [], outside: [] });
});
