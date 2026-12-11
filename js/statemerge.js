'use strict';

// ── Map state: shape, comparison and merging ──────────────────────────────────
// Pure helpers (no DOM) – also loaded by the Node unit tests.
//
// What is saved of a map and of a game is one small JSON object:
//   { v: 1, city: 'Berlin', size: 'M',
//     ── the map: what the map maker saves and what the hiders may see ──
//     gz:    ['o:R62422', …]        play area entries              (gamezone.js)
//     route: ['U2', 'M10', …]       transit line refs              (busroutes.js)
//     adm:   ['1=4', '4=9']         OSM admin_level of the game's
//                                   1st … 4th division             (questions.js)
//     ── the game: what the seekers found out ──
//     q:     [record, …]            the questions of this round    (questions.js)
//     out:   ['52.50000,13.40000']  stations ruled out by hand     (stations.js)
//     ban:   ['radar:3', 'cat:photos']  questions and categories a curse blocks
//     rd:    [record]               the clock of this round        (round.js)
//     px:    ['museum:n123', …]     places that do not count       (places.js)
//     pa:    [record, …]            places added by hand           (places.js)
//     res:   [record, …]            finished rounds                (round.js) }
//
// Every list holds strings. A "record" is a JSON object written as a string,
// with an `id` and a time of its last change `u`: lists of strings merge as
// sets (below), and of two versions of a record the newer one is kept.
// The heavy data behind all of it (line geometry, boundaries, places) is
// looked up in OSM again, which is cheap because the server caches it.
const SETUP_LISTS = ['gz', 'route', 'adm'];
// What belongs to one round – a new round starts without it
const ROUND_LISTS = ['q', 'out', 'ban', 'rd'];
// What a game keeps from round to round
const GAME_LISTS = ['px', 'pa', 'res'];
const STATE_LISTS = [...SETUP_LISTS, ...ROUND_LISTS, ...GAME_LISTS];
const RECORD_LISTS = ['q', 'rd', 'pa', 'res'];
const STATE_SIZES = ['S', 'M', 'L'];

/* global qCleanRecord */
if (typeof module !== 'undefined') {
    globalThis.qCleanRecord ??= require('./questions.js').qCleanRecord;
}

// ── Records ───────────────────────────────────────────────────────────────────
// Any record: an id, a change time and plain values (texts, numbers, points).
function cleanRecord(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (typeof raw.id !== 'string' || !raw.id || raw.id.length > 64) return null;
    const record = {};
    for (const key of Object.keys(raw).sort()) {
        const value = raw[key];
        if (key.length > 16) continue;
        if (typeof value === 'string' && value !== '') record[key] = value.slice(0, 300);
        else if (typeof value === 'number' && Number.isFinite(value)) record[key] = value;
        else if (
            Array.isArray(value) &&
            value.length === 2 &&
            value.every((v) => typeof v === 'number' && Number.isFinite(v))
        ) {
            record[key] = [+value[0].toFixed(6), +value[1].toFixed(6)];
        }
    }
    record.u ??= 0;
    return record;
}

function parseRecord(text, key) {
    let raw;
    try {
        raw = JSON.parse(text);
    } catch (_) {
        return null;
    }
    return key === 'q' ? qCleanRecord(raw) : cleanRecord(raw);
}

// Always the same text for the same record: keys in a fixed order
function recordText(record) {
    const sorted = {};
    for (const key of Object.keys(record).sort()) sorted[key] = record[key];
    return JSON.stringify(sorted);
}

// A list of records: broken ones dropped, of several versions of the same
// record the one changed last (a tie goes to the greater text, so that every
// device picks the same)
function cleanRecordList(list, key) {
    const byId = new Map();
    for (const text of list) {
        const record = parseRecord(text, key);
        if (!record) continue;
        const entry = { record, text: recordText(record) };
        const known = byId.get(record.id);
        if (
            !known ||
            record.u > known.record.u ||
            (record.u === known.record.u && entry.text > known.text)
        ) {
            byId.set(record.id, entry);
        }
    }
    return [...byId.values()].map((entry) => entry.text);
}

