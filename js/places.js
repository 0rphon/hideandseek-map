'use strict';

// ── The places of the map ─────────────────────────────────────────────────────
// Half the questions compare distances to places: the nearest museum, park,
// hospital … What counts as one comes from OpenStreetMap, which will not
// always agree with the maps app the players use. So the places can be looked
// at – per kind, as symbols on the map and as a list – and corrected for the
// game: a place can be struck off ("does not count") and a missing one added.
// The corrections are part of the saved game and apply to every question.

// The kinds shown on the map – a choice of this device
const PLACES_KEY = 'hs.places';
let placesShown = new Set();
try {
    const stored = JSON.parse(localStorage.getItem(PLACES_KEY)) ?? [];
    placesShown = new Set(stored.filter((kind) => Q_PLACES[kind]));
} catch (_) {
    /* nothing remembered */
}
let placesOpen = null; // the kind whose list is open
let _placeAdd = null; // { kind, name } – waiting for a tap on the map

// ── The players' corrections (qdata.js asks for them) ─────────────────────────
function placesOffIds(kind) {
    const prefix = kind + ':';
    const ids = new Set();
    for (const entry of qPlaceOff) {
        if (entry.startsWith(prefix)) ids.add(entry.slice(prefix.length));
    }
    return ids;
}

const placesAdded = (kind) => qPlaceAdded.filter((record) => record.kind === kind);
const placeAdding = () => _placeAdd !== null;
const placeKindName = (kind) => t('qn_' + kind);

function placesSetShown(kind, on) {
    if (on) placesShown.add(kind);
    else placesShown.delete(kind);
    localStorage.setItem(PLACES_KEY, JSON.stringify([...placesShown]));
    if (on) qDataLoad(kind);
    baseCanvas.redraw();
    topCanvas.redraw();
    placesRender();
}

// ── The list on the "More" page ───────────────────────────────────────────────
const PLACES_LIST_MAX = 150;

function placeKindHtml(kind) {
    const def = Q_PLACES[kind];
    const state = qDataState(kind);
    const set = qDataGet(kind);
    const open = placesOpen === kind;
    let sub = '';
    if (state === 'loading') sub = t('route_loading');
    else if (state === 'failed') sub = t('route_failed');
    else if (set?.all) {
        const off = set.all.length - set.sites.length;
        sub = String(set.sites.length) + (off ? ` · ${tf('places_off_n', off)}` : '');
    } else if (set) sub = set.lines.length ? t('places_lines') : t('places_none');

    let list = '';
    if (open && set?.all) {
        const shown = set.all.slice(0, PLACES_LIST_MAX);
        list = `
            <div class="place-list">
                ${shown
                    .map(
                        (site) => `
                    <button type="button" class="item place-row${site.off ? ' off' : ''}" data-act="pl-go" data-kind="${kind}" data-id="${esc(site.id)}">
                        <span class="item-text">${esc(site.name)}${site.added ? ` <span class="muted">${esc(t('places_added'))}</span>` : ''}</span>
                        <span class="chev">›</span>
                    </button>`,
                    )
                    .join('')}
                ${set.all.length > shown.length ? `<p class="hint">${esc(tf('st_more', set.all.length - shown.length))}</p>` : ''}
                ${set.all.length ? '' : `<p class="hint">${esc(t('places_none'))}</p>`}
            </div>`;
    } else if (open && state === 'failed') {
        list = `<div class="place-list"><p class="hint">${esc(qDataError(kind) ?? '')}</p></div>`;
    }
    return `
        <div class="place-kind${open ? ' open' : ''}">
            <div class="item">
                <button type="button" class="item-main" data-act="pl-open" data-kind="${kind}">
                    <span class="place-icon">${def.icon}</span>
                    <span class="item-text">
                        <span>${esc(placeKindName(kind))}</span>
                        <span class="item-sub">${esc(sub)}</span>
                    </span>
                </button>
                <label class="switch" title="${esc(t('places_show'))}">
                    <input type="checkbox" data-kind="${kind}"${placesShown.has(kind) ? ' checked' : ''} />
                    <span></span>
                </label>
            </div>
            ${list}
        </div>`;
}

function placesRender() {
    placePopupRefresh();
    if (sheetTab !== 'more') return;
    const box = document.getElementById('placeList');
    if (!qDataArea()) {
        domPatch(box, `<p class="hint">${esc(t('places_no_map'))}</p>`);
        return;
    }
    domPatch(box, Q_PLACE_KEYS.map(placeKindHtml).join(''));
    // a switch shows what is stored, whatever was tapped while it loaded
    box.querySelectorAll('input[data-kind]').forEach((input) => {
        input.checked = placesShown.has(input.dataset.kind);
    });
}

// ── A place's popup ───────────────────────────────────────────────────────────
const placePopup = L.popup({ offset: [0, -4], maxWidth: 300, autoPanPadding: [16, 80] });

function placeFind(kind, id) {
    return qDataGet(kind)?.all?.find((site) => site.id === id) ?? null;
}

function placePopupHtml(kind, site) {
    const pos = qPosition();
    const away = pos
        ? tf('places_away', fmtDist(geoDist(pos.lat, pos.lng, site.lat, site.lng)))
        : '';
    let actions = '';
    if (inGame()) {
        const act = site.added
            ? ['pl-remove', 'btn_place_remove']
            : ['pl-off', site.off ? 'btn_place_on' : 'btn_place_off'];
        actions = `
            <div class="popup-actions">
                <button type="button" class="ghost" data-act="${act[0]}" data-kind="${kind}" data-id="${esc(site.id)}">${esc(t(act[1]))}</button>
            </div>`;
    }
    return `
        <div class="popup-name">${Q_PLACES[kind].icon} ${esc(site.name)}</div>
        <div class="popup-type">${esc(placeKindName(kind))}${away ? ' · ' + esc(away) : ''}</div>
        ${site.off ? `<div class="popup-verdict out">${esc(t('places_off'))}</div>` : ''}
        ${actions}
        ${coordsHtml(site.lat, site.lng)}`;
}

