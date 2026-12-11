'use strict';

// ── Working out questions ─────────────────────────────────────────────────────
// Pure logic (no DOM, no network) – also loaded by the Node unit tests.
//
// Everything rests on one idea: for a question the seekers ask from a known
// spot, the tool can tell what a truthful hider standing at any given point
// would answer (qeAnswerAt). From that follow
//   – which stations can still be the hider's, given the answers so far: the
//     hider is somewhere in the hiding zone around their station, so a station
//     stays possible when the answer could have been given from somewhere in
//     its zone (qeStationCan, qeVerdicts) – judged for every question on its
//     own, because the hider may walk about the zone between questions,
//   – what a question would tell before it is asked: how many of the possible
//     stations remain for each answer (qeSplit),
//   – the part of the map an answer rules out, for drawing (qeRegion).
//
// The data a question needs is handed in as `world`:
//   zoneRadius   radius of a hiding zone, metres
//   stations     [{ id, name, lat, lng, lines: [ref, …], spread }]
//   places       { museum: set, … } – only the kinds that are loaded.
//                Points:  { sites: [{ id, name, lat, lng }], index }
//                Lines:   { lines: [[[lat, lng], …], …], index, areas }
//                (index: geoPointIndex / geoLineIndex, areas: geoAreaIndex or null)
//   admin        { 1: set, …, 4: set, 0: set } by the game's division number
//                (0: national borders):
//                { divisions: [{ id, name, rings, index, border }], lines, index }
//                (rings: outlines for drawing; index: geoAreaIndex; border:
//                geoLineIndex of the outline; lines / index: all borders of
//                the level that lie on the map)
//   transit      { refs: [ref, …], lines: [[…], …], owner: [refIndex, …], index }
//                the lines on the map, for the "nearest line" tentacle

/* global geoDist, geoBisectorDist, geoDest, geoBearing, geoCircle, geoCell, geoCellInCircle */
/* global qDef, qMetres, Q_CATEGORIES, Q_SILENT_ANSWERS */
if (typeof module !== 'undefined') {
    Object.assign(globalThis, require('./geo.js'), require('./questions.js'));
}

// A station's map icon is not exactly where OpenStreetMap has its platforms,
// and a phone's position is a few metres off: hiding zones are taken this
// much bigger, so that a station is never ruled out by a hair.
const QE_ZONE_SLACK_M = 30;

function qeZoneRadius(world, station) {
    return world.zoneRadius + (station.spread ?? 0) + QE_ZONE_SLACK_M;
}

// Points spread over a hiding zone: the centre and three rings (43 in all).
// On the outer ring they are about 60 m apart for a quarter-mile zone.
function qeSamples(station, radius) {
    if (station._samples?.radius === radius) return station._samples.points;
    const points = [[station.lat, station.lng]];
    for (const [share, count] of [
        [1 / 3, 6],
        [2 / 3, 12],
        [1, 24],
    ]) {
        for (let i = 0; i < count; i++) {
            points.push(geoDest(station.lat, station.lng, (i * 360) / count, radius * share));
        }
    }
    station._samples = { radius, points };
    return points;
}

// The zone's point nearest to a place – the best chance of having that place
// as the nearest one
function qeTowards(station, radius, lat, lng) {
    const d = geoDist(station.lat, station.lng, lat, lng);
    if (d <= radius) return [lat, lng];
    return geoDest(
        station.lat,
        station.lng,
        geoBearing(station.lat, station.lng, lat, lng),
        radius,
    );
}

// Characters of a station name – spaces and hyphens count
const qeNameLength = (name) => [...String(name ?? '').trim()].length;

// Distance to the nearest place / line of a set (0 inside one of its areas)
function qeSetDist(set, lat, lng) {
    if (set.sites) return set.index.nearest(lat, lng)?.d ?? Infinity;
    if (set.areas?.contains(lat, lng)) return 0;
    return set.index.nearest(lat, lng)?.d ?? Infinity;
}

