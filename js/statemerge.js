'use strict';

// ── Map state: shape, comparison and merging ──────────────────────────────────
// Pure helpers (no DOM) – also loaded by the Node unit tests.
//
// The saved state of a map is a small JSON object:
//   { v: 1, city: 'Berlin',
//     layers: ['stations', …],      POI layer ids
//     bnd:    ['admin2', …],        admin-level overlays
//     gz:     ['o:R62422', …],      game area entries          (gamezone.js)
//     route:  ['U2', 'M10', …],     transit line refs          (busroutes.js)
//     r:      ['lat,lng,km', …],    radii / interval rings     (radius.js)
//     rq:     ['lat,lng,km,y', …],  radius questions           (radiusquestions.js)
//     tent:   ['museum,15,km,…'] }  tentacle questions         (tentacles.js)
// Every list holds compact strings ("specs"); the heavy data behind them
// (route geometry, boundaries, POIs) is re-derived from OSM, which is cheap
// because the server caches those lookups. The same strings are used as URL
// parameters for shareable links.
const STATE_LISTS = ['layers', 'bnd', 'gz', 'route', 'r', 'rq', 'tent'];

function normaliseState(raw) {
    const state = { v: 1, city: '' };
    if (typeof raw?.city === 'string') state.city = raw.city.trim().slice(0, 200);
    for (const key of STATE_LISTS) {
        const list = Array.isArray(raw?.[key]) ? raw[key] : [];
        state[key] = [
            ...new Set(list.filter((x) => typeof x === 'string' && x !== '' && x.length <= 20000)),
        ];
    }
    return state;
}

// Lists are compared as sets: the order of entries never matters, so two
// devices that added the same things in a different order agree.
function statesEqual(a, b) {
    if (a.city !== b.city) return false;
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
// An edited entry is a removal plus an addition, so it merges the same way.
function mergeStates(base, local, remote) {
    const merged = { v: 1, city: local.city !== base.city ? local.city : remote.city };
    for (const key of STATE_LISTS) {
        const inBase = new Set(base[key]);
        const inLocal = new Set(local[key]);
        const inRemote = new Set(remote[key]);
        merged[key] = [
            ...remote[key].filter((x) => !(inBase.has(x) && !inLocal.has(x))),
            ...local[key].filter((x) => !inBase.has(x) && !inRemote.has(x)),
        ];
    }
    return merged;
}

if (typeof module !== 'undefined') {
    module.exports = { STATE_LISTS, normaliseState, statesEqual, listDiff, mergeStates };
}
