'use strict';

// ── The questions of the game ─────────────────────────────────────────────────
// Pure data and helpers (no DOM) – also loaded by the Node unit tests.
//
// The seekers have 80 questions in six categories; which of them exist depends
// on the size of the game (small / medium / large). Everything else in the
// tool is built on this list: the picker, what a question costs, how long the
// hider has to answer, and – through `type` – how an answer is worked out and
// drawn (qengine.js).

// ── Game sizes ────────────────────────────────────────────────────────────────
// hidingMin:  length of the hiding period
// zoneMiles:  radius of the hiding zone around the hider's station
// photoMin:   time the hider has to answer a photo question
const Q_SIZES = {
    S: { hidingMin: 30, zoneMiles: 0.25, photoMin: 10 },
    M: { hidingMin: 60, zoneMiles: 0.25, photoMin: 10 },
    L: { hidingMin: 180, zoneMiles: 0.5, photoMin: 20 },
};
const Q_DEFAULT_SIZE = 'M';
const Q_MILE = 1609.344;
// Time the hider has to answer anything but a photo question
const Q_ANSWER_MIN = 5;

const qSizeOf = (size) => (Object.hasOwn(Q_SIZES, size) ? size : Q_DEFAULT_SIZE);
const qZoneRadius = (size) => Q_SIZES[qSizeOf(size)].zoneMiles * Q_MILE;

// ── Categories ────────────────────────────────────────────────────────────────
// draw / keep: the cards the hider gets for an answer ("draw 3, keep 1")
// answers:     what the hider can say; null = it depends on the question
const Q_CATEGORIES = {
    matching: { icon: '⚖️', draw: 3, keep: 1, sizes: 'SML', answers: ['yes', 'no'] },
    measuring: { icon: '📏', draw: 3, keep: 1, sizes: 'SML', answers: ['closer', 'further'] },
    thermometer: { icon: '🌡️', draw: 2, keep: 1, sizes: 'SML', answers: ['hotter', 'colder'] },
    radar: { icon: '📡', draw: 2, keep: 1, sizes: 'SML', answers: ['yes', 'no'] },
    tentacles: { icon: '🐙', draw: 4, keep: 2, sizes: 'ML', answers: null },
    photos: { icon: '📷', draw: 1, keep: 1, sizes: 'SML', answers: ['sent', 'cannot'] },
};
const Q_CATEGORY_KEYS = Object.keys(Q_CATEGORIES);

// Answers that say nothing about where the hider is:
//   sent    a photo arrived (what it shows is for the seekers to read)
//   cannot  "I cannot answer the question" / nothing to compare (null answer)
//   veto    the hider played a Veto card
//   rand    the hider played Randomize: another question was asked instead
const Q_SILENT_ANSWERS = new Set(['sent', 'cannot', 'veto', 'rand']);

// ── Kinds of places ───────────────────────────────────────────────────────────
// What the questions compare distances to, as it is looked up in
// OpenStreetMap (qdata.js). `filters` select points (a place counts where its
// icon is); `lines` kinds are measured to the nearest point of their lines.
const Q_PLACES = {
    airport: { icon: '✈️', filters: ['["aeroway"="aerodrome"]["iata"]'] },
    rail: { icon: '🚉', filters: ['["railway"~"^(station|halt)$"]'] },
    mountain: { icon: '⛰️', filters: ['["natural"="peak"]["name"]'] },
    park: { icon: '🌳', filters: ['["leisure"="park"]["name"]'] },
    amusement: { icon: '🎢', filters: ['["tourism"="theme_park"]'] },
    zoo: { icon: '🦁', filters: ['["tourism"="zoo"]'] },
    aquarium: { icon: '🐠', filters: ['["tourism"="aquarium"]'] },
    golf: { icon: '⛳', filters: ['["leisure"="golf_course"]'] },
    museum: { icon: '🏛️', filters: ['["tourism"="museum"]'] },
    cinema: { icon: '🎬', filters: ['["amenity"="cinema"]'] },
    hospital: { icon: '🏥', filters: ['["amenity"="hospital"]'] },
    library: { icon: '📚', filters: ['["amenity"="library"]'] },
    consulate: {
        icon: '🏳️',
        filters: ['["diplomatic"="consulate"]["consulate"!="honorary_consul"]'],
    },
    hsr: { icon: '🚄', lines: ['way{bb}["railway"="rail"]["highspeed"="yes"];'] },
    coast: { icon: '🏖️', lines: ['way{bb}["natural"="coastline"];'] },
    water: {
        icon: '💧',
        lines: [
            'way{bb}["natural"="water"]["name"];',
            'relation{bb}["natural"="water"]["name"];',
            'way{bb}["waterway"~"^(river|canal)$"]["name"];',
        ],
        areas: true,
    },
};
const Q_PLACE_KEYS = Object.keys(Q_PLACES);

