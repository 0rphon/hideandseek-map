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