// The records of a state's list as objects
function stateRecords(state, key) {
    return state[key].map((text) => JSON.parse(text));
}

// ── States ────────────────────────────────────────────────────────────────────
function normaliseState(raw) {
    const state = { v: 1, city: '', size: 'M' };
    if (typeof raw?.city === 'string') state.city = raw.city.trim().slice(0, 200);
    if (STATE_SIZES.includes(raw?.size)) state.size = raw.size;
    for (const key of STATE_LISTS) {
        const list = Array.isArray(raw?.[key]) ? raw[key] : [];
        const texts = [
            ...new Set(list.filter((x) => typeof x === 'string' && x !== '' && x.length <= 20000)),
        ];
        state[key] = RECORD_LISTS.includes(key) ? cleanRecordList(texts, key) : texts;
    }
    return state;
}

// A saved map: the state without anything of a game. What the map maker
// edits and what a game starts from.
function setupOnly(state) {
    const setup = normaliseState(state);
    for (const key of [...ROUND_LISTS, ...GAME_LISTS]) setup[key] = [];
    return setup;
}

// The setup of `map` with everything of the game in `current` – a running
// game switching to another (or a corrected) map keeps its questions.
function withSetupOf(current, map) {
    const state = setupOnly(map);
    for (const key of [...ROUND_LISTS, ...GAME_LISTS]) state[key] = [...current[key]];
    return state;
}

// The same game with a fresh round: nothing asked, nothing ruled out
function withNewRound(state) {
    const next = normaliseState(state);
    for (const key of ROUND_LISTS) next[key] = [];
    return next;
}

function stateIsEmpty(state) {
    return !state.city && STATE_LISTS.every((key) => state[key].length === 0);
}

// Lists are compared as sets: the order of entries never matters, so two
// devices that added the same things in a different order agree.
function statesEqual(a, b) {
    if (a.city !== b.city || a.size !== b.size) return false;
    return STATE_LISTS.every((key) => {
        if (a[key].length !== b[key].length) return false;
        const set = new Set(a[key]);
        return b[key].every((x) => set.has(x));
    });
}

// Entries to remove from / add to `current` to arrive at `target`.
function listDiff(current, target) {
    const cur = new Set(current);
    const tgt = new Set(target);
    return {
        remove: current.filter((x) => !tgt.has(x)),
        add: target.filter((x) => !cur.has(x)),
    };
}

// Three-way merge for two devices editing the same game:
//   base   – the server state this device last saw
//   local  – what this device shows now (base + its own unsaved edits)
//   remote – a newer server state (base + somebody else's edits)
// Start from remote, drop what was removed here, append what was added here.
// An edited entry is a removal plus an addition, so it merges the same way;
// when both devices edited the same record, the later edit stays.
function mergeStates(base, local, remote) {
    const merged = {
        v: 1,
        city: local.city !== base.city ? local.city : remote.city,
        size: local.size !== base.size ? local.size : remote.size,
    };
    for (const key of STATE_LISTS) {
        const inBase = new Set(base[key]);
        const inLocal = new Set(local[key]);
        const inRemote = new Set(remote[key]);
        merged[key] = [
            ...remote[key].filter((x) => !(inBase.has(x) && !inLocal.has(x))),
            ...local[key].filter((x) => !inBase.has(x) && !inRemote.has(x)),
        ];
        if (RECORD_LISTS.includes(key)) merged[key] = cleanRecordList(merged[key], key);
    }
    return merged;
}

if (typeof module !== 'undefined') {
    module.exports = {
        STATE_LISTS,
        SETUP_LISTS,
        ROUND_LISTS,
        GAME_LISTS,
        RECORD_LISTS,
        cleanRecord,
        recordText,
        stateRecords,
        normaliseState,
        setupOnly,
        withSetupOf,
        withNewRound,
        stateIsEmpty,
        statesEqual,
        listDiff,
        mergeStates,
    };
}
