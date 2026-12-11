'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { qdSites, qdShapes, qdLineSet, qdDivisions, qdOverview } = require('../../js/qdata.js');
const { geoDist } = require('../../js/geo.js');

const node = (id, lat, lon, tags) => ({ type: 'node', id, lat, lon, tags });
const g = (points) => points.map(([lat, lon]) => ({ lat, lon }));

test('places: named ones only, where their icon is, the same place once', () => {
    const elements = [
        node(1, 52.5, 13.4, { tourism: 'museum', name: 'Altes Museum' }),
        // the same museum again as a building, 60 m away
        {
            type: 'way',
            id: 2,
            center: { lat: 52.5005, lon: 13.4003 },
            tags: { name: 'Altes Museum' },
        },
        // another museum of the same name on the other side of town
        node(3, 52.45, 13.6, { name: 'Altes Museum' }),
        node(4, 52.51, 13.41, { tourism: 'museum' }), // no name
        {
            type: 'relation',
            id: 5,
            center: { lat: 52.52, lon: 13.42 },
            tags: { name: 'Bode-Museum' },
        },
        { type: 'way', id: 6, tags: { name: 'No Centre' } },
        node(1, 52.5, 13.4, { name: 'Altes Museum' }), // listed twice
    ];
    const set = qdSites(elements);
    assert.deepEqual(
        set.sites.map((s) => [s.id, s.name]),
        [
            ['n3', 'Altes Museum'],
            ['n1', 'Altes Museum'],
            ['r5', 'Bode-Museum'],
        ],
    );
    assert.equal(set.index.size, 3);
    assert.equal(set.index.nearest(52.52, 13.42).point.id, 'r5');
});

test('places outside the map do not exist; players can strike places off and add missing ones', () => {
    const elements = [
        node(1, 52.5, 13.4, { name: 'Inside' }),
        node(2, 52.9, 13.4, { name: 'Outside' }),
        node(3, 52.51, 13.41, { name: 'Not a real museum' }),
    ];
    const set = qdSites(elements, {
        inside: (lat) => lat < 52.8,
        off: new Set(['n3']),
        added: [
            { id: 'abc', name: 'Missing Museum', at: [52.52, 13.42] },
            { id: 'bad', name: '', at: [52.5, 13.4] },
        ],
    });
    assert.deepEqual(set.sites.map((s) => s.name).sort(), ['Inside', 'Missing Museum']);
    // what was struck off is still listed, so that it can be put back
    assert.deepEqual(
        set.all.map((s) => [s.name, s.off]),
        [
            ['Inside', false],
            ['Missing Museum', false],
            ['Not a real museum', true],
        ],
    );
    assert.ok(set.all.find((s) => s.name === 'Missing Museum').added);
    assert.equal(set.all.find((s) => s.name === 'Missing Museum').id, 'xabc');
    assert.equal(qdSites([]).index.size, 0);
});

// A lake as a closed way, a river as an open one, and a lake with an island
// as a relation of two ways
const WATER = {
    elements: [
        {
            type: 'way',
            id: 10,
            tags: { natural: 'water', name: 'Weiher' },
            nodes: [1, 2, 3, 4, 1],
            geometry: g([
                [52.5, 13.4],
                [52.5, 13.41],
                [52.51, 13.41],
                [52.51, 13.4],
                [52.5, 13.4],
            ]),
        },
        {
            type: 'way',
            id: 11,
            tags: { waterway: 'river', name: 'Spree' },
            nodes: [5, 6, 7],
            geometry: g([
                [52.52, 13.3],
                [52.52, 13.4],
                [52.53, 13.5],
            ]),
        },
        {
            type: 'relation',
            id: 12,
            tags: { type: 'multipolygon', natural: 'water', name: 'See' },
            members: [
                {
                    type: 'way',
                    ref: 20,
                    role: 'outer',
                    geometry: g([
                        [52.6, 13.4],
                        [52.6, 13.5],
                        [52.65, 13.5],
                        [52.65, 13.4],
                        [52.6, 13.4],
                    ]),
                },
                {
                    type: 'way',
                    ref: 21,
                    role: 'inner',
                    geometry: g([
                        [52.62, 13.44],
                        [52.62, 13.46],
                        [52.63, 13.46],
                        [52.63, 13.44],
                        [52.62, 13.44],
                    ]),
                },
            ],
        },
    ],
};

