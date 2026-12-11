'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const geo = require('../../js/geo.js');
const Q = require('../../js/questions.js');
const E = require('../../js/qengine.js');

const { geoDist, geoDest, geoPointIndex, geoLineIndex, geoAreaIndex, geoRingTest } = geo;
const MILE = Q.Q_MILE;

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

// ── A made-up city of about 30 × 30 km ────────────────────────────────────────
const SOUTH = 52.38;
const NORTH = 52.66;
const WEST = 13.15;
const EAST = 13.65;
const SPLIT_LNG = 13.4; // the border between its two boroughs

function makeWorld(seed = 1) {
    const rand = rng(seed);
    const point = () => ({
        lat: SOUTH + rand() * (NORTH - SOUTH),
        lng: WEST + rand() * (EAST - WEST),
    });
    const sites = (n, prefix) =>
        Array.from({ length: n }, (_, i) => ({
            id: `${prefix}${i}`,
            name: `${prefix} ${i}`,
            ...point(),
        }));
    const pointSet = (list) => ({ sites: list, index: geoPointIndex(list) });

    const stations = Array.from({ length: 220 }, (_, i) => ({
        id: `s${i}`,
        name: i % 7 === 0 ? `Platz ${i}` : `Bahnhof-Nr ${i}`,
        ...point(),
        lines: [`L${i % 5}`, ...(i % 11 === 0 ? ['X9'] : [])],
        spread: 0,
    }));

    // a river from west to east and a lake
    const river = [];
    for (let i = 0; i <= 40; i++) {
        river.push([52.5 + Math.sin(i / 5) * 0.02, WEST + ((EAST - WEST) * i) / 40]);
    }
    const lake = [
        [52.58, 13.25],
        [52.58, 13.29],
        [52.6, 13.29],
        [52.6, 13.25],
    ];
    const lakeLine = [...lake, lake[0]];
    const water = {
        lines: [river, lakeLine],
        index: geoLineIndex([river, lakeLine]),
        areas: geoAreaIndex([[lake]]),
        fill: [lake],
    };

    const box = (west, east) => [
        [SOUTH, west],
        [SOUTH, east],
        [NORTH, east],
        [NORTH, west],
    ];
    const division = (id, name, ring) => {
        const closed = [...ring, ring[0]];
        return {
            id,
            name,
            rings: [ring],
            index: geoAreaIndex([[ring]]),
            border: geoLineIndex([closed]),
        };
    };
    const border = [
        [SOUTH, SPLIT_LNG],
        [NORTH, SPLIT_LNG],
    ];
    const boroughs = {
        divisions: [
            division('r1', 'Westend', box(WEST, SPLIT_LNG)),
            division('r2', 'Ostend', box(SPLIT_LNG, EAST)),
        ],
        lines: [border],
        index: geoLineIndex([border]),
    };

    // two transit lines: one along 52.45, one along 52.6
    const track = (lat) =>
        Array.from({ length: 21 }, (_, i) => [lat, WEST + ((EAST - WEST) * i) / 20]);
    const transitLines = [track(52.45), track(52.6)];
    const transit = {
        refs: ['U1', 'U2'],
        lines: transitLines,
        owner: [0, 1],
        index: geoLineIndex(transitLines),
    };

    return {
        zoneRadius: Q.qZoneRadius('M'),
        stations,
        places: {
            museum: pointSet(sites(60, 'Museum')),
            hospital: pointSet(sites(25, 'Klinik')),
            zoo: pointSet(sites(1, 'Zoo')),
            airport: pointSet([]),
            water,
        },
        admin: { 4: boroughs },
        adminLevels: { 1: null, 2: null, 3: null, 4: 9, 0: null },
        transit,
        rand,
        point,
    };
}

const record = (k, extra = {}) => ({ id: 'q1', u: 1, k, t0: 1, ...extra });

// A point somewhere in the real hiding zone of a station (no slack)
function inZone(world, station) {
    const d = Math.sqrt(world.rand()) * world.zoneRadius;
    return geoDest(station.lat, station.lng, world.rand() * 360, d);
}