function placeOpenPopup(kind, site) {
    placePopup.setLatLng([site.lat, site.lng]).setContent(placePopupHtml(kind, site)).openOn(map);
    placePopup._hsPlace = { kind, id: site.id };
}

// The open popup shows a place that has just changed (or is gone)
function placePopupRefresh() {
    const shown = placePopup._hsPlace;
    if (!shown || !map.hasLayer(placePopup)) return;
    if (qDataState(shown.kind) === 'loading') return;
    const site = placeFind(shown.kind, shown.id);
    if (site) placePopup.setContent(placePopupHtml(shown.kind, site));
    else map.closePopup(placePopup);
}

map.on('popupclose', (e) => {
    if (e.popup === placePopup) placePopup._hsPlace = null;
});

function placeGo(kind, id) {
    const site = placeFind(kind, id);
    if (!site) return;
    if (!placesShown.has(kind)) placesSetShown(kind, true);
    closeSheetForMap();
    map.setView([site.lat, site.lng], Math.max(map.getZoom(), 15), { animate: false });
    placeOpenPopup(kind, site);
}

// The place under a tap → { kind, site } or null
function placeHit(latlng) {
    const zoom = map.getZoom();
    const reach = (qpPlaceStyle(zoom).radius + 6) * worldPerPixel(zoom);
    const x = worldX(latlng.lng);
    const y = worldY(latlng.lat);
    let best = null;
    let bestD = reach * reach;
    for (const kind of qpPlaceKinds()) {
        for (const site of qDataGet(kind)?.all ?? []) {
            const dx = (site.x ?? worldX(site.lng)) - x;
            const dy = (site.y ?? worldY(site.lat)) - y;
            const d = dx * dx + dy * dy;
            if (d <= bestD) {
                bestD = d;
                best = { kind, site };
            }
        }
    }
    return best;
}

// ── Corrections ───────────────────────────────────────────────────────────────
function placeSetOff(kind, id, off) {
    const entry = `${kind}:${id}`;
    if (off) qPlaceOff.add(entry);
    else qPlaceOff.delete(entry);
    qDataPlacesChanged(kind);
    qChanged();
}

function placeRemoveAdded(kind, id) {
    qPlaceAdded = qPlaceAdded.filter((record) => 'x' + record.id !== id);
    qDataPlacesChanged(kind);
    qChanged();
}

// "Add a missing place": what and what it is called, then a tap on the map
async function placeAddStart() {
    if (!inGame()) return;
    const kinds = Q_PLACE_KEYS.filter((kind) => !Q_PLACES[kind].lines);
    const values = await showDialog({
        title: t('place_add_title'),
        bodyHtml: `<p>${esc(t('place_add_body'))}</p>`,
        fields: [
            {
                id: 'kind',
                type: 'select',
                label: t('place_add_kind'),
                options: kinds.map((kind) => ({ value: kind, label: placeKindName(kind) })),
                value: placesOpen && kinds.includes(placesOpen) ? placesOpen : 'museum',
            },
            { id: 'name', label: t('place_add_name') },
        ],
        okLabel: t('btn_place_add_next'),
        onOk: ({ kind, name }) =>
            name.trim() ? { kind, name: name.trim() } : { error: t('err_name_required') },
    });
    if (!values?.kind || !inGame()) return;
    _placeAdd = { kind: values.kind, name: values.name.slice(0, 80) };
    qDraftCancel();
    closeSheetForMap();
    qRenderAll();
}

function placeAddCancel() {
    if (!_placeAdd) return;
    _placeAdd = null;
    qRenderAll();
}

// Taps on the map: the spot of a new place, or a place that is shown.
// (A tap on a station is the station's.)
addMapClickHook((e) => {
    if (_placeAdd) {
        const { kind, name } = _placeAdd;
        _placeAdd = null;
        // where the finger was – not the station it may have landed on
        const at = e.stop && e.originalEvent ? map.mouseEventToLatLng(e.originalEvent) : e.latlng;
        qPlaceAdded.push({
            id: qNewId(),
            u: Date.now(),
            kind,
            name,
            at: [+at.lat.toFixed(6), +at.lng.toFixed(6)],
        });
        placesShown.add(kind);
        localStorage.setItem(PLACES_KEY, JSON.stringify([...placesShown]));
        if (qDataState(kind) === 'none') qDataLoad(kind);
        else qDataPlacesChanged(kind);
        qChanged();
        setStatus(tf('status_place_added', name), 'ok');
        return true;
    }
    if (e.stop) return false;
    const hit = placeHit(e.latlng);
    if (!hit) return false;
    placeOpenPopup(hit.kind, hit.site);
    return true;
});

document.addEventListener('click', (e) => {
    const button = e.target.closest?.('[data-act^="pl-"]');
    if (!button) return;
    const { act, kind, id } = button.dataset;
    if (act === 'pl-open') {
        placesOpen = placesOpen === kind ? null : kind;
        if (placesOpen) qDataLoad(kind);
        placesRender();
    } else if (act === 'pl-go') {
        placeGo(kind, id);
    } else if (act === 'pl-off' && inGame()) {
        placeSetOff(kind, id, !placeFind(kind, id)?.off);
    } else if (act === 'pl-remove' && inGame()) {
        placeRemoveAdded(kind, id);
    }
});

document.getElementById('placeList').addEventListener('change', (e) => {
    const kind = e.target.dataset?.kind;
    if (kind) placesSetShown(kind, e.target.checked);
});