// The lines of the map within reach of a point → [index into transit.refs, …]
function qeLinesInReach(transit, lat, lng, reach) {
    const found = [];
    transit.refs.forEach((_, i) => {
        if (transit.index.nearest(lat, lng, reach, (owner) => transit.owner[owner] === i)) {
            found.push(i);
        }
    });
    return found;
}

// ── What the question means for the seekers' own spot ─────────────────────────
// → { ok: true, … } with what the answer is compared against:
//     near      site (their nearest place), d
//     dist      d (their distance to the nearest place / line), site
//     border    d
//     admin     area (the division they are in)
//     tent      sites (the places within reach)
//     tentline  lines (indexes into world.transit.refs)
//   { ok: false, why } when the tool cannot work the question out:
//     'manual'   it is a question for people (photos, streets, …)
//     'input'    something is still missing (position, line, distance)
//     'nodata'   the map data for it is not loaded
//     'nothing'  there is nothing of the kind on the map – a null question
function qeSeekerRef(record, world) {
    const def = qDef(record.k);
    if (!def) return { ok: false, why: 'manual' };
    const at = record.at;
    const no = (why) => ({ ok: false, why });

    switch (def.type) {
        case 'photo':
        case 'manual':
            return no('manual');
        case 'line':
            return record.line ? { ok: true } : no('input');
        case 'namelen':
            return record.len > 0 ? { ok: true } : no('input');
        case 'radar':
            return at && qMetres(record) ? { ok: true } : no('input');
        case 'thermo':
            if (!at || !record.from) return no('input');
            return geoDist(...at, ...record.from) > 1 ? { ok: true } : no('input');
        case 'near':
        case 'dist': {
            const set = world.places?.[def.place];
            if (!set) return no('nodata');
            if (!set.index.size) return no('nothing');
            if (!at) return no('input');
            if (set.sites) {
                const hit = set.index.nearest(at[0], at[1]);
                return { ok: true, site: hit.point, d: hit.d, set };
            }
            if (def.type === 'near') return no('manual');
            return { ok: true, d: qeSetDist(set, at[0], at[1]), set };
        }
        case 'border': {
            const set = world.admin?.[def.level];
            if (!set) return no(world.adminLevels?.[def.level] === null ? 'nothing' : 'nodata');
            if (!set.index.size) return no('nothing');
            if (!at) return no('input');
            return { ok: true, d: qeSetDist(set, at[0], at[1]), set };
        }
        case 'admin': {
            const set = world.admin?.[def.level];
            if (!set) return no(world.adminLevels?.[def.level] === null ? 'nothing' : 'nodata');
            if (!at) return no('input');
            const area = set.divisions.find((a) => a.index.contains(at[0], at[1]));
            return area ? { ok: true, area, set } : no('nothing');
        }
        case 'tent': {
            const set = world.places?.[def.place];
            if (!set) return no('nodata');
            if (!at) return no('input');
            const sites = set.index.within(at[0], at[1], qMetres(record)).map((hit) => hit.point);
            return sites.length ? { ok: true, sites, set } : no('nothing');
        }
        case 'tentline': {
            const transit = world.transit;
            if (!transit) return no('nodata');
            if (!at) return no('input');
            const lines = qeLinesInReach(transit, at[0], at[1], qMetres(record));
            return lines.length ? { ok: true, lines, transit } : no('nothing');
        }
        default:
            return no('manual');
    }
}

// Nearest of the places within reach (tentacles) → site
function qeNearestOf(sites, lat, lng) {
    let best = null;
    let bestD = Infinity;
    for (const site of sites) {
        const d = geoDist(lat, lng, site.lat, site.lng);
        if (d < bestD) {
            bestD = d;
            best = site;
        }
    }
    return best;
}

// Nearest of the lines within reach → index into transit.refs
function qeNearestLine(ref, lat, lng) {
    const { transit, lines } = ref;
    const hit = transit.index.nearest(lat, lng, Infinity, (owner) =>
        lines.includes(transit.owner[owner]),
    );
    return hit ? transit.owner[hit.line] : -1;
}

