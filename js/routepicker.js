'use strict';

// ── Pick list: all rail lines of the current city ─────────────────────────────
// Shown in the "Transit Lines" section. Every line has a checkbox; ticking it
// draws the line exactly as if its number had been typed into the input above
// (busroutes.js), so it is saved and shared like any other line.

// Groups that start folded: seldom part of a game, and long
const PICKER_FOLDED = new Set(['train_long']);

// The list belongs to one city. state: 'idle' | 'loading' | 'ok' | 'failed'
let routeCatalog = { key: null, city: null, state: 'idle', groups: [], error: null };

const routePickerBox = () => document.getElementById('routeCatalog');

// ── Loading ───────────────────────────────────────────────────────────────────
// Called by city.js whenever a city was looked up.
function routeCatalogCityChanged() {
    const city = currentCity;
    const key = city ? `${city.osm_type}/${city.osm_id}/${city.bbox.join(',')}` : null;
    if (key === routeCatalog.key) return;
    routeCatalog = { key, city, state: 'idle', groups: [], error: null };
    routeCatalogRender();
    routeCatalogLoadIfWanted();
}

// With the self-hosted server the list is fetched right away – its cache
// answers at once after the first time. On a static host the query goes to
// the public Overpass servers, so it waits until the section is opened.
function routeCatalogLoadIfWanted() {
    if (!routeCatalog.key || routeCatalog.state !== 'idle') return;
    if (serverAvailable || routePickerBox().closest('details').open) routeCatalogLoad();
}

async function routeCatalogLoad() {
    const catalog = routeCatalog;
    if (!catalog.key || catalog.state === 'loading') return;
    catalog.state = 'loading';
    catalog.error = null;
    routeCatalogRender();
    try {
        const data = await overpassFetch(routeCatalogQuery(catalog.city));
        if (routeCatalog !== catalog) return; // another city was chosen meanwhile
        catalog.groups = parseRouteCatalog(data);
        catalog.state = 'ok';
    } catch (e) {
        if (routeCatalog !== catalog) return;
        catalog.state = 'failed';
        catalog.error = e.message;
    }
    routeCatalogRender();
}

// ── Rendering ─────────────────────────────────────────────────────────────────
function routeCatalogRender() {
    const box = routePickerBox();
    const catalog = routeCatalog;
    if (!catalog.key) {
        box.innerHTML = `<div class="rc-note">${esc(t('rc_no_city'))}</div>`;
        return;
    }

    const cityName = catalog.city.name.split(',')[0];
    let html = `<div class="rc-title">${esc(tf('rc_title', cityName))}</div>`;
    if (catalog.state === 'failed') {
        html += `
            <div class="rc-note rc-error" title="${esc(catalog.error)}">
                ${esc(t('rc_failed'))}
                <button class="ghost" data-act="retry">${esc(t('route_retry'))}</button>
            </div>`;
    } else if (catalog.state !== 'ok') {
        html += `<div class="rc-note">${esc(t('rc_loading'))}</div>`;
    } else if (!catalog.groups.length) {
        html += `<div class="rc-note">${esc(t('rc_empty'))}</div>`;
    } else {
        html += `<div class="rc-note">${esc(t('rc_note'))}</div>`;
        html += catalog.groups.map(routeCatalogGroupHtml).join('');
    }
    box.innerHTML = html;
    routeCatalogSync();
}

function routeCatalogGroupHtml(group) {
    const kind = esc(group.kind);
    // Chips sit in a grid; long line numbers get more than one column
    const width = (ref) => (ref.length > 10 ? ' rc-full' : ref.length > 4 ? ' rc-wide' : '');
    const lines = group.lines
        .map(
            (line) => `
            <label class="rc-line${width(line.ref)}" title="${esc(line.name)}">
                <input type="checkbox" data-ref="${esc(line.ref)}" />
                <span>${esc(line.ref)}</span>
            </label>`,
        )
        .join('');
    return `
        <details class="rc-group" data-kind="${kind}" ${PICKER_FOLDED.has(group.kind) ? '' : 'open'}>
            <summary>
                <span class="rc-kind">${esc(t('rc_kind_' + group.kind))}</span>
                <span class="rc-count"></span>
            </summary>
            <div class="rc-lines">
                <label class="rc-line rc-all">
                    <input type="checkbox" data-all="${kind}" />
                    <span>${esc(t('rc_all'))}</span>
                </label>
                ${lines}
            </div>
        </details>`;
}

