'use strict';

// ── The stations of the map ───────────────────────────────────────────────────
// Every hiding zone is centred on a station. The stations of the game are the
// stations of the lines on the map that lie inside the play area – one entry
// where several lines meet (routestops.js). During a game each of them is
// either still possible or ruled out, by a question (qgame.js) or by hand.

// [{ id, name, lat, lng, x, y, lines, spread, stops, out, by }]
//   out: ruled out;  by: id of the question that did it, or 'manual'
let stationList = [];
let stationIndex = geoPointIndex([]);
// The station that is being looked at – its hiding zone is drawn (qpaint.js).
// A tap on a station picks it and opens its popup. The popup covers a good
// part of the zone on a phone, so putting the popup away leaves the zone on
// the map; the next tap beside it puts that away as well.
let stationSelected = null;

// The lines or the play area changed. Several changes usually arrive in one
// go (a saved map with forty lines), hence the timer.
let _stationsTimer = null;
function stationsChanged() {
    clearTimeout(_stationsTimer);
    _stationsTimer = setTimeout(stationsRebuild, 30);
}

function stationsRebuild() {
    const drawn = busRoutesDrawn();
    for (const item of drawn) {
        for (const stop of item.stops) stop.station = null;
    }
    stationList = mergeLineStations(
        drawn.map((item) => ({ ref: item.ref, stops: item.stopsInside })),
    );
    for (const station of stationList) {
        station.x = worldX(station.lng);
        station.y = worldY(station.lat);
        station.out = false;
        station.by = null;
        for (const stop of station.stops) stop.station = station;
    }
    stationIndex = geoPointIndex(stationList);
    if (stationSelected && !stationList.includes(stationSelected)) stationSelect(null);
    qLinesChanged();
}

const stationName = (station) => station.name || t('route_stop_unnamed');

// The station nearest to a point → { station, d } or null
function stationNearest(lat, lng) {
    const hit = stationIndex.nearest(lat, lng);
    return hit ? { station: hit.point, d: hit.d } : null;
}

// ── A station's popup ─────────────────────────────────────────────────────────
function stationSelect(station) {
    if (stationSelected === station) return;
    stationSelected = station;
    topCanvas.redraw();
}

function stationLineChips(station) {
    return busRoutesDrawn()
        .filter((item) => station.lines.includes(item.ref))
        .map(
            (line) =>
                `<span class="popup-line"><i style="background:${line.color}"></i>${esc(line.ref)}</span>`,
        )
        .join('');
}

// Why a station is out, in a few words
function stationVerdictText(station) {
    if (!station.out) return t('st_possible');
    if (station.by === 'manual') return t('st_out_manual');
    const record = qRecord(station.by);
    return record ? tf('st_out_by', qNumber(record), qTitle(record)) : t('st_out');
}

function stationPopupHtml(stop, item) {
    const station = stop.station;
    const name = esc(stop.name || t('route_stop_unnamed'));
    if (!station) {
        // a stop outside the play area: not a station of the game
        return `
            <div class="popup-name">${item.icon} ${name}</div>
            <div class="popup-lines">${busRouteLinesAt(stop)
                .map(
                    (line) =>
                        `<span class="popup-line"><i style="background:${line.color}"></i>${esc(line.ref)}</span>`,
                )
                .join('')}</div>
            ${gameZoneActive() ? `<div class="popup-zone out">${esc(t('popup_out_zone'))}</div>` : ''}
            ${coordsHtml(stop.lat, stop.lng)}`;
    }

    const zone = gameZoneActive()
        ? `<div class="popup-zone in">${esc(t('popup_in_zone'))}</div>`
        : '';
    let game = '';
    if (inGame()) {
        const byHand = station.by === 'manual';
        game = `
            <div class="popup-verdict ${station.out ? 'out' : 'in'}">${esc(stationVerdictText(station))}</div>
            <div class="popup-actions">
                ${
                    !station.out || byHand
                        ? `<button type="button" class="ghost" data-act="st-out" data-id="${esc(station.id)}">${esc(
                              t(byHand ? 'btn_st_back' : 'btn_st_out'),
                          )}</button>`
                        : ''
                }
                <button type="button" class="ghost" data-act="st-here" data-id="${esc(station.id)}">${esc(t('btn_st_here'))}</button>
            </div>`;
    }
    return `
        <div class="popup-name">${item.icon} ${esc(stationName(station))}</div>
        <div class="popup-lines">${stationLineChips(station)}</div>
        ${zone}
        ${game}
        <div class="popup-note">${esc(tf('popup_hiding_zone', fmtDist(qZoneRadius(gameSize))))}</div>
        ${coordsHtml(station.lat, station.lng)}`;
}

// Opened by a click on a station dot (busroutes.js) or from the list
function stationOpenPopup(stop, item) {
    const station = stop.station;
    const at = station ? [station.lat, station.lng] : [stop.lat, stop.lng];
    stationSelect(station);
    routePopup.setLatLng(at).setContent(stationPopupHtml(stop, item)).openOn(map);
    routePopup._hsStop = { stop, item };
}