test('water: distance to shores and rivers, none at all in a lake, an island is land', () => {
    const shapes = qdShapes(WATER);
    assert.equal(shapes.polygons.length, 2);
    const set = qdLineSet(shapes, { areas: true });
    assert.ok(set.areas.contains(52.505, 13.405)); // in the small lake
    assert.ok(set.areas.contains(52.61, 13.42)); // in the big one
    assert.ok(!set.areas.contains(52.625, 13.45)); // on its island
    assert.ok(!set.areas.contains(52.55, 13.45));
    // 1 km north of the river
    const [lat, lng] = [52.529, 13.35];
    const d = set.index.nearest(lat, lng).d;
    assert.ok(Math.abs(d - geoDist(lat, lng, 52.52, lng)) < 5, String(d));
    // the island's shore counts as water's edge
    assert.ok(set.index.nearest(52.625, 13.45).d < 800);
    assert.ok(set.fill.length >= 3);

    // without areas (a coastline, a railway): lines only
    const plain = qdLineSet(shapes);
    assert.equal(plain.areas, null);
    assert.deepEqual(plain.fill, []);
    // cut down to the map: only what the clip keeps
    const clipped = qdLineSet(shapes, { clip: (path) => (path[0][0] < 52.55 ? [path] : []) });
    assert.ok(clipped.index.size < plain.index.size);
    assert.equal(clipped.index.nearest(52.62, 13.45, 3000), null);
});

const boundary = (id, name, level, ring, extraTags = {}) => ({
    type: 'relation',
    id,
    tags: {
        type: 'boundary',
        boundary: 'administrative',
        admin_level: String(level),
        name,
        ...extraTags,
    },
    members: [{ type: 'way', ref: id * 10, role: 'outer', geometry: g([...ring, ring[0]]) }],
});

test('divisions: which one a point is in, how far its border is, names in the app language', () => {
    const data = {
        elements: [
            boundary(
                1,
                'Mitte',
                9,
                [
                    [52.5, 13.3],
                    [52.5, 13.4],
                    [52.6, 13.4],
                    [52.6, 13.3],
                ],
                { 'name:en': 'Centre' },
            ),
            boundary(2, 'Pankow', 9, [
                [52.5, 13.4],
                [52.5, 13.5],
                [52.6, 13.5],
                [52.6, 13.4],
            ]),
            // not an administrative area: ignored
            {
                ...boundary(3, 'Park', 9, [
                    [52, 13],
                    [52, 13.1],
                    [52.1, 13.1],
                ]),
                tags: { type: 'multipolygon', leisure: 'park' },
            },
        ],
    };
    const set = qdDivisions(data);
    assert.deepEqual(
        set.divisions.map((d) => [d.id, d.name]),
        [
            ['r1', 'Mitte'],
            ['r2', 'Pankow'],
        ],
    );
    const mitte = set.divisions[0];
    assert.ok(mitte.index.contains(52.55, 13.35));
    assert.ok(!mitte.index.contains(52.55, 13.45));
    assert.ok(set.divisions[1].index.contains(52.55, 13.45));
    // 0.01° of longitude west of the shared border: about 677 m
    const d = mitte.border.nearest(52.55, 13.39).d;
    assert.ok(d > 660 && d < 690, String(d));
    assert.ok(Math.abs(set.index.nearest(52.55, 13.39).d - d) < 1);
    assert.equal(mitte.rings.length, 1);
    assert.deepEqual(mitte.bbox, [52.5, 13.3, 52.6, 13.4]);

    assert.equal(qdDivisions(data, { lang: 'en' }).divisions[0].name, 'Centre');
    assert.equal(qdDivisions(data, { lang: 'fr' }).divisions[0].name, 'Mitte');
    assert.deepEqual(qdDivisions({ elements: [] }).divisions, []);
});

test('the overview lists every level with the names and boxes of its areas', () => {
    const el = (level, name, extra = {}) => ({
        type: 'relation',
        id: level * 100 + name.length,
        tags: { admin_level: String(level), name, ...extra },
        bounds: { minlat: 52.3, minlon: 13.0, maxlat: 52.7, maxlon: 13.8 },
    });
    const areas = qdOverview({
        elements: [
            el(9, 'Pankow'),
            el(4, 'Berlin', { 'name:en': 'Berlin (state)' }),
            el(9, 'Mitte'),
            { type: 'relation', id: 7, tags: { admin_level: '9', name: 'No Box' } },
            { type: 'relation', id: 8, tags: { admin_level: 'x', name: 'Odd' }, bounds: {} },
        ],
    });
    assert.deepEqual(
        areas.map((a) => [a.level, a.name]),
        [
            [4, 'Berlin'],
            [9, 'Mitte'],
            [9, 'Pankow'],
        ],
    );
    assert.deepEqual(areas[0].bbox, [52.3, 13.0, 52.7, 13.8]);
    assert.equal(
        qdOverview({ elements: [el(4, 'Berlin', { 'name:en': 'Berlin (state)' })] }, 'en')[0].name,
        'Berlin (state)',
    );
    assert.deepEqual(qdOverview({}), []);
});