// Every kind of question the tool can work out, asked from `at`
function workableQuestions(world, at) {
    const from = geoDest(at[0], at[1], world.rand() * 360, 3 * MILE);
    return [
        record('radar:1', { at }),
        record('radar:3', { at }),
        record('radar:choose', { at, m: 2222 }),
        record('thermometer:3', { at, from }),
        record('matching:museum', { at }),
        record('matching:hospital', { at }),
        record('matching:zoo', { at }),
        record('matching:adm4', { at }),
        record('matching:line', { at, line: 'L2' }),
        record('matching:namelen', { at, len: 8, st: 'Platz 14' }),
        record('measuring:museum', { at }),
        record('measuring:water', { at }),
        record('measuring:border2', { at }),
        record('tentacles:museum', { at }),
        record('tentacles:hospital', { at }),
        record('tentacles:metro', { at }),
    ];
}

test('the list has the 80 questions of the game, 58 of them in a small and 71 in a medium one', () => {
    assert.equal(Q.Q_LIST.length, 80);
    assert.equal(Q.qAvailable('S').length, 58);
    assert.equal(Q.qAvailable('M').length, 71);
    assert.equal(Q.qAvailable('L').length, 80);
    const perCategory = (size) => Q.Q_CATEGORY_KEYS.map((cat) => Q.qAvailable(size, cat).length);
    assert.deepEqual(perCategory('S'), [20, 20, 2, 10, 0, 6]);
    assert.deepEqual(perCategory('M'), [20, 20, 3, 10, 4, 14]);
    assert.deepEqual(perCategory('L'), [20, 20, 4, 10, 8, 18]);
    assert.equal(new Set(Q.Q_LIST.map((def) => def.key)).size, 80);
    // an unknown size is played as a medium game
    assert.equal(Q.qAvailable('?').length, 71);
});

test('game sizes set the hiding zone and the time to answer', () => {
    assert.ok(Math.abs(Q.qZoneRadius('S') - 402.336) < 0.001);
    assert.ok(Math.abs(Q.qZoneRadius('M') - 402.336) < 0.001);
    assert.ok(Math.abs(Q.qZoneRadius('L') - 804.672) < 0.001);
    assert.equal(Q.qAnswerMinutes(Q.qDef('radar:3'), 'M'), 5);
    assert.equal(Q.qAnswerMinutes(Q.qDef('photos:tree'), 'M'), 10);
    assert.equal(Q.qAnswerMinutes(Q.qDef('photos:tree'), 'L'), 20);
    assert.deepEqual(
        [Q.Q_SIZES.S.hidingMin, Q.Q_SIZES.M.hidingMin, Q.Q_SIZES.L.hidingMin],
        [30, 60, 180],
    );
});

test('a saved question keeps only what belongs to it', () => {
    const clean = Q.qCleanRecord({
        id: 'abc',
        k: 'radar:3',
        at: ['52.5', 13.4123456789],
        t0: 1000,
        a: 'yes',
        junk: 'x',
        m: 'not a number',
        note: '',
    });
    assert.deepEqual(clean, {
        id: 'abc',
        u: 0,
        k: 'radar:3',
        at: [52.5, 13.412346],
        t0: 1000,
        a: 'yes',
    });
    assert.equal(Q.qCleanRecord({ id: 'abc', k: 'radar:7' }), null); // no such question
    assert.equal(Q.qCleanRecord({ k: 'radar:3' }), null); // no id
    assert.equal(Q.qCleanRecord('radar:3'), null);
    assert.equal(Q.qCleanRecord({ id: 'a', k: 'radar:3', at: [91, 0] }).at, undefined);
});

test('a question is travelling, asked or answered; its distance comes from the list or the record', () => {
    assert.equal(Q.qStatus({ k: 'thermometer:3', from: [1, 1] }), 'travel');
    assert.equal(Q.qStatus({ k: 'radar:3', t0: 5 }), 'asked');
    assert.equal(Q.qStatus({ k: 'radar:3', t0: 5, a: 'no' }), 'answered');
    assert.equal(Q.qMetres({ k: 'radar:3' }), 3 * MILE);
    assert.equal(Q.qMetres({ k: 'radar:choose', m: 750 }), 750);
    assert.equal(Q.qMetres({ k: 'radar:choose' }), null);
    assert.equal(Q.qMetres({ k: 'tentacles:zoo' }), 15 * MILE);
    assert.equal(Q.qMetres({ k: 'matching:zoo' }), null);
});