// The open popup shows something that has just changed
function stationPopupRefresh() {
    if (!map.hasLayer(routePopup) || !routePopup._hsStop) return;
    const { stop, item } = routePopup._hsStop;
    if (busRouteItems[item.id] !== item) return map.closePopup(routePopup);
    routePopup.setContent(stationPopupHtml(stop, item));
}

map.on('popupclose', (e) => {
    if (e.popup === routePopup) routePopup._hsStop = null; // the zone stays
});

// A tap on the map. With the station's popup open it only closes the popup
// (Leaflet does that, after this); without, the station is let go of.
map.on('preclick', () => {
    if (!routePopup._hsStop || !map.hasLayer(routePopup)) stationSelect(null);
});

function stationShow(station) {
    const stop = station.stops[0];
    const item = busRoutesDrawn().find((line) => line.stops.includes(stop));
    if (!item) return;
    closeSheetForMap();
    map.setView([station.lat, station.lng], Math.max(map.getZoom(), 15), { animate: false });
    stationOpenPopup(stop, item);
}

// Buttons in the popup
document.addEventListener('click', (e) => {
    const button = e.target.closest?.('[data-act^="st-"]');
    if (!button) return;
    const station = stationList.find((s) => s.id === button.dataset.id);
    if (!station) return;
    if (button.dataset.act === 'st-out') {
        qSetOut(station, station.by !== 'manual');
    } else if (button.dataset.act === 'st-here') {
        map.closePopup();
        stationSelect(null);
        qSetPin(station.lat, station.lng, stationName(station));
    } else if (button.dataset.act === 'st-show') {
        stationShow(station);
    }
});

// ── The "Stations" page ───────────────────────────────────────────────────────
let stationFilter = 'in'; // 'in' | 'out' | 'all' – only during a game
// More rows than this are not listed at once (a bus network has thousands)
const STATIONS_LIST_MAX = 300;

function stationsRender() {
    // On the map itself: how many are left
    const chip = document.getElementById('chipStations');
    chip.textContent = `🚉 ${qVerdict.count} / ${stationList.length}`;
    chip.title = tf('st_summary_game', qVerdict.count, stationList.length);
    // Nothing fits all the answers: one of them is wrong
    const noneLeft = inGame() && stationList.length > 0 && qVerdict.count === 0;
    chip.classList.toggle('alarm', noneLeft);
    stationPopupRefresh();
    if (sheetTab !== 'stations') return;

    const game = inGame();
    const summary = document.getElementById('stSummary');
    if (!stationList.length) {
        summary.innerHTML = `<p class="hint">${esc(t('st_none'))}</p>`;
    } else if (game) {
        summary.innerHTML = `<div class="big-number"><b>${qVerdict.count}</b> ${esc(
            tf('st_summary_of', stationList.length),
        )}</div>${noneLeft ? `<p class="hud-note failed">${esc(t('st_none_left'))} ${esc(t('st_none_left_hint'))}</p>` : ''}`;
    } else {
        summary.innerHTML = `<div class="big-number"><b>${stationList.length}</b> ${esc(t('st_summary_map'))}</div>`;
    }

    document.querySelectorAll('#stFilter button').forEach((b) => {
        b.classList.toggle('active', b.dataset.filter === stationFilter);
    });
    const needle = document.getElementById('stSearch').value.trim().toLowerCase();
    const filter = game ? stationFilter : 'all';
    const rows = stationList.filter(
        (s) =>
            (filter === 'all' || (filter === 'out') === s.out) &&
            (!needle ||
                stationName(s).toLowerCase().includes(needle) ||
                s.lines.some((ref) => ref.toLowerCase() === needle)),
    );
    const shown = rows.slice(0, STATIONS_LIST_MAX);
    const list = document.getElementById('stList');
    list.innerHTML =
        shown
            .map(
                (s) => `
            <button type="button" class="item st-row${game && s.out ? ' out' : ''}" data-act="st-show" data-id="${esc(s.id)}">
                <div class="item-text">
                    <div>${esc(stationName(s))}</div>
                    <div class="item-sub">${
                        game && s.out ? esc(stationVerdictText(s)) : s.lines.map(esc).join(' · ')
                    }</div>
                </div>
                <span class="chev">›</span>
            </button>`,
            )
            .join('') +
        (rows.length > shown.length
            ? `<p class="hint">${esc(tf('st_more', rows.length - shown.length))}</p>`
            : '') +
        (stationList.length && !rows.length && !(noneLeft && filter === 'in' && !needle)
            ? `<p class="hint">${esc(t('st_no_match'))}</p>`
            : '');
}

document.getElementById('stSearch').addEventListener('input', stationsRender);
document.getElementById('stFilter').addEventListener('click', (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    stationFilter = button.dataset.filter;
    stationsRender();
});
