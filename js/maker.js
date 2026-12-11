'use strict';

// ── Map maker ─────────────────────────────────────────────────────────────────
// A map is a named setup – city, game size, play area, transit lines – stored
// on the server (/api/presets). Games are started
// from saved maps (game.js). The map being worked on is kept as a draft in
// this browser, so nothing is lost before "Save" – or by a reload.

const MAKER_KEY = 'hs.maker';

// The maps on the server: [{ id, name, createdAt, updatedAt }]
let mapList = [];
let mapListKnown = false; // false until the server has answered once

// The map in the editor. A new one has id null; `saved` is the state as it
// is stored on the server (what "unsaved changes" is measured against).
let maker = { id: null, name: '', saved: null };
let _makerSaving = false;

const makerNameInput = () => document.getElementById('mapName');

async function mapsRefresh() {
    try {
        const r = await apiFetch('presets', { timeoutMs: 8000 });
        if (r.ok && Array.isArray(r.data)) {
            mapList = r.data;
            mapListKnown = true;
        }
    } catch (_) {
        /* keep the last known list */
    }
    makerRender();
    return mapList;
}

// ── Enter the map maker ───────────────────────────────────────────────────────
async function enterMaker() {
    await withStateLock(async () => {
        appMode = 'maker';
        gameInfo = null;
        gameBase = null;
        lobbyMap = null;
        clearScratch();

        const draft = makerLoadDraft();
        maker = { id: draft?.id ?? null, name: draft?.name ?? '', saved: draft?.saved ?? null };
        // Deleted on another device in the meantime: it is a new map here
        if (maker.id && mapListKnown && !mapList.some((m) => m.id === maker.id)) {
            maker = { id: null, name: '', saved: null };
        }
        makerNameInput().value = draft?.title ?? '';
        applyModeUi();
        showLanding();
        makerRender();

        const hasView = restoreView();
        await applyStateLocked(draft?.state ?? normaliseState({}), { fit: !hasView });
    });
    makerRender();
    // A saved map without changes: make sure its game data is (still) there
    if (maker.id && !makerDirty()) prefetchStart();
    else prefetchStop();
}

// ── The draft ─────────────────────────────────────────────────────────────────
function makerState() {
    return setupOnly(serialiseState());
}

function makerLoadDraft() {
    try {
        const raw = JSON.parse(localStorage.getItem(MAKER_KEY));
        if (!raw || typeof raw !== 'object') return makerLegacyDraft();
        return {
            id: typeof raw.id === 'string' ? raw.id : null,
            name: typeof raw.name === 'string' ? raw.name : '',
            title: typeof raw.title === 'string' ? raw.title : '',
            saved: raw.saved ? setupOnly(raw.saved) : null,
            state: setupOnly(raw.state),
        };
    } catch (_) {
        return null;
    }
}

// Before there were modes, a map that was not part of a game lived in this
// browser as "the local map". It becomes the first draft, so it is not lost.
function makerLegacyDraft() {
    try {
        const raw = JSON.parse(localStorage.getItem('hs.localState'));
        if (!raw || typeof raw !== 'object') return null;
        const state = setupOnly(raw);
        return stateIsEmpty(state) ? null : { id: null, name: '', title: '', saved: null, state };
    } catch (_) {
        return null;
    }
}

function makerSaveDraft() {
    try {
        localStorage.setItem(
            MAKER_KEY,
            JSON.stringify({
                id: maker.id,
                name: maker.name,
                title: makerNameInput().value,
                saved: maker.saved,
                state: makerState(),
            }),
        );
    } catch (_) {
        /* storage full or disabled – the map still works for this session */
    }
}

// Called by state.js after every change to the map (and from the name field)
function makerStateChanged() {
    if (appMode !== 'maker') return;
    makerSaveDraft();
    makerRender();
}

function makerDirty() {
    const state = makerState();
    const title = makerNameInput().value.trim();
    if (!maker.id) return title !== '' || !stateIsEmpty(state);
    return title !== maker.name || !statesEqual(state, maker.saved);
}

// ── Panel ─────────────────────────────────────────────────────────────────────
function makerRender() {
    const select = document.getElementById('mapSelect');
    const options =
        `<option value="">${esc(t('map_new'))}</option>` +
        mapList.map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('');
    // Left alone while unchanged: the list may be open right now
    if (select.dataset.options !== options) {
        select.innerHTML = options;
        select.dataset.options = options;
    }
    select.value = maker.id ?? '';
    document.getElementById('mapDeleteBtn').disabled = !maker.id;
    document.getElementById('mapSaveBtn').disabled = _makerSaving;

    const status = document.getElementById('mapStatus');
    const dirty = makerDirty();
    let key;
    if (!maker.id) key = dirty ? 'map_status_new' : 'map_status_empty';
    else key = dirty ? 'map_status_dirty' : 'map_status_saved';
    status.textContent = t(key);
    status.className = 'map-status' + (dirty ? ' dirty' : maker.id ? ' saved' : '');
}

