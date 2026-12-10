'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { routeCatalogQuery, parseRouteCatalog } = require('../../js/routecatalog.js');

// Real Overpass answer to the catalog query for Berlin (225 route relations,
// tags reduced to the ones the parser reads), © OpenStreetMap contributors, ODbL.
const berlin = JSON.parse(
    fs.readFileSync(path.join(__dirname, '../fixtures/overpass-berlin-rail-lines.json'), 'utf8'),
);

const rel = (tags, id = 1) => ({ type: 'relation', id, tags: { type: 'route', ...tags } });
const refs = (group) => group.lines.map((line) => line.ref);

test('query: a city with a boundary relation is searched by its exact area', () => {
    const query = routeCatalogQuery({
        osm_type: 'relation',
        osm_id: 62422,
        bbox: [52.33, 52.67, 13.08, 13.76],
    });
    assert.match(query, /area\(3600062422\)->\.city;/);
    assert.match(
        query,
        /rel\["type"="route"\]\["route"~"\^\(subway\|light_rail\|tram\|monorail\|train\)\$"\]\(area\.city\);/,
    );
    assert.match(query, /out tags;$/, 'tags only – no geometry is needed for the list');
    assert.doesNotMatch(query, /bus/);
});

test('query: a place without a boundary relation falls back to its bounding box', () => {
    for (const city of [
        { osm_type: 'node', osm_id: 240109189, bbox: [52.33, 52.67, 13.08, 13.76] },
        { osm_type: 'relation', osm_id: 'not a number', bbox: [52.33, 52.67, 13.08, 13.76] },
    ]) {
        const query = routeCatalogQuery(city);
        assert.doesNotMatch(query, /area/);
        // Nominatim's order is south, north, west, east – Overpass wants s, w, n, e
        assert.match(query, /\]\(52\.33,13\.08,52\.67,13\.76\);/);
    }
});

test('Berlin: every line once, grouped by kind and sorted naturally', () => {
    const groups = parseRouteCatalog(berlin);
    assert.deepEqual(
        groups.map((g) => g.kind),
        ['subway', 'light_rail', 'tram', 'train', 'train_long'],
    );
    const [subway, sbahn, tram, regional, longDistance] = groups;

    assert.deepEqual(refs(subway), ['U1', 'U2', 'U3', 'U4', 'U5', 'U6', 'U7', 'U8', 'U9']);
    assert.deepEqual(
        refs(sbahn),
        'S1 S2 S3 S5 S7 S8 S9 S15 S25 S26 S41 S42 S46 S47 S75 S85'.split(' '),
    );
    assert.deepEqual(
        refs(tram),
        '12 16 18 21 27 37 50 60 61 62 63 67 68 87 88 M1 M2 M4 M5 M6 M8 M10 M13 M17'.split(' '),
    );
    assert.equal(regional.lines.length, 22);
    assert.ok(refs(regional).includes('RE1') && refs(regional).includes('FEX'));
    assert.ok(refs(longDistance).includes('ICE 28') && refs(longDistance).includes('NJ 457'));
    assert.ok(!refs(longDistance).some((ref) => /^R[EB]\d/.test(ref)), 'no regional line here');

    // The two directions of a line are one entry, described by its two ends
    const u2 = subway.lines.find((line) => line.ref === 'U2');
    assert.deepEqual(u2, { ref: 'U2', name: 'S+U Pankow – U Ruhleben', variants: 2 });

    const total = groups.reduce((n, g) => n + g.lines.length, 0);
    assert.equal(total, 101);
});

test('relations that cannot be listed are skipped', () => {
    const groups = parseRouteCatalog({
        elements: [
            rel({ route: 'subway', ref: 'U1' }),
            rel({ route: 'subway' }), // no line number
            rel({ route: 'subway', ref: '  ' }),
            rel({ route: 'bus', ref: '100' }), // not a rail line
            rel({ route: 'subway', ref: 'U10', state: 'proposed' }),
            { type: 'node', id: 5, tags: { route: 'subway', ref: 'U7' } },
            { type: 'relation', id: 6 }, // no tags at all
        ],
    });
    assert.deepEqual(groups, [{ kind: 'subway', lines: [{ ref: 'U1', name: '', variants: 1 }] }]);
    assert.deepEqual(parseRouteCatalog({ elements: [] }), []);
    assert.deepEqual(parseRouteCatalog(null), []);
});

test('natural order: 2 before 10, letters after digits, case ignored', () => {
    const groups = parseRouteCatalog({
        elements: ['M10', '10', 'M2', '2', 'm1', '1'].map((ref) => rel({ route: 'tram', ref })),
    });
    assert.deepEqual(refs(groups[0]), ['1', '2', '10', 'm1', 'M2', 'M10']);
});

test('a train line is long-distance only if all of its variants are', () => {
    const groups = parseRouteCatalog({
        elements: [
            rel({ route: 'train', ref: 'ICE 1', service: 'high_speed' }),
            rel({ route: 'train', ref: 'ICE 1', service: 'long_distance' }),
            rel({ route: 'train', ref: 'RE 5', service: 'regional' }),
            rel({ route: 'train', ref: 'X 9' }), // untagged service
            rel({ route: 'train', ref: 'IRE 3', service: 'long_distance' }),
            rel({ route: 'train', ref: 'IRE 3', service: 'regional' }),
        ],
    });
    assert.deepEqual(
        groups.map((g) => [g.kind, refs(g)]),
        [
            ['train', ['IRE 3', 'RE 5', 'X 9']],
            ['train_long', ['ICE 1']],
        ],
    );
});

test('the same number on two kinds of rail is listed under both', () => {
    const groups = parseRouteCatalog({
        elements: [
            rel({ route: 'tram', ref: '1', from: 'A', to: 'B' }),
            rel({ route: 'subway', ref: '1', name: 'Metro 1' }),
        ],
    });
    assert.deepEqual(groups, [
        { kind: 'subway', lines: [{ ref: '1', name: 'Metro 1', variants: 1 }] },
        { kind: 'tram', lines: [{ ref: '1', name: 'A – B', variants: 1 }] },
    ]);
});