test('asking again is counted: a veto counts, a randomised question does not', () => {
    const records = [
        { k: 'radar:3', t0: 1, a: 'yes' },
        { k: 'radar:3', t0: 2, a: 'veto' },
        { k: 'radar:3', t0: 3, a: 'no', rnd: 1 },
        { k: 'radar:5', t0: 4 },
        { k: 'thermometer:3', from: [1, 1] }, // not asked yet
    ];
    assert.equal(Q.qTimesAsked(records, 'radar:3'), 2);
    assert.equal(Q.qTimesAsked(records, 'radar:5'), 1);
    assert.equal(Q.qTimesAsked(records, 'thermometer:3'), 0);
});

test('the map data queries are stable texts', () => {
    const bbox = [52.33, 13.08, 52.68, 13.77];
    const museums = Q.qPlaceQuery('museum', bbox);
    assert.match(museums, /nwr\(52\.33,13\.08,52\.68,13\.77\)\["tourism"="museum"\];/);
    assert.match(museums, /out center tags;$/);
    assert.equal(museums, Q.qPlaceQuery('museum', [...bbox]));
    const water = Q.qPlaceQuery('water', bbox);
    assert.match(water, /way\(52\.33,13\.08,52\.68,13\.77\)\["natural"="water"\]\["name"\];/);
    assert.match(water, /out geom;$/);
    assert.match(Q.qAdminLevelQuery(9, bbox), /\["admin_level"="9"\];\nout geom;$/);
    assert.match(Q.qAdminOverviewQuery(bbox), /out tags bb;$/);
    assert.match(Q.qCountryBorderQuery(bbox), /way\(r\)\(52\.33,13\.08,52\.68,13\.77\);/);
    for (const kind of Q.Q_PLACE_KEYS) assert.ok(Q.qPlaceQuery(kind, bbox).length > 60);
});

test('the data area is the play area rounded outwards; only regions are fetched whole', () => {
    assert.deepEqual(
        Q.qDataBbox([52.3382, 13.0883, 52.6755, 13.7611]),
        [52.33, 13.08, 52.68, 13.77],
    );
    // already round: stays as it is (no drift from rounding twice)
    assert.deepEqual(Q.qDataBbox([52.33, 13.08, 52.68, 13.77]), [52.33, 13.08, 52.68, 13.77]);
    assert.deepEqual(Q.qDataBbox([-90.5, -181, 91, 181]), [-90, -180, 90, 180]);
    const berlin = Q.qBboxAreaKm2([52.33, 13.08, 52.68, 13.77]);
    assert.ok(berlin > 1700 && berlin < 1900, String(berlin));
    assert.ok(Q.qDataFits([52.33, 13.08, 52.68, 13.77]));
    assert.ok(!Q.qDataFits([20.21, 122.71, 45.72, 154.21])); // Japan
    assert.equal(Q.Q_DATA_MAX_KM2, 25000);
});

test('which OSM level stands for which division: saved form and first guess', () => {
    assert.deepEqual(Q.qParseAdminSpec(['1=4', '4=9', 'x', '5=6', '2=99']), { 1: 4, 4: 9 });
    assert.deepEqual(Q.qAdminSpec({ 4: 9, 1: 4 }), ['1=4', '4=9']);
    // a country with states, counties, municipalities and boroughs
    assert.deepEqual(Q.qGuessAdminLevels([2, 4, 6, 8, 9, 10]), { 1: 4, 2: 6, 3: 8, 4: 9 });
    // a city-state: state, then boroughs and their parts
    assert.deepEqual(Q.qGuessAdminLevels([4, 9, 10]), { 1: 4, 2: 9, 3: 10 });
    assert.deepEqual(Q.qGuessAdminLevels([]), {});
    // Berlin as OpenStreetMap has it: six stray areas at level 11 are no
    // division of a city with 97 neighbourhoods
    assert.deepEqual(Q.qGuessAdminLevels([4, 9, 10, 11], { 4: 2, 9: 12, 10: 97, 11: 6 }), {
        1: 4,
        2: 9,
        3: 10,
    });
    // … while a finer level with more areas is one
    assert.deepEqual(Q.qGuessAdminLevels([4, 6, 8, 10], { 4: 1, 6: 1, 8: 3, 10: 40 }), {
        1: 4,
        2: 6,
        3: 8,
        4: 10,
    });
    // a coarse level that is left out does not hide the finer ones
    assert.deepEqual(Q.qGuessAdminLevels([4, 6, 9, 10], { 4: 3, 6: 1, 9: 12, 10: 97 }), {
        1: 4,
        2: 9,
        3: 10,
    });
});