// ── The 80 questions ──────────────────────────────────────────────────────────
// key:   'category:name' – what a question is called in the saved game
// type:  how it is answered
//   near      same nearest place of a kind?            (place)
//   line      does my train stop at your station?
//   namelen   same length of the station's name?
//   admin     same administrative division?            (level 1–4)
//   dist      closer to / further from a kind of place (place)
//   border    closer to / further from a border        (level 0 = international)
//   thermo    hotter or colder after travelling        (miles)
//   radar     within a distance?                       (miles, null = any)
//   tent      nearest place of a kind within reach     (place, miles)
//   tentline  nearest transit line within reach        (miles)
//   photo     a photo
//   manual    answered by people alone – the tool cannot work it out
const Q_LIST = [];
const _q = (cat, name, type, sizes, extra = {}) =>
    Q_LIST.push({ key: `${cat}:${name}`, cat, name, type, sizes, ...extra });

// Matching – "Is your nearest ___ the same as my nearest ___?"
_q('matching', 'airport', 'near', 'SML', { place: 'airport' });
_q('matching', 'line', 'line', 'SML');
_q('matching', 'namelen', 'namelen', 'SML');
_q('matching', 'street', 'manual', 'SML');
for (const level of [1, 2, 3, 4]) _q('matching', `adm${level}`, 'admin', 'SML', { level });
_q('matching', 'mountain', 'near', 'SML', { place: 'mountain' });
_q('matching', 'landmass', 'manual', 'SML');
for (const place of [
    'park',
    'amusement',
    'zoo',
    'aquarium',
    'golf',
    'museum',
    'cinema',
    'hospital',
    'library',
    'consulate',
]) {
    _q('matching', place, 'near', 'SML', { place });
}

// Measuring – "Compared to me, are you closer to or further from ___?"
_q('measuring', 'airport', 'dist', 'SML', { place: 'airport' });
_q('measuring', 'hsr', 'dist', 'SML', { place: 'hsr' });
_q('measuring', 'rail', 'dist', 'SML', { place: 'rail' });
for (const level of [0, 1, 2]) _q('measuring', `border${level}`, 'border', 'SML', { level });
_q('measuring', 'sealevel', 'manual', 'SML');
_q('measuring', 'water', 'dist', 'SML', { place: 'water' });
_q('measuring', 'coast', 'dist', 'SML', { place: 'coast' });
for (const place of [
    'mountain',
    'park',
    'amusement',
    'zoo',
    'aquarium',
    'golf',
    'museum',
    'cinema',
    'hospital',
    'library',
    'consulate',
]) {
    _q('measuring', place, 'dist', 'SML', { place });
}

// Thermometer – "I've just travelled (at least) ___. Am I hotter or colder?"
_q('thermometer', '0.5', 'thermo', 'SML', { miles: 0.5 });
_q('thermometer', '3', 'thermo', 'SML', { miles: 3 });
_q('thermometer', '10', 'thermo', 'ML', { miles: 10 });
_q('thermometer', '50', 'thermo', 'L', { miles: 50 });

// Radar – "Are you within ___ of me?"
for (const miles of [0.25, 0.5, 1, 3, 5, 10, 25, 50, 100]) {
    _q('radar', String(miles), 'radar', 'SML', { miles });
}
_q('radar', 'choose', 'radar', 'SML', { miles: null });

// Tentacles – "Of all the ___ within ___ of me, which are you closest to?"
for (const place of ['museum', 'library', 'cinema', 'hospital']) {
    _q('tentacles', place, 'tent', 'ML', { place, miles: 1 });
}
_q('tentacles', 'metro', 'tentline', 'L', { miles: 15 });
for (const place of ['zoo', 'aquarium', 'amusement']) {
    _q('tentacles', place, 'tent', 'L', { place, miles: 15 });
}

// Photos – "Send a photo of ___."
for (const name of ['tree', 'sky', 'you', 'widest_street', 'tallest_structure', 'any_building']) {
    _q('photos', name, 'photo', 'SML');
}
for (const name of [
    'tallest_building',
    'trace_street',
    'two_buildings',
    'restaurant',
    'platform',
    'park',
    'grocery',
    'worship',
]) {
    _q('photos', name, 'photo', 'ML');
}
for (const name of ['half_mile_streets', 'tallest_mountain', 'biggest_water', 'five_buildings']) {
    _q('photos', name, 'photo', 'L');
}

const Q_BY_KEY = new Map(Q_LIST.map((def) => [def.key, def]));
const qDef = (key) => Q_BY_KEY.get(key) ?? null;

// The questions of a game of this size, optionally of one category
function qAvailable(size, cat = null) {
    const s = qSizeOf(size);
    return Q_LIST.filter((def) => def.sizes.includes(s) && (!cat || def.cat === cat));
}