// ── The answer a truthful hider gives at a point ──────────────────────────────
// station: the hider's station, for the two questions that are about it.
// Null when the tool cannot tell.
function qeAnswerAt(record, world, lat, lng, station = null, ref = qeSeekerRef(record, world)) {
    if (!ref.ok) return null;
    const def = qDef(record.k);
    const at = record.at;
    switch (def.type) {
        case 'radar':
            return geoDist(lat, lng, at[0], at[1]) <= qMetres(record) ? 'yes' : 'no';
        case 'thermo': {
            const now = geoDist(lat, lng, at[0], at[1]);
            const before = geoDist(lat, lng, record.from[0], record.from[1]);
            return now < before ? 'hotter' : 'colder';
        }
        case 'line':
            if (!station) return null;
            return station.lines.includes(record.line) ? 'yes' : 'no';
        case 'namelen':
            if (!station) return null;
            return qeNameLength(station.name) === record.len ? 'yes' : 'no';
        case 'near':
            return ref.set.index.nearest(lat, lng).point === ref.site ? 'yes' : 'no';
        case 'dist':
        case 'border':
            return qeSetDist(ref.set, lat, lng) < ref.d ? 'closer' : 'further';
        case 'admin':
            return ref.area.index.contains(lat, lng) ? 'yes' : 'no';
        case 'tent':
            if (geoDist(lat, lng, at[0], at[1]) > qMetres(record)) return 'none';
            return 'p:' + qeNearestOf(ref.sites, lat, lng).id;
        case 'tentline': {
            if (geoDist(lat, lng, at[0], at[1]) > qMetres(record)) return 'none';
            const line = qeNearestLine(ref, lat, lng);
            return line < 0 ? 'none' : 'l:' + ref.transit.refs[line];
        }
        default:
            return null;
    }
}

// ── The answers a question can get ────────────────────────────────────────────
// → [{ a, name }] – name only where the answer is a place or a line
function qeAnswers(record, world, ref = qeSeekerRef(record, world)) {
    const def = qDef(record.k);
    if (!def) return [];
    const fixed = Q_CATEGORIES[def.cat].answers;
    if (fixed) return fixed.map((a) => ({ a }));
    if (!ref.ok) return [{ a: 'none' }];
    if (def.type === 'tent') {
        return [
            ...ref.sites.map((site) => ({ a: 'p:' + site.id, name: site.name })),
            { a: 'none' },
        ];
    }
    return [
        ...ref.lines.map((i) => ({ a: 'l:' + ref.transit.refs[i], name: ref.transit.refs[i] })),
        { a: 'none' },
    ];
}

