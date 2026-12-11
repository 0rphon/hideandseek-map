'use strict';

// ── General helpers ───────────────────────────────────────────────────────────

// A short message at the top of the map. type: '' | 'ok' | 'loading' | 'error'
// Messages go away by themselves, except while something is loading.
let _statusTimer = null;
function setStatus(msg, type = '') {
    const el = document.getElementById('status');
    clearTimeout(_statusTimer);
    el.textContent = msg ?? '';
    el.className = msg && msg !== t('status_ready') ? `show ${type}` : '';
    if (msg && type !== 'loading') {
        _statusTimer = setTimeout(() => (el.className = ''), type === 'error' ? 7000 : 3500);
    }
}

// Escape HTML special characters
function esc(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// ── Redrawing a piece of the page without disturbing it ───────────────────────
// The cards of a game are drawn again whenever anything changes – a new
// position every second on a moving train. Replacing their HTML wholesale
// would swallow the tap that is just being made and throw away what is being
// typed, so the page is only changed where the new HTML differs.
function domPatch(el, html) {
    if (el._html === html) return;
    el._html = html;
    const next = document.createElement(el.tagName);
    next.innerHTML = html;
    domSync(el, next);
}

function domSync(cur, next) {
    const before = [...cur.childNodes];
    const after = [...next.childNodes];
    for (let i = 0; i < Math.max(before.length, after.length); i++) {
        const a = before[i];
        const b = after[i];
        if (!b) a.remove();
        else if (!a) cur.appendChild(b);
        else if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName) cur.replaceChild(b, a);
        else if (a.nodeType !== Node.ELEMENT_NODE) {
            if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue;
        } else {
            for (const attr of [...a.attributes]) {
                if (!b.hasAttribute(attr.name)) a.removeAttribute(attr.name);
            }
            for (const attr of [...b.attributes]) {
                if (a.getAttribute(attr.name) !== attr.value) a.setAttribute(attr.name, attr.value);
            }
            domSync(a, b);
        }
    }
}

// ── Distances, in the unit this device shows ──────────────────────────────────
let units = localStorage.getItem('hs.units') === 'imperial' ? 'imperial' : 'metric';

const fmtDist = (metres) => geoFormatDist(metres, units === 'imperial');

// A distance of the rulebook: miles as printed, with the other unit beside it
function fmtMiles(miles) {
    const text = miles === 0.25 ? '¼' : miles === 0.5 ? '½' : String(miles);
    return `${text} mi (${geoFormatDist(miles * M_PER_MILE)})`;
}

function setUnits(u) {
    units = u === 'imperial' ? 'imperial' : 'metric';
    localStorage.setItem('hs.units', units);
    document.querySelectorAll('#unitPicker button').forEach((b) => {
        b.classList.toggle('active', b.dataset.unit === units);
    });
    uiRefresh();
}

// Everything that shows distances or counts is drawn again
function uiRefresh() {
    if (typeof qRenderAll === 'function') qRenderAll();
    if (typeof stationsRender === 'function') stationsRender();
    if (typeof sizeRender === 'function') sizeRender();
}

// ── Times ─────────────────────────────────────────────────────────────────────
// 75 → "1:15", 3723 → "1:02:03"
function fmtClock(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const pad = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

const fmtTime = (ms) =>
    new Date(ms).toLocaleTimeString(_activeLang, { hour: '2-digit', minute: '2-digit' });

// ── Coordinates with a button that copies them ────────────────────────────────
function coordsHtml(lat, lng) {
    const text = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    return `<div class="popup-coords">${text}
        <button type="button" class="popup-copy" data-copy="${text}">${esc(t('popup_copy'))}</button></div>`;
}

async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
    } catch (_) {
        // No clipboard access (plain http on the local network, old browser)
        const field = document.createElement('textarea');
        field.value = text;
        field.style.cssText = 'position:fixed;opacity:0';
        document.body.appendChild(field);
        field.select();
        document.execCommand('copy');
        field.remove();
    }
}

// Capture phase: popups keep their clicks to themselves
document.addEventListener(
    'click',
    (e) => {
        const button = e.target.closest?.('[data-copy]');
        if (!button) return;
        e.preventDefault();
        copyText(button.dataset.copy).then(() => setStatus(t('status_copied'), 'ok'));
    },
    true,
);

// ── Print ─────────────────────────────────────────────────────────────────────
function printMap() {
    showTab('map');
    map.invalidateSize();
    setTimeout(() => window.print(), 150);
}

// ── Line colours (default / colour-blind safe) ────────────────────────────────
function setColorMode(mode) {
    colorMode = mode;
    localStorage.setItem('colorMode', mode);
    BUS_ROUTE_COLORS = COLOR_THEMES[mode].busRoute;
    recolorBusRoutes();
    initColorMode();
}

function initColorMode() {
    document.querySelectorAll('.color-mode-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.mode === colorMode);
    });
}

// ── Map style ─────────────────────────────────────────────────────────────────
function selectStyle(key) {
    if (!TILE_LAYERS[key]) return;
    setTileLayer(key);
    document.getElementById('styleSelect').value = key;
    localStorage.setItem('hs.style', key);
}