// Minutes the hider has to answer
function qAnswerMinutes(def, size) {
    return def.cat === 'photos' ? Q_SIZES[qSizeOf(size)].photoMin : Q_ANSWER_MIN;
}

// ── The saved form of a question ──────────────────────────────────────────────
// One asked question is a small record in the game state (statemerge.js):
//   id    random, stays the same when the record is edited
//   u     when it was last changed (ms) – the newer record wins a merge
//   k     the question's key ('radar:3')
//   at    [lat, lng] of the seekers when they asked (thermometer: where they
//         ended up)
//   from  [lat, lng] thermometer: where they started
//   m     metres, for the radar of any distance
//   line  matching transit line: the line the seekers are on
//   len   matching name length: characters of the seekers' station name
//   st    … and the name of that station
//   t0    when it was asked (ms); null while a thermometer is still travelling
//   t1    when it was answered (ms)
//   a     the answer; null while waiting. 'yes' | 'no' | 'closer' | 'further' |
//         'hotter' | 'colder' | 'sent' | 'cannot' | 'veto' | 'rand' | 'none' (tentacles:
//         not within reach) | 'p:<id>' (tentacles: that place) |
//         'l:<ref>' (tentacles: that line)
//   an    tentacles: the name of the place that was answered
//   off   1: not drawn on the map
//   rnd   1: the hider played Randomize – it does not count as asked
//   note  free text
const Q_RECORD_FIELDS = {
    id: 'string',
    u: 'number',
    k: 'string',
    at: 'point',
    from: 'point',
    m: 'number',
    line: 'string',
    len: 'number',
    st: 'string',
    t0: 'number',
    t1: 'number',
    a: 'string',
    an: 'string',
    off: 'number',
    rnd: 'number',
    note: 'string',
};