// ── Could a hider at this station have given this answer? ─────────────────────
// True whenever the tool cannot tell: nothing is ruled out on a guess.
function qeStationCan(record, world, station, answer, ref = qeSeekerRef(record, world)) {
    if (!answer || Q_SILENT_ANSWERS.has(answer) || !ref.ok) return true;
    const def = qDef(record.k);
    const r = qeZoneRadius(world, station);
    const { lat, lng } = station;
    const at = record.at;

    switch (def.type) {
        case 'radar': {
            const d = geoDist(lat, lng, at[0], at[1]);
            return answer === 'yes' ? d <= qMetres(record) + r : d + r > qMetres(record);
        }
        case 'thermo': {
            // metres on the "hotter" side of the line of equal distance
            const s = geoBisectorDist(lat, lng, record.from, at);
            return answer === 'hotter' ? s > -r : s < r;
        }
        case 'line':
            return station.lines.includes(record.line) === (answer === 'yes');
        case 'namelen':
            return (qeNameLength(station.name) === record.len) === (answer === 'yes');
        case 'near': {
            const index = ref.set.index;
            const site = ref.site;
            const want = answer === 'yes';
            // Quick ways out, which settle most stations: a point of the zone
            // is at most r nearer to, or further from, anything than its
            // centre is.
            const here = index.nearest(lat, lng);
            if (want) {
                if (here.point === site) return true;
                // the place nearest to the centre beats `site` everywhere
                if (geoDist(lat, lng, site.lat, site.lng) - r > here.d + r) return false;
            } else {
                if (here.point !== site) return true;
                const next = index.nearest(lat, lng, (p) => p === site);
                // `site` beats the next place everywhere
                if (!next || next.d - r > here.d + r) return false;
            }
            const same = (p) => (index.nearest(p[0], p[1]).point === site) === want;
            if (want && same(qeTowards(station, r, site.lat, site.lng))) return true;
            return qeSamples(station, r).some(same);
        }
        case 'dist':
        case 'border': {
            const fromCentre = qeSetDist(ref.set, lat, lng);
            // the zone's nearest point to the set is r closer than its centre
            if (answer === 'closer') return fromCentre < ref.d + r;
            if (fromCentre >= ref.d) return true;
            if (fromCentre + r < ref.d) return false; // … and its farthest r further
            return qeSamples(station, r).some((p) => qeSetDist(ref.set, p[0], p[1]) >= ref.d);
        }
        case 'admin': {
            const inside = ref.area.index.contains(lat, lng);
            const onBorder = ref.area.border.nearest(lat, lng, r) !== null;
            return answer === 'yes' ? inside || onBorder : !inside || onBorder;
        }
        case 'tent': {
            const reach = qMetres(record);
            const d = geoDist(lat, lng, at[0], at[1]);
            if (answer === 'none') return d + r > reach;
            if (d - r > reach) return false;
            const site = ref.sites.find((s) => 'p:' + s.id === answer);
            if (!site) return true; // answered with a place the tool does not know
            const fits = (p) =>
                geoDist(p[0], p[1], at[0], at[1]) <= reach &&
                qeNearestOf(ref.sites, p[0], p[1]) === site;
            return (
                fits(qeTowards(station, r, site.lat, site.lng)) || qeSamples(station, r).some(fits)
            );
        }
        case 'tentline': {
            const reach = qMetres(record);
            const d = geoDist(lat, lng, at[0], at[1]);
            if (answer === 'none') return d + r > reach;
            if (d - r > reach) return false;
            const want = ref.transit.refs.indexOf(answer.slice(2));
            if (!ref.lines.includes(want)) return true;
            return qeSamples(station, r).some(
                (p) =>
                    geoDist(p[0], p[1], at[0], at[1]) <= reach &&
                    qeNearestLine(ref, p[0], p[1]) === want,
            );
        }
        default:
            return true;
    }
}

// ── Which stations are still possible ─────────────────────────────────────────
// records: the questions of the game. ruledOut(station): taken off the list by
// hand. → { possible: [bool per station], by: [id of the question (or 'manual')
// that ruled the station out, null], count }
// cache: a Map the caller keeps between calls (record → verdict per station);
// it must be dropped when the stations or the map data change.
function qeVerdicts(records, world, { ruledOut = null, cache = null } = {}) {
    const stations = world.stations;
    const possible = stations.map(() => true);
    const by = stations.map(() => null);

    if (ruledOut) {
        stations.forEach((station, i) => {
            if (ruledOut(station)) {
                possible[i] = false;
                by[i] = 'manual';
            }
        });
    }
    for (const record of records) {
        if (!record.a || Q_SILENT_ANSWERS.has(record.a)) continue;
        const key = JSON.stringify(record, ['k', 'at', 'from', 'm', 'line', 'len', 'a']);
        let verdict = cache?.get(record.id);
        if (verdict?.key !== key) {
            const ref = qeSeekerRef(record, world);
            verdict = {
                key,
                // without the data the question says nothing (yet) – not kept
                final: ref.ok || ref.why !== 'nodata',
                can: stations.map((station) => qeStationCan(record, world, station, record.a, ref)),
            };
            if (verdict.final) cache?.set(record.id, verdict);
        }
        verdict.can.forEach((can, i) => {
            if (!can && possible[i]) {
                possible[i] = false;
                by[i] = record.id;
            }
        });
    }
    return { possible, by, count: possible.filter(Boolean).length };
}

