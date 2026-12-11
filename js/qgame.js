'use strict';

// ── The game on this device ───────────────────────────────────────────────────
// What the seekers have asked and found out, as it is saved with the game
// (statemerge.js), and what follows from it: which stations can still be the
// hider's. Everything that shows any of it (the map, the lists, the cards) is
// redrawn from here whenever something changes.

// ── The map's settings for questions (part of the saved map) ──────────────────
let gameSize = Q_DEFAULT_SIZE;
// { 1: 4, 4: 9 } the OSM admin_level of the game's 1st … 4th division, as
// chosen in the map maker. Empty: worked out from the map (divisions.js).
let adminExplicit = {};

// ── The round ─────────────────────────────────────────────────────────────────
let qRecords = []; // the questions, in the order they were asked (questions.js)
let qOut = new Set(); // 'lat,lng' of stations ruled out by hand
let qBan = new Set(); // 'radar:3' / 'cat:photos' – blocked by a curse
let qRoundRec = null; // the round's clock (round.js)
// ── The game ──────────────────────────────────────────────────────────────────
let qPlaceOff = new Set(); // 'museum:n123' – places that do not count
let qPlaceAdded = []; // records { id, u, kind, name, at } – places put on by hand
let qResults = []; // records of finished rounds (round.js)

const qNewId = () => Math.random().toString(36).slice(2, 10);

// Asked questions by the time they were asked; a thermometer that is still
// travelling comes last
function qSortRecords(records) {
    return records.sort((a, b) => (a.t0 ?? Infinity) - (b.t0 ?? Infinity) || a.u - b.u);
}

// ── Saved-state interface (state.js) ──────────────────────────────────────────
function qSerialise() {
    return {
        size: gameSize,
        adm: qAdminSpec(adminExplicit),
        q: qRecords.map(recordText),
        out: [...qOut],
        ban: [...qBan],
        rd: qRoundRec ? [recordText(qRoundRec)] : [],
        px: [...qPlaceOff],
        pa: qPlaceAdded.map(recordText),
        res: qResults.map(recordText),
    };
}

// target: a normalised state. Plain data – it is simply taken over.
function qApplyState(target) {
    const placesBefore = JSON.stringify([[...qPlaceOff].sort(), qPlaceAdded]);

    gameSize = target.size;
    adminExplicit = qParseAdminSpec(target.adm);
    qRecords = qSortRecords(stateRecords(target, 'q'));
    qOut = new Set(target.out);
    qBan = new Set(target.ban);
    qRoundRec = stateRecords(target, 'rd')[0] ?? null;
    qPlaceOff = new Set(target.px);
    qPlaceAdded = stateRecords(target, 'pa');
    qResults = stateRecords(target, 'res').sort((a, b) => (a.at ?? 0) - (b.at ?? 0));

    if (placesBefore !== JSON.stringify([[...qPlaceOff].sort(), qPlaceAdded])) {
        Q_PLACE_KEYS.forEach(qDataPlacesChanged);
    }
    qDraftDropIfStale();
    qWorldChanged();
    sizeRender();
    divisionsRender();
    roundRender();
}

// ── Changes made on this device ───────────────────────────────────────────────
// Saved (and so sent to the other seekers) by state.js, then worked out here.
function qChanged() {
    updatePermalink();
    qRecomputeSoon();
}

function qPut(record) {
    record.u = Date.now();
    const i = qRecords.findIndex((r) => r.id === record.id);
    if (i >= 0) qRecords[i] = record;
    else qRecords.push(record);
    qSortRecords(qRecords);
    qChanged();
    return record;
}

function qDelete(id) {
    qRecords = qRecords.filter((r) => r.id !== id);
    qChanged();
}

const qRecord = (id) => qRecords.find((r) => r.id === id) ?? null;
// The question that is waiting for the hider's answer – there is only ever one
const qAsked = () => qRecords.find((r) => r.t0 && !r.a) ?? null;
// The thermometer whose seekers are still on their way
const qTravel = () => qRecords.find((r) => !r.t0 && !r.a) ?? null;
const qNumber = (record) => qRecords.indexOf(record) + 1;

function qSetBan(key, on) {
    if (on) qBan.add(key);
    else qBan.delete(key);
    qChanged();
}
const qBanned = (def) => qBan.has(def.key) || qBan.has('cat:' + def.cat);

// ── Stations ruled out by hand ────────────────────────────────────────────────
// Saved by position, so that it survives when lines are added to the map
const QG_OUT_REACH_M = 150;

function qOutStationIds() {
    const ids = new Set();
    for (const spec of qOut) {
        const [lat, lng] = spec.split(',').map(Number);
        const hit = stationIndex.nearest(lat, lng);
        if (hit && hit.d <= QG_OUT_REACH_M) ids.add(hit.point.id);
    }
    return ids;
}

function qSetOut(station, on) {
    for (const spec of [...qOut]) {
        const [lat, lng] = spec.split(',').map(Number);
        const hit = stationIndex.nearest(lat, lng);
        if (!hit || hit.d > QG_OUT_REACH_M || hit.point === station) qOut.delete(spec);
    }
    if (on) qOut.add(`${station.lat.toFixed(5)},${station.lng.toFixed(5)}`);
    qChanged();
}

// ── Which OSM level is the game's n-th division ───────────────────────────────
function qAdminLevels() {
    if (Object.keys(adminExplicit).length) return adminExplicit;
    const overview = qDataGet('adm:overview');
    return overview ? divisionsGuess(overview) : {};
}