function qCleanPoint(value) {
    if (!Array.isArray(value) || value.length !== 2) return null;
    const lat = Number(value[0]);
    const lng = Number(value[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    return [+lat.toFixed(6), +lng.toFixed(6)];
}

// A record as it is stored: known fields only, in a fixed order. Null when it
// is not a question.
function qCleanRecord(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const record = {};
    for (const [field, type] of Object.entries(Q_RECORD_FIELDS)) {
        const value = raw[field];
        if (value === undefined || value === null) continue;
        if (type === 'point') {
            const point = qCleanPoint(value);
            if (point) record[field] = point;
        } else if (type === 'number') {
            if (typeof value === 'number' && Number.isFinite(value)) record[field] = value;
        } else if (typeof value === 'string' && value !== '') {
            record[field] = value.slice(0, 300);
        }
    }
    if (!record.id || !qDef(record.k)) return null;
    record.u ??= 0;
    return record;
}

// Where a question stands:
//   travel    a thermometer that has started; the seekers are on their way
//   asked     waiting for the hider's answer
//   answered
function qStatus(record) {
    if (record.a) return 'answered';
    return record.t0 ? 'asked' : 'travel';
}

// The metres a question is about (radar, thermometer, tentacles), or null
function qMetres(record) {
    const def = qDef(record.k);
    if (!def) return null;
    if (def.type === 'radar' && def.miles === null) return record.m > 0 ? record.m : null;
    return def.miles ? def.miles * Q_MILE : null;
}

// How often a question has been asked so far – asking it again costs the
// hider's draw that many more times. A randomised question does not count;
// one that was vetoed does.
function qTimesAsked(records, key) {
    return records.filter((r) => r.k === key && r.t0 && !r.rnd).length;
}

// ── The area the map data is fetched for ──────────────────────────────────────
// Places outside the play area do not exist for the game, so one data set per
// kind of place, covering the play area, answers every question of a game.
// They are fetched when the map is saved (prefetch.js) and cached by the
// server. Only up to this size, though – a region, not a country: beyond it
// the data is fetched when a question first needs it, which can take a while.
const Q_DATA_MAX_KM2 = 25000;

// bounds: [south, west, north, east] → the same, rounded outwards to 0.01°,
// so that the query text (the server's cache key) is short and stable
function qDataBbox(bounds) {
    const down = (v) => Math.floor(v * 100 + 1e-9) / 100;
    const up = (v) => Math.ceil(v * 100 - 1e-9) / 100;
    return [
        Math.max(-90, down(bounds[0])),
        Math.max(-180, down(bounds[1])),
        Math.min(90, up(bounds[2])),
        Math.min(180, up(bounds[3])),
    ];
}

function qBboxAreaKm2(bbox) {
    const [south, west, north, east] = bbox;
    const kmPerDeg = 111.195;
    const midLat = ((south + north) / 2) * (Math.PI / 180);
    return (
        Math.max(0, north - south) *
        kmPerDeg *
        Math.max(0, east - west) *
        kmPerDeg *
        Math.cos(midLat)
    );
}

const qDataFits = (bbox) => qBboxAreaKm2(bbox) <= Q_DATA_MAX_KM2;

// ── Overpass queries (their text is the server's cache key) ───────────────────
// bbox: [south, west, north, east], as qDataBbox() rounds it
const qBboxText = (bbox) => `(${bbox[0]},${bbox[1]},${bbox[2]},${bbox[3]})`;

function qPlaceQuery(kind, bbox) {
    const def = Q_PLACES[kind];
    const bb = qBboxText(bbox);
    if (def.lines) {
        return `[out:json][timeout:120];
(
  ${def.lines.map((line) => line.replace('{bb}', bb)).join('\n  ')}
);
out geom;`;
    }
    return `[out:json][timeout:120];
(
  ${def.filters.map((filter) => `nwr${bb}${filter};`).join('\n  ')}
);
out center tags;`;
}

// Every administrative area that touches the box, without its outline:
// which levels there are, and what their areas are called
function qAdminOverviewQuery(bbox) {
    return `[out:json][timeout:120];
relation${qBboxText(bbox)}["boundary"="administrative"]["admin_level"]["name"];
out tags bb;`;
}

// The areas of one OSM admin_level, with their outlines
function qAdminLevelQuery(level, bbox) {
    return `[out:json][timeout:180];
relation${qBboxText(bbox)}["boundary"="administrative"]["admin_level"="${level}"];
out geom;`;
}

// The national borders inside the box, as lines
function qCountryBorderQuery(bbox) {
    const bb = qBboxText(bbox);
    return `[out:json][timeout:120];
relation${bb}["boundary"="administrative"]["admin_level"="2"];
way(r)${bb};
out geom;`;
}

// ── Which OSM admin_level stands for the game's "1st … 4th division" ──────────
// Saved with the map as ['1=4', '2=6', …] (statemerge.js). OSM's numbers mean
// different things from country to country, so the map maker shows what each
// level is called on this map and lets the players choose.
const Q_ADMIN_LEVELS = [3, 4, 5, 6, 7, 8, 9, 10, 11];

function qParseAdminSpec(specs) {
    const levels = {};
    for (const spec of specs ?? []) {
        const m = /^([1-4])=(\d{1,2})$/.exec(spec);
        if (m && Q_ADMIN_LEVELS.includes(Number(m[2]))) levels[m[1]] = Number(m[2]);
    }
    return levels;
}

function qAdminSpec(levels) {
    return [1, 2, 3, 4].filter((n) => levels[n]).map((n) => `${n}=${levels[n]}`);
}

// A first guess from the levels that exist on a map (present: admin_levels
// with at least one area): states are 4 nearly everywhere, counties 6,
// municipalities 8, and the parts of a city 9 or 10. A level that is missing
// is filled from the next finer one, so that a city-state like Berlin
// (4, then 9 and 10) still gets divisions worth asking about.
// counts: { level: number of areas on the map }. A level with fewer areas
// than the coarser one before it does not divide the map – it is a handful of
// named corners (Berlin has six such areas at level 11, next to 97
// neighbourhoods at level 10) – and is left out.
function qGuessAdminLevels(present, counts = null) {
    let have = [...new Set(present)]
        .filter((n) => Q_ADMIN_LEVELS.includes(n))
        .sort((a, b) => a - b);
    if (counts) {
        let coarser = 0;
        have = have.filter((level) => {
            const n = counts[level] ?? 0;
            if (n < coarser) return false;
            coarser = n;
            return true;
        });
    }
    const levels = {};
    let used = 0;
    [4, 6, 8, 9].forEach((ideal, i) => {
        const pick = have.find((n) => n > used && n >= ideal) ?? have.find((n) => n > used);
        if (pick === undefined) return;
        levels[i + 1] = pick;
        used = pick;
    });
    return levels;
}

if (typeof module !== 'undefined') {
    module.exports = {
        Q_SIZES,
        Q_DEFAULT_SIZE,
        Q_MILE,
        Q_ANSWER_MIN,
        Q_CATEGORIES,
        Q_CATEGORY_KEYS,
        Q_SILENT_ANSWERS,
        Q_PLACES,
        Q_PLACE_KEYS,
        Q_LIST,
        Q_ADMIN_LEVELS,
        qSizeOf,
        qZoneRadius,
        qDef,
        qAvailable,
        qAnswerMinutes,
        qCleanPoint,
        qCleanRecord,
        qStatus,
        qMetres,
        qTimesAsked,
        Q_DATA_MAX_KM2,
        qDataBbox,
        qBboxAreaKm2,
        qDataFits,
        qPlaceQuery,
        qAdminOverviewQuery,
        qAdminLevelQuery,
        qCountryBorderQuery,
        qParseAdminSpec,
        qAdminSpec,
        qGuessAdminLevels,
    };
}