test('the name length counts spaces and hyphens', () => {
    assert.equal(E.qeNameLength('S+U Alexanderplatz'), 18);
    assert.equal(E.qeNameLength('Karl-Marx-Straße'), 16);
    assert.equal(E.qeNameLength('  Zoo '), 3);
});

test('what the seekers compare against: their nearest place, their distance, their division', () => {
    const world = makeWorld(2);
    const at = [52.5, 13.3];
    const near = E.qeSeekerRef(record('matching:museum', { at }), world);
    const want = world.places.museum.sites
        .map((s) => ({ s, d: geoDist(at[0], at[1], s.lat, s.lng) }))
        .sort((a, b) => a.d - b.d)[0];
    assert.equal(near.site, want.s);
    assert.ok(Math.abs(near.d - want.d) < 1e-6);
    assert.ok(Math.abs(E.qeSeekerRef(record('measuring:museum', { at }), world).d - want.d) < 1e-6);
    assert.equal(E.qeSeekerRef(record('matching:adm4', { at }), world).area.name, 'Westend');
    assert.equal(
        E.qeSeekerRef(record('matching:adm4', { at: [52.5, 13.5] }), world).area.name,
        'Ostend',
    );
    // in the lake: no distance to water at all
    assert.equal(E.qeSeekerRef(record('measuring:water', { at: [52.59, 13.27] }), world).d, 0);

    const why = (k, extra) => E.qeSeekerRef(record(k, extra), world).why;
    assert.equal(why('photos:tree', { at }), 'manual');
    assert.equal(why('matching:street', { at }), 'manual');
    assert.equal(why('matching:museum', {}), 'input'); // no position yet
    assert.equal(why('matching:line', { at }), 'input'); // no line chosen
    assert.equal(why('radar:choose', { at }), 'input'); // no distance
    assert.equal(why('matching:park', { at }), 'nodata'); // not loaded
    assert.equal(why('matching:airport', { at }), 'nothing'); // none on the map
    assert.equal(why('matching:adm1', { at }), 'nothing'); // the map has no 1st division
    assert.equal(why('matching:adm4', { at: [10, 10] }), 'nothing'); // outside every division
});

test('answers at a point: radar, thermometer, matching, measuring, tentacles', () => {
    const world = makeWorld(3);
    const at = [52.5, 13.3];
    const answer = (k, extra, lat, lng, station) =>
        E.qeAnswerAt(record(k, { at, ...extra }), world, lat, lng, station);

    const [nearLat, nearLng] = geoDest(at[0], at[1], 40, 3 * MILE - 20);
    const [farLat, farLng] = geoDest(at[0], at[1], 40, 3 * MILE + 20);
    assert.equal(answer('radar:3', {}, nearLat, nearLng), 'yes');
    assert.equal(answer('radar:3', {}, farLat, farLng), 'no');

    // travelled east: whoever is further east than half way got hotter
    const from = [52.5, 13.2];
    assert.equal(answer('thermometer:3', { from }, 52.55, 13.26), 'hotter');
    assert.equal(answer('thermometer:3', { from }, 52.55, 13.24), 'colder');

    assert.equal(answer('matching:adm4', {}, 52.6, 13.39), 'yes');
    assert.equal(answer('matching:adm4', {}, 52.6, 13.41), 'no');

    const museum = E.qeSeekerRef(record('matching:museum', { at }), world).site;
    assert.equal(answer('matching:museum', {}, museum.lat, museum.lng), 'yes');
    const other = world.places.museum.sites.find((s) => s !== museum);
    assert.equal(answer('matching:museum', {}, other.lat, other.lng), 'no');
    assert.equal(answer('measuring:museum', {}, museum.lat, museum.lng), 'closer');

    const station = { name: 'Platz 14', lines: ['L2'] };
    assert.equal(answer('matching:line', { line: 'L2' }, 0, 0, station), 'yes');
    assert.equal(answer('matching:line', { line: 'L3' }, 0, 0, station), 'no');
    assert.equal(answer('matching:namelen', { len: 8 }, 0, 0, station), 'yes');
    assert.equal(answer('matching:namelen', { len: 9 }, 0, 0, station), 'no');
    assert.equal(answer('matching:line', { line: 'L2' }, 0, 0, null), null);

    // tentacles: out of reach, or the nearest of the places within reach
    const tentacle = record('tentacles:museum', { at: [museum.lat, museum.lng] });
    assert.ok(E.qeSeekerRef(tentacle, world).sites.includes(museum));
    assert.equal(E.qeAnswerAt(tentacle, world, museum.lat, museum.lng), 'p:' + museum.id);
    const [outLat, outLng] = geoDest(museum.lat, museum.lng, 40, MILE + 20);
    assert.equal(E.qeAnswerAt(tentacle, world, outLat, outLng), 'none');
    // nothing of the kind within reach: a null question, the tool has no answer
    const [zoo] = world.places.zoo.sites;
    const [awayLat, awayLng] = geoDest(zoo.lat, zoo.lng, 0, 16 * MILE);
    const noZoo = record('tentacles:zoo', { at: [awayLat, awayLng] });
    assert.equal(E.qeSeekerRef(noZoo, world).why, 'nothing');
    assert.equal(E.qeAnswerAt(noZoo, world, zoo.lat, zoo.lng), null);
    // the nearest line: U1 runs along 52.45, U2 along 52.6
    const metro = record('tentacles:metro', { at: [52.52, 13.4] });
    assert.equal(E.qeAnswerAt(metro, world, 52.47, 13.4), 'l:U1');
    assert.equal(E.qeAnswerAt(metro, world, 52.58, 13.4), 'l:U2');

    assert.equal(answer('photos:tree', {}, 52.5, 13.3), null);
    assert.equal(answer('matching:park', {}, 52.5, 13.3), null);
});

