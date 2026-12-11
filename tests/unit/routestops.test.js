'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extractRouteStops, clusterStopPoints } = require('../../js/routestops.js');

// Real Overpass answer for Berlin's U2 (two directions, 29 stations),
// © OpenStreetMap contributors, ODbL.
const u2 = JSON.parse(
    fs.readFileSync(path.join(__dirname, '../fixtures/overpass-u2.json'), 'utf8'),
);

test('U2: one dot per station, not one per platform and direction', () => {
    const stops = extractRouteStops(u2);
    const names = stops.map((s) => s.name);

    // 57 stop nodes + 33 platform ways collapse to the 29 stations of the line
    assert.equal(stops.length, 29, names.join(', '));
    assert.equal(new Set(names).size, 29, 'every station appears exactly once');
    for (const expected of ['Pankow', 'Alexanderplatz', 'Zoologischer Garten', 'Ruhleben']) {
        assert.ok(
            names.some((n) => n.includes(expected)),
            `${expected} missing in ${names.join(', ')}`,
        );
    }
    for (const s of stops) {
        assert.ok(s.lat > 52.4 && s.lat < 52.6 && s.lng > 13.2 && s.lng < 13.5, s.name);
    }
});

test('the dot sits on the track (stop positions), not on a platform', () => {
    const stops = clusterStopPoints([
        { name: 'A', lat: 52.5, lng: 13.4, isStop: true },
        { name: 'A', lat: 52.5002, lng: 13.4, isStop: true },
        { name: 'A', lat: 52.501, lng: 13.401, isStop: false },
    ]);
    assert.equal(stops.length, 1);
    assert.ok(Math.abs(stops[0].lat - 52.5001) < 1e-9);
    assert.equal(stops[0].lng, 13.4);
});

test('same name far apart stays separate; different names close together merge', () => {
    const stops = clusterStopPoints([
        { name: 'Hauptstraße', lat: 52.5, lng: 13.4, isStop: true },
        { name: 'Hauptstraße', lat: 52.52, lng: 13.4, isStop: true }, // ~2.2 km away
        { name: 'Markt', lat: 52.6, lng: 13.5, isStop: true },
        { name: 'U Markt', lat: 52.6002, lng: 13.5, isStop: false }, // ~22 m away
    ]);
    assert.deepEqual(stops.map((s) => s.name).sort(), ['Hauptstraße', 'Hauptstraße', 'Markt']);
});

test('staggered stops with the same name merge within 400 m', () => {
    const stops = clusterStopPoints([
        { name: 'Rathaus', lat: 52.5, lng: 13.4, isStop: false },
        { name: 'Rathaus', lat: 52.5025, lng: 13.4, isStop: false }, // ~280 m
    ]);
    assert.equal(stops.length, 1);
});

test('unnamed stops only merge by distance', () => {
    const stops = clusterStopPoints([
        { name: '', lat: 52.5, lng: 13.4, isStop: true },
        { name: '', lat: 52.503, lng: 13.4, isStop: true }, // ~330 m
    ]);
    assert.equal(stops.length, 2);
});

test('role-less stop members of old-style relations are picked up', () => {
    const stops = extractRouteStops({
        elements: [
            {
                type: 'relation',
                id: 1,
                members: [
                    { type: 'node', ref: 10, role: '' },
                    { type: 'node', ref: 11, role: '' }, // not a stop (no tags)
                    { type: 'way', ref: 20, role: '' }, // track
                ],
            },
            { type: 'node', id: 10, lat: 1, lon: 2, tags: { highway: 'bus_stop', name: 'X' } },
            { type: 'node', id: 11, lat: 1.5, lon: 2 },
        ],
    });
    assert.deepEqual(stops, [{ name: 'X', lat: 1, lng: 2 }]);
});

test('empty and malformed input gives no stops', () => {
    assert.deepEqual(extractRouteStops({}), []);
    assert.deepEqual(extractRouteStops({ elements: [{ type: 'relation', id: 1 }] }), []);
    assert.deepEqual(extractRouteStops(null), []);
});

// ── The stations of the whole map ─────────────────────────────────────────────
const { mergeLineStations, stopDistanceM } = require('../../js/routestops.js');

