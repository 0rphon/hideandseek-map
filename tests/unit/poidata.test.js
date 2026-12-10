'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    poiAreaBbox,
    poiAreaCovers,
    poiAreaQuery,
    bboxAreaKm2,
    POI_AREA_MARGIN_KM,
    POI_AREA_MAX_KM2,
} = require('../../js/poidata.js');

// Nominatim's bounding box of Berlin: south, north, west, east
const BERLIN = [52.3382448, 52.6755087, 13.088345, 13.7611609];
const KM_PER_DEG = 111.32;

test('the data set reaches at least the margin beyond the city on every side', () => {
    const [south, north, west, east] = poiAreaBbox(BERLIN);
    assert.ok((BERLIN[0] - south) * KM_PER_DEG >= POI_AREA_MARGIN_KM);
    assert.ok((north - BERLIN[1]) * KM_PER_DEG >= POI_AREA_MARGIN_KM);
    const kmPerDegLng = KM_PER_DEG * Math.cos((north * Math.PI) / 180);
    assert.ok((BERLIN[2] - west) * kmPerDegLng >= POI_AREA_MARGIN_KM);
    assert.ok((east - BERLIN[3]) * kmPerDegLng >= POI_AREA_MARGIN_KM);
    // … but not absurdly more (rounding to 0.01° ≈ 1 km)
    assert.ok((BERLIN[0] - south) * KM_PER_DEG < POI_AREA_MARGIN_KM + 2);
});

test('the box is rounded to 0.01°, so the query text is short and stable', () => {
    const box = poiAreaBbox(BERLIN);
    assert.deepEqual(box, [52.11, 52.91, 12.71, 14.14]);
    for (const v of box) assert.equal(Number(v.toFixed(2)), v);
    assert.deepEqual(poiAreaBbox(BERLIN), box);
});

test('the box stays within the world', () => {
    const [south, north, west, east] = poiAreaBbox([-89.95, 89.95, -179.99, 179.99]);
    assert.deepEqual([south, north, west, east], [-90, 90, -180, 180]);
});

test('a search circle anywhere in the city is covered, one far outside is not', () => {
    const corners = [
        [BERLIN[0], BERLIN[2]],
        [BERLIN[0], BERLIN[3]],
        [BERLIN[1], BERLIN[2]],
        [BERLIN[1], BERLIN[3]],
        [52.52, 13.405],
    ];
    for (const [lat, lng] of corners) {
        assert.equal(poiAreaCovers(BERLIN, lat, lng, POI_AREA_MARGIN_KM), true, `${lat},${lng}`);
    }
    // Potsdam's far side: the circle would stick out of the data set
    assert.equal(poiAreaCovers(BERLIN, 52.4, 12.9, POI_AREA_MARGIN_KM), false);
    // a small circle there still fits
    assert.equal(poiAreaCovers(BERLIN, 52.4, 12.9, 5), true);
    assert.equal(poiAreaCovers(BERLIN, 48.1, 11.5, 1), false, 'Munich');
});

test('a huge "city" has no data sets at all', () => {
    // Japan's bounding box
    const japan = [20.2145811, 45.7112046, 122.7141754, 154.205541];
    assert.ok(bboxAreaKm2(japan) > 1_000_000);
    assert.ok(bboxAreaKm2(japan) > POI_AREA_MAX_KM2);
    assert.equal(poiAreaCovers(japan, 35.68, 139.76, 1), false, 'Tokyo');
    // Berlin is far below the limit
    const berlin = bboxAreaKm2(BERLIN);
    assert.ok(berlin > 1500 && berlin < 2000, `Berlin's box: ${berlin} km²`);
    assert.ok(berlin < POI_AREA_MAX_KM2);
});

test('query: nodes, ways and relations in the box, centres only', () => {
    const query = poiAreaQuery('["amenity"="hospital"]', [52.11, 52.91, 12.71, 14.14]);
    assert.equal(
        query,
        `[out:json][timeout:90];
(
  node(52.11,12.71,52.91,14.14)["amenity"="hospital"];
  way(52.11,12.71,52.91,14.14)["amenity"="hospital"];
  relation(52.11,12.71,52.91,14.14)["amenity"="hospital"];
);
out center tags;`,
    );
});