test('the true station is never ruled out: whatever a hider answers from their zone stays possible', () => {
    let checked = 0;
    for (const seed of [11, 12, 13]) {
        const world = makeWorld(seed);
        for (let round = 0; round < 12; round++) {
            const seekers = world.point();
            const at = [seekers.lat, seekers.lng];
            for (const question of workableQuestions(world, at)) {
                const ref = E.qeSeekerRef(question, world);
                if (!ref.ok) continue;
                for (let i = 0; i < 40; i++) {
                    const station =
                        world.stations[Math.floor(world.rand() * world.stations.length)];
                    const [lat, lng] = inZone(world, station);
                    const answer = E.qeAnswerAt(question, world, lat, lng, station, ref);
                    assert.ok(answer, question.k);
                    assert.ok(
                        E.qeStationCan(question, world, station, answer, ref),
                        `${question.k}: station ${station.id} ruled out by its own answer "${answer}" (seed ${seed})`,
                    );
                    checked++;
                }
            }
        }
    }
    assert.ok(checked > 15000, String(checked));
});

test('a station is ruled out when no point of its zone gives the answer', () => {
    // Dense sampling of the zone (with its slack) is the reference
    let ruledOut = 0;
    let wrong = 0;
    let total = 0;
    for (const seed of [21, 22]) {
        const world = makeWorld(seed);
        for (let round = 0; round < 6; round++) {
            const seekers = world.point();
            const at = [seekers.lat, seekers.lng];
            for (const question of workableQuestions(world, at)) {
                const ref = E.qeSeekerRef(question, world);
                if (!ref.ok) continue;
                for (let i = 0; i < 12; i++) {
                    const station =
                        world.stations[Math.floor(world.rand() * world.stations.length)];
                    const r = E.qeZoneRadius(world, station);
                    const seen = new Set();
                    for (let ring = 0; ring <= 14; ring++) {
                        const n = ring === 0 ? 1 : ring * 8;
                        for (let j = 0; j < n; j++) {
                            const [lat, lng] = geoDest(
                                station.lat,
                                station.lng,
                                (j * 360) / n,
                                (r * ring) / 14,
                            );
                            seen.add(E.qeAnswerAt(question, world, lat, lng, station, ref));
                        }
                    }
                    for (const { a } of E.qeAnswers(question, world, ref)) {
                        const can = E.qeStationCan(question, world, station, a, ref);
                        total++;
                        if (!can) ruledOut++;
                        // ruled out although the dense sampling found the answer: never
                        assert.ok(can || !seen.has(a), `${question.k} "${a}" at ${station.id}`);
                        // kept although the dense sampling did not find it: only by a sliver
                        if (can && !seen.has(a)) wrong++;
                    }
                }
            }
        }
    }
    assert.ok(ruledOut > total * 0.25, `${ruledOut} of ${total} ruled out`);
    assert.ok(wrong < total * 0.01, `${wrong} of ${total} kept without reason`);
});