// ── Things on the map that are not part of the saved state ────────────────────
// A half-drawn play area, a question being put together, an open popup. Put
// away when the mode changes, so nothing of one mode lies around in the other.
function clearScratch() {
    gzCancelDraw();
    if (typeof qDraftCancel === 'function') qDraftCancel();
    if (typeof placeAddCancel === 'function') placeAddCancel();
    map.closePopup();
    if (typeof stationSelect === 'function') stationSelect(null);
}

// ── Deleting asks first ───────────────────────────────────────────────────────
// In a game a removed question is gone for everyone, and a ✕ is quickly hit
// by accident on a phone.
function confirmRemoval(text) {
    return confirmDialog({
        title: t('confirm_del_title'),
        bodyHtml: `<p>${esc(text)}</p><p class="dlg-note">${esc(t('confirm_del_note'))}</p>`,
        okLabel: t('btn_confirm_del'),
        danger: true,
    });
}

function showErrorPopup(msg) {
    return infoDialog(t('err_title'), `<pre class="dlg-pre">${esc(msg)}</pre>`);
}

// ── The panel and its tabs ────────────────────────────────────────────────────
// On a phone the map fills the screen; the panel is a sheet that comes up from
// the bottom when a tab is chosen and goes away with the "Map" tab (or by
// pulling it down). On a wide screen the panel is a column next to the map and
// always there.
const WIDE_SCREEN = window.matchMedia('(min-width: 900px)');
const isWide = () => WIDE_SCREEN.matches;

let sheetTab = 'map';

// Which tabs exist right now (modes.js)
function tabAvailable(name) {
    switch (name) {
        case 'setup':
            return appMode === 'maker';
        case 'game':
            return appMode === 'play';
        case 'questions':
        case 'ask':
            return inGame();
        default:
            return true;
    }
}

// The page to show when nothing else was asked for
function defaultTab() {
    if (appMode === 'maker') return 'setup';
    return inGame() ? 'questions' : 'game';
}

function showTab(name) {
    if (!tabAvailable(name)) name = defaultTab();
    // Next to the map there is always a page
    if (name === 'map' && isWide()) name = sheetTab !== 'map' ? sheetTab : defaultTab();
    sheetTab = name;

    const body = document.body.classList;
    body.toggle('sheet-open', name !== 'map');
    if (name === 'map') body.remove('sheet-full');
    // Choosing a question needs the room
    if (name === 'ask') body.add('sheet-full');

    document.querySelectorAll('#sheetBody .page').forEach((page) => {
        page.classList.toggle('active', page.dataset.page === name);
    });
    const tab = name === 'ask' ? 'questions' : name;
    document.querySelectorAll('#tabbar button').forEach((button) => {
        button.classList.toggle('active', button.dataset.tab === tab);
    });
    document.getElementById('sheetBody').scrollTop = 0;
    // The map is what the sheet leaves of the screen
    map.invalidateSize({ animate: false });

    if (name === 'stations') stationsRender();
    if (name === 'more') placesRender();
    if (name === 'ask') qPickerRender();
    if (name === 'questions') qRenderAll();
}

// After a mode or game change: a tab that is gone gives way to the default
function syncTabs() {
    if (!tabAvailable(sheetTab) || (isWide() && sheetTab === 'map')) showTab(defaultTab());
}

// Where a mode starts: the map maker with its settings, a game on the map
// itself, the lobby with the game panel
function showLanding() {
    showTab(appMode === 'maker' ? 'setup' : inGame() ? 'map' : 'game');
}

// Something on the map has to be tapped: get the sheet out of the way
function closeSheetForMap() {
    if (!isWide()) showTab('map');
}

WIDE_SCREEN.addEventListener('change', () => {
    syncTabs();
    map.invalidateSize();
});
// The map is as big as what the panel leaves of the window
window.addEventListener('resize', () => map.invalidateSize());

// The grip at the top of the sheet: a tap switches between half and full
// height, a pull down closes it, a pull up opens it fully.
(() => {
    const handle = document.getElementById('sheetHandle');
    let startY = null;
    let moved = false;
    handle.addEventListener('pointerdown', (e) => {
        startY = e.clientY;
        moved = false;
        handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener('pointermove', (e) => {
        if (startY !== null && Math.abs(e.clientY - startY) > 12) moved = true;
    });
    handle.addEventListener('pointerup', (e) => {
        if (startY === null) return;
        const dy = e.clientY - startY;
        startY = null;
        const body = document.body.classList;
        if (!moved) body.toggle('sheet-full');
        else if (dy < -40) body.add('sheet-full');
        else if (dy > 40) {
            if (body.contains('sheet-full')) body.remove('sheet-full');
            else showTab('map');
        }
    });
    handle.addEventListener('pointercancel', () => (startY = null));
})();

// Open the folded section an element lives in – used when something in it
// needs attention (e.g. a line that could not be loaded)
function revealSection(el) {
    const details = el?.closest('details');
    if (details) details.open = true;
}

// ── Enter in the search fields ────────────────────────────────────────────────
document.getElementById('cityInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') searchCity();
});
document.getElementById('busRouteInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addBusRoute();
});