// Make the checkboxes show which lines are on the map. busroutes.js calls
// this whenever a line is added, removed or changes its loading state.
function routeCatalogSync() {
    const byRef = new Map(Object.values(busRouteItems).map((item) => [item.ref, item]));
    routePickerBox()
        .querySelectorAll('.rc-group')
        .forEach((group) => {
            let on = 0;
            const inputs = group.querySelectorAll('input[data-ref]');
            inputs.forEach((input) => {
                const item = byRef.get(input.dataset.ref);
                const label = input.parentElement;
                input.checked = !!item;
                label.classList.toggle('rc-on', !!item);
                label.classList.toggle('rc-loading', item?.state === 'loading');
                label.classList.toggle('rc-failed', item?.state === 'failed');
                // The chip of a drawn line carries the line's colour on the map
                label.style.setProperty('--line', item ? item.color : 'transparent');
                if (item) on++;
            });
            const all = group.querySelector('input[data-all]');
            all.checked = on === inputs.length;
            all.indeterminate = on > 0 && on < inputs.length;
            group.querySelector('.rc-count').textContent = on
                ? `${on} / ${inputs.length}`
                : String(inputs.length);
        });
}

// ── Ticking and unticking ─────────────────────────────────────────────────────
// Draw the given lines. A line whose data cannot be fetched stays in the list
// of drawn lines with a retry button – it is known to exist.
async function routeCatalogAdd(refs) {
    const fresh = refs.filter((ref) => !busRouteRefs.has(ref));
    if (!fresh.length) return;

    setStatus(
        fresh.length === 1
            ? tf('status_loading_route', fresh[0])
            : tf('rc_status_loading', fresh.length),
        'loading',
    );
    const jobs = fresh.map((ref) => busRouteAdd(ref, { keepFailed: true }));
    // The lines are part of the map from now on, also while they still load
    updatePermalink();

    const results = await Promise.all(jobs);
    const loaded = results.filter((r) => r === 'ok').length;
    const failed = results.some((r) => r !== 'ok' && r !== 'removed');
    // Failures were already reported line by line (busRouteFetch)
    if (failed || !loaded) return;
    if (fresh.length === 1) {
        const item = Object.values(busRouteItems).find((i) => i.ref === fresh[0]);
        setStatus(tf('status_route_loaded', fresh[0], item?.variants ?? 1), 'ok');
    } else {
        setStatus(tf('rc_status_loaded', loaded), 'ok');
    }
}

function routeCatalogRemove(refs) {
    refs.forEach(busRouteRemoveBySpec);
}

function routeCatalogOnChange(e) {
    const input = e.target;
    if (input.dataset.ref !== undefined) {
        if (input.checked) routeCatalogAdd([input.dataset.ref]);
        else routeCatalogRemove([input.dataset.ref]);
    } else if (input.dataset.all !== undefined) {
        const group = routeCatalog.groups.find((g) => g.kind === input.dataset.all);
        const refs = (group?.lines ?? []).map((line) => line.ref);
        if (input.checked) routeCatalogAdd(refs);
        else routeCatalogRemove(refs);
    }
}

// ── Wiring ────────────────────────────────────────────────────────────────────
routePickerBox().addEventListener('change', routeCatalogOnChange);
routePickerBox().addEventListener('click', (e) => {
    if (e.target.closest('[data-act="retry"]')) routeCatalogLoad();
});
routePickerBox().closest('details').addEventListener('toggle', routeCatalogLoadIfWanted);
routeCatalogRender();