test('verdicts: every answer narrows the list, silent answers and unloaded data do not', () => {
    const world = makeWorld(31);
    const hiderStation = world.stations[17];
    const [hLat, hLng] = inZone(world, hiderStation);
    const ask = (k, extra, id) => {
        const q = record(k, { ...extra, id });
        return { ...q, a: E.qeAnswerAt(q, world, hLat, hLng, hiderStation), t1: 2 };
    };
    const at1 = [52.45, 13.25];
    const at2 = [52.6, 13.55];
    const records = [
        ask('radar:5', { at: at1 }, 'a'),
        ask('matching:adm4', { at: at2 }, 'b'),
        ask('measuring:museum', { at: at1 }, 'c'),
        ask('thermometer:3', { at: at2, from: at1 }, 'd'),
        ask('matching:line', { at: at2, line: 'L2' }, 'e'),
    ];
    let before = world.stations.length;
    for (let n = 1; n <= records.length; n++) {
        const verdict = E.qeVerdicts(records.slice(0, n), world);
        assert.ok(verdict.possible[17], 'the hider station stays');
        assert.ok(verdict.count <= before);
        assert.equal(verdict.count, verdict.possible.filter(Boolean).length);
        before = verdict.count;
    }
    const all = E.qeVerdicts(records, world);
    assert.ok(all.count < world.stations.length / 4, String(all.count));
    // every ruled-out station names the first question that did it
    all.possible.forEach((possible, i) => {
        assert.equal(all.by[i] === null, possible);
        if (!possible) assert.ok('abcde'.includes(all.by[i]));
    });

    // Photos, vetoes, "cannot answer" and unanswered questions change nothing
    const silent = [
        { id: 'p', k: 'photos:tree', t0: 1, a: 'sent' },
        { id: 'v', k: 'radar:1', at: at1, t0: 1, a: 'veto' },
        { id: 'n', k: 'matching:airport', at: at1, t0: 1, a: 'cannot' },
        { id: 'w', k: 'radar:1', at: at1, t0: 1 },
        // answered, but the parks are not loaded: says nothing yet
        { id: 'x', k: 'matching:park', at: at1, t0: 1, a: 'yes' },
    ];
    assert.equal(E.qeVerdicts(silent, world).count, world.stations.length);

    // By hand
    const manual = E.qeVerdicts([], world, { ruledOut: (station) => station.id === 's3' });
    assert.equal(manual.count, world.stations.length - 1);
    assert.equal(manual.by[3], 'manual');
});

test('verdicts are kept between calls and worked out again when a question changes', () => {
    const world = makeWorld(32);
    const cache = new Map();
    const q = { id: 'a', k: 'radar:3', at: [52.5, 13.4], t0: 1, a: 'yes' };
    const first = E.qeVerdicts([q], world, { cache });
    assert.ok(cache.has('a'));
    const kept = cache.get('a');
    E.qeVerdicts([{ ...q, note: 'hello', u: 9 }], world, { cache });
    assert.equal(cache.get('a'), kept); // a note is not a new question
    const flipped = E.qeVerdicts([{ ...q, a: 'no' }], world, { cache });
    assert.notEqual(cache.get('a'), kept);
    assert.ok(first.count + flipped.count >= world.stations.length);
    // not kept while the data is missing, so it is tried again later
    E.qeVerdicts([{ id: 'x', k: 'matching:park', at: [52.5, 13.4], t0: 1, a: 'yes' }], world, {
        cache,
    });
    assert.ok(!cache.has('x'));
});