// ── What would this question tell? ────────────────────────────────────────────
// candidates: the stations that are still possible. → null when the tool
// cannot work the question out, else
//   { total, answers: [{ a, name, n }] } – n: how many candidates remain if
//   that is the answer. A station near a border counts for both sides.
function qeSplit(record, world, candidates) {
    const ref = qeSeekerRef(record, world);
    if (!ref.ok) return null;
    const answers = qeAnswers(record, world, ref).map((answer) => ({
        ...answer,
        n: candidates.filter((station) => qeStationCan(record, world, station, answer.a, ref))
            .length,
    }));
    return { total: candidates.length, answers };
}

// How much a split is worth: the number of candidates the seekers can expect
// to be left with (each answer weighted by how likely it is, taking every
// candidate as equally likely). Lower is better; `total` means "tells nothing".
function qeExpectedLeft(split) {
    const sum = split.answers.reduce((s, answer) => s + answer.n, 0);
    if (!sum) return split.total;
    return split.answers.reduce((s, answer) => s + (answer.n * answer.n) / sum, 0);
}

// ── Where an answer puts the hider, for drawing ───────────────────────────────
// → null when there is nothing to draw, else
//   { allowed: 'in' | 'out', … } – the hider is inside / outside of a shape:
//     rings:  [[[lat, lng], …], …]  filled outlines (even-odd: holes are holes)
//     discs:  { sites: [{ lat, lng }, …], r }  circles of r metres
//     buffer: { lines: [[[lat, lng], …], …], r, fill: rings }  everything
//             within r metres of the lines, and the areas themselves
function qeRegion(record, world, answer, ref = qeSeekerRef(record, world)) {
    if (!ref.ok || !answer || Q_SILENT_ANSWERS.has(answer)) return null;
    const def = qDef(record.k);
    const at = record.at;
    const side = (inside) => (inside ? 'in' : 'out');

    switch (def.type) {
        case 'radar':
            return { allowed: side(answer === 'yes'), rings: [geoCircle(...at, qMetres(record))] };
        case 'thermo':
            return { allowed: side(answer === 'hotter'), rings: [geoCell(at, [record.from])] };
        case 'near': {
            const others = ref.set.sites
                .filter((site) => site !== ref.site)
                .map((site) => [site.lat, site.lng]);
            return {
                allowed: side(answer === 'yes'),
                rings: [geoCell([ref.site.lat, ref.site.lng], others)],
            };
        }
        case 'admin':
            return { allowed: side(answer === 'yes'), rings: ref.area.rings };
        case 'dist':
        case 'border':
            if (!(ref.d > 0)) return null;
            if (ref.set.sites) {
                return {
                    allowed: side(answer === 'closer'),
                    discs: { sites: ref.set.sites, r: ref.d },
                };
            }
            return {
                allowed: side(answer === 'closer'),
                buffer: { lines: ref.set.lines, r: ref.d, fill: ref.set.fill ?? [] },
            };
        case 'tent': {
            const reach = qMetres(record);
            if (answer === 'none') return { allowed: 'out', rings: [geoCircle(...at, reach)] };
            const site = ref.sites.find((s) => 'p:' + s.id === answer);
            if (!site) return null;
            const others = ref.sites.filter((s) => s !== site).map((s) => [s.lat, s.lng]);
            const ring = geoCellInCircle([site.lat, site.lng], others, at, reach);
            return ring.length ? { allowed: 'in', rings: [ring] } : null;
        }
        case 'tentline':
            // "nearest to line X" has no simple outline; only the reach is drawn
            return { allowed: side(answer !== 'none'), rings: [geoCircle(...at, qMetres(record))] };
        default:
            return null;
    }
}

if (typeof module !== 'undefined') {
    module.exports = {
        QE_ZONE_SLACK_M,
        qeZoneRadius,
        qeSamples,
        qeNameLength,
        qeSetDist,
        qeSeekerRef,
        qeAnswerAt,
        qeAnswers,
        qeStationCan,
        qeVerdicts,
        qeSplit,
        qeExpectedLeft,
        qeRegion,
    };
}