// ── Choose another map (or a new one) from the list ───────────────────────────
async function makerPick(id) {
    const select = document.getElementById('mapSelect');
    if (id === (maker.id ?? '')) return;

    if (makerDirty()) {
        const discard = await confirmDialog({
            title: t('map_discard_title'),
            bodyHtml: `<p>${esc(t('map_discard_body'))}</p>`,
            okLabel: t('btn_map_discard'),
            danger: true,
        });
        if (!discard) {
            select.value = maker.id ?? '';
            return;
        }
    }
    if (!id) return makerOpen(null);

    let r;
    try {
        r = await apiFetch(`presets/${id}`, { timeoutMs: 20000 });
    } catch (e) {
        setStatus(tf('err_network', e.message), 'error');
        select.value = maker.id ?? '';
        return;
    }
    if (!r.ok) {
        setStatus(r.status === 404 ? t('err_map_gone') : apiErrorText(r), 'error');
        await mapsRefresh();
        return;
    }
    await makerOpen(r.data);
}

// preset: { id, name, state } from the server, or null for a new, empty map
async function makerOpen(preset) {
    prefetchStop();
    maker = preset
        ? { id: preset.id, name: preset.name, saved: setupOnly(preset.state) }
        : { id: null, name: '', saved: null };
    makerNameInput().value = maker.name;
    makerRender();

    if (preset) setStatus(tf('status_loading', preset.name), 'loading');
    await applyState(maker.saved ?? normaliseState({}));
    if (appMode !== 'maker') return;
    if (gameZoneActive()) gzFitZone();
    makerSaveDraft();
    makerRender();

    if (preset) {
        setStatus(tf('status_map_opened', preset.name), 'ok');
        prefetchStart();
    } else {
        setStatus(t('status_ready'), '');
    }
}

// ── Save ──────────────────────────────────────────────────────────────────────
async function makerSave() {
    if (_makerSaving || appMode !== 'maker') return;
    const name = makerNameInput().value.trim();
    if (!name) {
        setStatus(t('err_map_name_required'), 'error');
        makerNameInput().focus();
        return;
    }
    if (!cityQuery) {
        setStatus(t('err_map_city_required'), 'error');
        return;
    }

    _makerSaving = true;
    makerRender();
    try {
        await flushState();
        const state = makerState();
        const saved = await makerStore(name, state);
        if (!saved) return;

        maker = { id: saved.id, name: saved.name, saved: state };
        makerNameInput().value = saved.name;
        makerSaveDraft();
        await mapsRefresh();
        setStatus(tf('status_map_saved', saved.name), 'ok');
    } catch (e) {
        setStatus(tf('err_network', e.message), 'error');
        return;
    } finally {
        _makerSaving = false;
        makerRender();
    }

    // Now fetch everything a game on this map may need. Lines that could not
    // be loaded so far get their retries first – a line that is still broken
    // then is reported there.
    await busRouteAutoRetry();
    if (appMode === 'maker' && !makerDirty()) prefetchStart();
}

// Write the map to the server. Resolves to its { id, name }, or null when
// nothing was saved (the reason is in the status bar).
async function makerStore(name, state) {
    let r = null;
    if (maker.id) {
        r = await apiFetch(`presets/${maker.id}`, { method: 'PUT', body: { state, name } });
        if (r.status === 409) {
            // Renamed to the name of another map
            setStatus(tf('err_map_name_taken', name), 'error');
            return null;
        }
        // Deleted on another device meanwhile → save it as a new map
        if (r.status === 404) r = null;
    }
    if (!r) {
        r = await apiFetch('presets', { method: 'POST', body: { name, state } });
        if (r.status === 409 && r.data?.id) {
            const overwrite = await confirmDialog({
                title: t('map_overwrite_title'),
                bodyHtml: `<p>${tf('map_overwrite_body', `<b>${esc(name)}</b>`)}</p>`,
                okLabel: t('btn_map_overwrite'),
                danger: true,
            });
            if (!overwrite) return null;
            r = await apiFetch(`presets/${r.data.id}`, { method: 'PUT', body: { state } });
        }
    }
    if (!r.ok) {
        setStatus(apiErrorText(r), 'error');
        return null;
    }
    return r.data;
}

// ── Delete ────────────────────────────────────────────────────────────────────
async function makerDelete() {
    if (!maker.id) return;
    const { id, name } = maker;
    const ok = await confirmDialog({
        title: t('map_delete_title'),
        bodyHtml: `<p>${tf('map_delete_body', `<b>${esc(name)}</b>`)}</p>`,
        okLabel: t('btn_map_delete'),
        danger: true,
    });
    if (!ok) return;

    let r;
    try {
        r = await apiFetch(`presets/${id}`, { method: 'DELETE' });
    } catch (e) {
        setStatus(tf('err_network', e.message), 'error');
        return;
    }
    if (!r.ok && r.status !== 404) {
        setStatus(apiErrorText(r), 'error');
        return;
    }
    await mapsRefresh();
    await makerOpen(null);
    setStatus(tf('status_map_deleted', name), 'ok');
}

makerNameInput().addEventListener('input', makerStateChanged);
makerNameInput().addEventListener('keydown', (e) => {
    if (e.key === 'Enter') makerSave();
});