test('lines that meet share one station; it lists all of them', () => {
    const stop = (name, lat, lng) => ({ name, lat, lng });
    const lines = [
        {
            ref: 'U2',
            stops: [
                stop('Alexanderplatz', 52.5215, 13.4112),
                stop('Klosterstraße', 52.5172, 13.4125),
            ],
        },
        // the other platform of the same station, 45 m away, under another name
        {
            ref: 'U8',
            stops: [
                stop('S+U Alexanderplatz', 52.5219, 13.4114),
                stop('Jannowitzbrücke', 52.5152, 13.418),
            ],
        },
        // … and the tram stop of the same name across the square, 250 m away
        { ref: 'M4', stops: [stop('S+U Alexanderplatz', 52.5225, 13.415)] },
    ];
    const stations = mergeLineStations(lines);
    assert.equal(stations.length, 3);
    const alex = stations.find((s) => s.lines.length === 3);
    assert.deepEqual(alex.lines, ['U2', 'U8', 'M4']);
    assert.equal(alex.name, 'S+U Alexanderplatz'); // the name most of its stops carry
    assert.equal(alex.stops.length, 3);
    // in the middle of its stops, and it knows how far they are apart
    for (const s of alex.stops) assert.ok(stopDistanceM(alex, s) <= alex.spread + 1e-6);
    assert.ok(alex.spread > 100 && alex.spread < 250, String(alex.spread));
    assert.equal(alex.id, `${alex.lat.toFixed(5)},${alex.lng.toFixed(5)}`);
    assert.deepEqual(
        stations.map((s) => s.name),
        ['Jannowitzbrücke', 'Klosterstraße', 'S+U Alexanderplatz'],
    );
    // the stops themselves are handed back, not copies
    assert.ok(alex.stops.includes(lines[0].stops[0]));
});

test('stations far apart stay apart, whatever they are called; no lines, no stations', () => {
    const lines = [
        {
            ref: 'A',
            stops: [
                { name: 'Markt', lat: 52.5, lng: 13.4 },
                { name: '', lat: 52.6, lng: 13.4 },
            ],
        },
        {
            ref: 'B',
            stops: [
                { name: 'Markt', lat: 52.51, lng: 13.4 },
                { name: '', lat: 52.6003, lng: 13.4 },
            ],
        },
    ];
    const stations = mergeLineStations(lines);
    // the two "Markt" are 1.1 km apart; the unnamed stops 33 m
    assert.equal(stations.length, 3);
    assert.deepEqual(
        stations.filter((s) => s.name === 'Markt').map((s) => s.lines),
        [['A'], ['B']],
    );
    assert.deepEqual(stations.find((s) => s.name === '').lines, ['A', 'B']);
    assert.deepEqual(mergeLineStations([]), []);
    assert.deepEqual(mergeLineStations([{ ref: 'A', stops: [] }]), []);
});

test('merging a whole network is quick and agrees with comparing every pair', () => {
    // 3,000 stops on a grid of streets 150 m apart, in four lines
    const lines = [0, 1, 2, 3].map((n) => ({ ref: `L${n}`, stops: [] }));
    let seed = 7;
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 3000; i++) {
        lines[i % 4].stops.push({
            name: rand() < 0.5 ? `Stop ${Math.floor(rand() * 400)}` : '',
            lat: 52.4 + Math.floor(rand() * 150) * 0.00135,
            lng: 13.2 + Math.floor(rand() * 150) * 0.0022,
        });
    }
    const started = Date.now();
    const stations = mergeLineStations(lines);
    assert.ok(Date.now() - started < 1500);
    assert.equal(
        stations.reduce((n, s) => n + s.stops.length, 0),
        3000,
    );
    // no two stations are left that the rules would have merged
    for (let i = 0; i < stations.length; i += 7) {
        for (const a of stations[i].stops) {
            for (let j = 0; j < stations.length; j++) {
                if (j === i) continue;
                for (const b of stations[j].stops) {
                    const d = stopDistanceM(a, b);
                    const sameName = a.name !== '' && a.name.toLowerCase() === b.name.toLowerCase();
                    assert.ok(!(d <= 60 || (sameName && d <= 400)), `${a.name} / ${b.name}: ${d}`);
                }
            }
        }
    }
});