test('a split says how many stations each answer leaves', () => {
    const world = makeWorld(41);
    const at = [52.52, 13.4];
    const radar = E.qeSplit(record('radar:5', { at }), world, world.stations);
    assert.equal(radar.total, world.stations.length);
    assert.deepEqual(
        radar.answers.map((x) => x.a),
        ['yes', 'no'],
    );
    const [yes, no] = radar.answers.map((x) => x.n);
    // stations on the border count for both answers, nobody is lost
    assert.ok(yes + no >= radar.total);
    assert.ok(yes + no <= radar.total * 1.25);
    assert.ok(yes > 10 && no > 10);

    // the names of the places within reach, then "none"
    const [museum] = world.places.museum.sites;
    const tent = E.qeSplit(
        record('tentacles:museum', { at: [museum.lat, museum.lng] }),
        world,
        world.stations,
    );
    assert.equal(tent.answers.at(-1).a, 'none');
    assert.ok(tent.answers.some((x) => x.a === 'p:' + museum.id && x.name === museum.name));
    assert.ok(tent.answers.at(-1).n > world.stations.length * 0.8);

    assert.equal(E.qeSplit(record('photos:tree', { at }), world, world.stations), null);
    assert.equal(E.qeSplit(record('matching:park', { at }), world, world.stations), null);

    // An even split is worth more than a lopsided one
    const even = { total: 100, answers: [{ n: 50 }, { n: 50 }] };
    const lopsided = { total: 100, answers: [{ n: 95 }, { n: 5 }] };
    const nothing = { total: 100, answers: [{ n: 100 }, { n: 0 }] };
    assert.equal(E.qeExpectedLeft(even), 50);
    assert.ok(E.qeExpectedLeft(lopsided) > 90 && E.qeExpectedLeft(lopsided) < 100);
    assert.equal(E.qeExpectedLeft(nothing), 100);
});

test('the drawn region is where the answer holds', () => {
    const world = makeWorld(51);
    const rand = world.rand;
    const at = [52.5, 13.38];
    const from = geoDest(at[0], at[1], 250, 3 * MILE);
    const museum = world.places.museum.sites[0];
    const cases = [
        [record('radar:3', { at }), 'yes'],
        [record('radar:3', { at }), 'no'],
        [record('thermometer:3', { at, from }), 'hotter'],
        [record('thermometer:3', { at, from }), 'colder'],
        [record('matching:museum', { at }), 'yes'],
        [record('matching:museum', { at }), 'no'],
        [record('matching:adm4', { at }), 'yes'],
        [record('tentacles:museum', { at: [museum.lat, museum.lng] }), 'p:' + museum.id],
        [record('tentacles:museum', { at: [museum.lat, museum.lng] }), 'none'],
    ];
    for (const [q, answer] of cases) {
        const region = E.qeRegion(q, world, answer);
        assert.ok(region, `${q.k} ${answer}`);
        const tests = region.rings.map(geoRingTest);
        let checked = 0;
        for (let i = 0; i < 600; i++) {
            const p = world.point();
            const got = E.qeAnswerAt(q, world, p.lat, p.lng);
            const inside = tests.some((inRing) => inRing(p.lat, p.lng));
            // points within a few metres of the outline may fall either way
            const near = region.rings.some((ring) =>
                geoLineIndex([[...ring, ring[0]]]).nearest(p.lat, p.lng, 15),
            );
            if (near) continue;
            assert.equal(inside === (region.allowed === 'in'), got === answer, `${q.k} ${answer}`);
            checked++;
        }
        assert.ok(checked > 400);
    }

    // Measuring: circles of the seekers' own distance around every place
    const q = record('measuring:hospital', { at });
    const closer = E.qeRegion(q, world, 'closer');
    const d = E.qeSeekerRef(q, world).d;
    assert.equal(closer.allowed, 'in');
    assert.equal(closer.discs.r, d);
    assert.equal(closer.discs.sites, world.places.hospital.sites);
    assert.equal(E.qeRegion(q, world, 'further').allowed, 'out');
    for (let i = 0; i < 300; i++) {
        const p = world.point();
        const within = world.places.hospital.sites.some(
            (s) => geoDist(p.lat, p.lng, s.lat, s.lng) < d,
        );
        assert.equal(E.qeAnswerAt(q, world, p.lat, p.lng) === 'closer', within);
    }
    // … or a band of that width along the water
    const water = E.qeRegion(record('measuring:water', { at }), world, 'closer');
    assert.equal(water.buffer.lines, world.places.water.lines);
    assert.ok(water.buffer.r > 0);
    assert.equal(water.buffer.fill, world.places.water.fill);

    assert.equal(E.qeRegion(record('photos:tree', { at }), world, 'sent'), null);
    assert.equal(E.qeRegion(record('radar:3', { at }), world, 'veto'), null);
    assert.equal(E.qeRegion(record('matching:line', { at, line: 'L1' }), world, 'yes'), null);
    void rand;
});