// ── The data a question needs ─────────────────────────────────────────────────
// → names of data sets (qdata.js)
function qNeeds(def) {
    switch (def.type) {
        case 'near':
        case 'dist':
        case 'tent':
            return [def.place];
        case 'admin':
        case 'border': {
            if (def.level === 0) return ['adm:0'];
            const explicit = Object.keys(adminExplicit).length > 0;
            const level = qAdminLevels()[def.level];
            if (level) return ['adm:' + level];
            return explicit ? [] : ['adm:overview'];
        }
        default:
            return [];
    }
}

// Start loading what is missing. → 'ok' | 'loading' | 'failed'
function qEnsureData(def) {
    let worst = 'ok';
    for (const name of qNeeds(def)) {
        if (qDataState(name) === 'none') qDataLoad(name);
        const state = qDataState(name);
        if (state === 'failed') worst = 'failed';
        else if (state !== 'ok' && worst !== 'failed') worst = 'loading';
    }
    return worst;
}

// ── The lines of the map, for "which line are you nearest to" ─────────────────
// Metro and light-rail lines if the map has any, else all its lines
let _qTransit = null;
function qTransit() {
    if (_qTransit) return _qTransit;
    const drawn = busRoutesDrawn();
    const metro = drawn.filter((item) => item.type === 'subway' || item.type === 'light_rail');
    const items = metro.length ? metro : drawn;
    const lines = [];
    const owner = [];
    items.forEach((item, i) => {
        for (const chain of item.insideChains ?? item.chains) {
            lines.push(chain);
            owner.push(i);
        }
    });
    _qTransit = { refs: items.map((item) => item.ref), lines, owner, index: geoLineIndex(lines) };
    return _qTransit;
}

// ── Everything the engine needs to know about the map (qengine.js) ────────────
let _qWorld = null;
function qWorld() {
    if (_qWorld) return _qWorld;
    const places = {};
    for (const kind of Q_PLACE_KEYS) {
        const set = qDataGet(kind);
        if (set) places[kind] = set;
    }
    const levels = qAdminLevels();
    const levelsKnown =
        Object.keys(adminExplicit).length > 0 || qDataState('adm:overview') === 'ok';
    const admin = {};
    const adminLevels = { 0: 2 };
    const borders = qDataGet('adm:0');
    if (borders) admin[0] = borders;
    for (const n of [1, 2, 3, 4]) {
        // null: the map has no such division; undefined: not known yet
        adminLevels[n] = levels[n] ?? (levelsKnown ? null : undefined);
        const set = levels[n] ? qDataGet('adm:' + levels[n]) : null;
        if (set) admin[n] = set;
    }
    _qWorld = {
        zoneRadius: qZoneRadius(gameSize),
        stations: stationList,
        places,
        admin,
        adminLevels,
        get transit() {
            return busRoutesDrawn().length ? qTransit() : null;
        },
    };
    return _qWorld;
}

// ── Which stations are still possible ─────────────────────────────────────────
// possible / by: one entry per station of stationList (qengine.js)
let qVerdict = { possible: [], by: [], count: 0 };
// Goes up whenever the verdicts were worked out again – what was derived from
// them (the previews of the picker) is then out of date
let qStamp = 0;
const _qVerdictCache = new Map();
let _qRecomputeTimer = null;

// The stations, the map data or the map's settings changed: every question
// has to be worked out again
function qWorldChanged() {
    _qWorld = null;
    _qVerdictCache.clear();
    qpInvalidate();
    qRecomputeSoon();
}

function qLinesChanged() {
    _qTransit = null;
    qWorldChanged();
}

function qRecomputeSoon() {
    _qRecomputeTimer ??= setTimeout(() => {
        _qRecomputeTimer = null;
        qRecompute();
    }, 0);
}

function qRecompute() {
    for (const record of qRecords) {
        if (record.a) qEnsureData(qDef(record.k));
    }
    if (
        !Object.keys(adminExplicit).length &&
        qDataState('adm:overview') === 'none' &&
        qDataArea()
    ) {
        // the divisions of the map are worked out from it
        if (appMode !== 'boot') qDataLoad('adm:overview');
    }

    const byHand = qOutStationIds();
    qVerdict = qeVerdicts(qRecords, qWorld(), {
        ruledOut: (station) => byHand.has(station.id),
        cache: _qVerdictCache,
    });
    stationList.forEach((station, i) => {
        station.out = !qVerdict.possible[i];
        station.by = qVerdict.by[i];
    });
    busRoutesDrawn().forEach(busRouteSortStops);
    qStamp++;

    baseCanvas.redraw();
    topCanvas.redraw();
    qRenderAll();
    stationsRender();
    placesRender();
    divisionsRender();
    roundRender();
}

// The stations that are still possible
const qCandidates = () => stationList.filter((station) => !station.out);

// How many stations a question was the first to rule out
function qRuledOutBy(id) {
    let n = 0;
    for (const by of qVerdict.by) if (by === id) n++;
    return n;
}

// ── Game size (map maker) ─────────────────────────────────────────────────────
function sizeSet(size) {
    if (appMode !== 'maker' || !Q_SIZES[size]) return;
    gameSize = size;
    sizeRender();
    qWorldChanged();
    updatePermalink();
}

function sizeFactsText() {
    const def = Q_SIZES[gameSize];
    return tf(
        'size_facts',
        def.hidingMin,
        fmtMiles(def.zoneMiles),
        qAvailable(gameSize).length,
        def.photoMin,
    );
}

function sizeRender() {
    document.querySelectorAll('#sizePicker button').forEach((b) => {
        b.classList.toggle('active', b.dataset.size === gameSize);
    });
    document.getElementById('sizeFacts').textContent = sizeFactsText();
}
