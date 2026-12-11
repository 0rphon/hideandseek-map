'use strict';

// ── Administrative divisions ──────────────────────────────────────────────────
// The game asks about the "1st … 4th administrative division" (state, county,
// municipality, borough). OpenStreetMap numbers its levels from 3 to 11, and
// what a number means differs from country to country – Berlin is a state
// (4) with boroughs (9) and neighbourhoods (10) and nothing in between. So
// the map says which level stands for which division: guessed from the levels
// that exist on it, and set by hand in the map maker where the guess is off.

// Is an area of the overview part of this map? Its box is all there is to go
// by: the middle of it lies on the map (in the play area, or in the box of the
// city while there is none), or it covers the whole of it.
function divisionOnMap(area, mapBox) {
    const [south, west, north, east] = area.bbox;
    const lat = (south + north) / 2;
    const lng = (west + east) / 2;
    if (gameZoneActive()) {
        if (gameZoneContains(lat, lng)) return true;
    } else if (!mapBox) return true;
    if (!mapBox) return false;
    if (!gameZoneActive()) {
        if (lat >= mapBox[0] && lat <= mapBox[2] && lng >= mapBox[1] && lng <= mapBox[3]) {
            return true;
        }
    }
    // (a little slack: the box of the map is rounded outwards)
    const slack = 0.02;
    return (
        south <= mapBox[0] + slack &&
        west <= mapBox[1] + slack &&
        north >= mapBox[2] - slack &&
        east >= mapBox[3] - slack
    );
}

// overview: qdOverview() → { level: [names] } for the levels of this map
function divisionsOnMap(overview) {
    const mapBox = qDataArea();
    const levels = {};
    for (const area of overview ?? []) {
        if (!Q_ADMIN_LEVELS.includes(area.level) || !divisionOnMap(area, mapBox)) continue;
        (levels[area.level] ??= []).push(area.name);
    }
    return levels;
}

// → { 1: 4, 2: 9, … } (qgame.js)
function divisionsGuess(overview) {
    const onMap = divisionsOnMap(overview);
    const counts = {};
    for (const [level, names] of Object.entries(onMap)) counts[level] = names.length;
    return qGuessAdminLevels(Object.keys(onMap).map(Number), counts);
}

function divisionNames(names) {
    const shown = names.slice(0, 3).join(', ');
    return names.length > 3 ? `${shown}, … (${names.length})` : shown;
}

// The play area or the city changed (qdata.js)
function divisionsAreaChanged() {
    divisionsRender();
}

// ── Map maker: which level is which division ──────────────────────────────────
function divisionsRender() {
    mapFactsRender();
    if (appMode !== 'maker') return;
    const box = document.getElementById('admBox');
    if (!qDataArea()) {
        domPatch(box, `<p class="hint">${esc(t('adm_no_map'))}</p>`);
        return;
    }
    // the names of the levels are wanted here even when the levels are set
    const state = qDataState('adm:overview');
    if (state === 'none') qDataLoad('adm:overview');
    if (state !== 'ok') {
        const key = state === 'failed' ? 'adm_failed' : 'adm_loading';
        const retry =
            state === 'failed'
                ? ` <button type="button" class="ghost small" data-act="adm-retry">${esc(t('route_retry'))}</button>`
                : '';
        domPatch(box, `<p class="hint">${esc(t(key))}${retry}</p>`);
        return;
    }

    const onMap = divisionsOnMap(qDataGet('adm:overview'));
    const levels = qAdminLevels();
    const explicit = Object.keys(adminExplicit).length > 0;
    const rows = [1, 2, 3, 4].map((n) => {
        const options = [`<option value="">${esc(t('adm_none'))}</option>`];
        for (const level of Q_ADMIN_LEVELS) {
            const names = onMap[level];
            // a level that was set stays in the list even if it is not found
            if (!names && levels[n] !== level) continue;
            options.push(
                `<option value="${level}"${levels[n] === level ? ' selected' : ''}>${esc(
                    tf('adm_level', level, names ? divisionNames(names) : '?'),
                )}</option>`,
            );
        }
        return `
            <label class="field">
                <span>${esc(t('qn_adm' + n))}</span>
                <select data-adm="${n}">${options.join('')}</select>
            </label>`;
    });
    domPatch(
        box,
        rows.join('') +
            (explicit
                ? `<button type="button" class="ghost wide" data-act="adm-auto">${esc(t('btn_adm_auto'))}</button>`
                : `<p class="hint">${esc(t('adm_auto'))}</p>`),
    );
    box.querySelectorAll('select[data-adm]').forEach((select) => {
        select.value = String(levels[select.dataset.adm] ?? '');
    });
}

document.getElementById('admBox').addEventListener('change', (e) => {
    const n = e.target.dataset?.adm;
    if (!n || appMode !== 'maker') return;
    // from now on the map says what is what
    const levels = { ...qAdminLevels() };
    if (e.target.value) levels[n] = Number(e.target.value);
    else delete levels[n];
    adminExplicit = levels;
    qWorldChanged();
    updatePermalink();
});

document.getElementById('admBox').addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'adm-retry') {
        qDataLoad('adm:overview');
        divisionsRender();
    } else if (act === 'adm-auto' && appMode === 'maker') {
        adminExplicit = {};
        qWorldChanged();
        updatePermalink();
    }
});

// ── Play: what kind of map this is ────────────────────────────────────────────
// For everybody, hiders included: the size of the game, the hiding zone, and
// what the divisions are.
function mapFactsRender() {
    if (appMode !== 'play') return;
    const box = document.getElementById('mapFacts');
    const size = Q_SIZES[gameSize];
    const levels = qAdminLevels();
    // what the levels are called here – wanted even when the map sets them
    if (qDataState('adm:overview') === 'none' && qDataArea()) qDataLoad('adm:overview');
    const onMap = divisionsOnMap(qDataGet('adm:overview'));
    const divisions = [1, 2, 3, 4]
        .filter((n) => levels[n])
        .map((n) => {
            const names = onMap[levels[n]];
            return `<li>${esc(t('qn_adm' + n))}: ${esc(names ? divisionNames(names) : tf('adm_level_short', levels[n]))}</li>`;
        });
    domPatch(
        box,
        `<h2>${esc(tf('facts_title', t('size_' + gameSize)))}</h2>
        <ul class="facts">
            <li>${esc(tf('facts_hiding', size.hidingMin))}</li>
            <li>${esc(tf('facts_zone', fmtMiles(size.zoneMiles)))}</li>
            <li>${esc(tf('facts_stations', stationList.length, busRoutesDrawn().length))}</li>
            <li>${esc(tf('facts_questions', qAvailable(gameSize).length, size.photoMin))}</li>
            ${divisions.join('')}
        </ul>`,
    );
}
