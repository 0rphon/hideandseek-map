'use strict';

// ── General helpers ───────────────────────────────────────────────────────────

// Update the status bar at the bottom of the sidebar.
// The message is mirrored into #statusToast, which is only visible on small
// screens where the sidebar (and its status bar) is hidden behind the drawer.
function setStatus(msg, type = '') {
    const el = document.getElementById('status');
    el.textContent = msg;
    el.className = type;

    const toast = document.getElementById('statusToast');
    toast.textContent = msg;
    toast.className = msg ? `show ${type}` : '';
}

// Escape HTML special characters (for popup content)
function esc(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// ── Coordinates in a popup, with a button that copies them ────────────────────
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
        copyText(button.dataset.copy).then(() =>
            setStatus(tf('status_coords_copied', button.dataset.copy), 'ok'),
        );
    },
    true,
);

// ── Print ─────────────────────────────────────────────────────────────────────
function printMap() {
    closeSidebar();
    map.invalidateSize();
    setTimeout(() => window.print(), 100);
}

// ── Color mode (default / colorblind-safe) ────────────────────────────────────
function setColorMode(mode) {
    colorMode = mode;
    localStorage.setItem('colorMode', mode);
    PLZ_COLORS = COLOR_THEMES[mode].plz;
    INTERVAL_COLORS = COLOR_THEMES[mode].interval;
    BUS_ROUTE_COLORS = COLOR_THEMES[mode].busRoute;
    recolorActiveLayers();
    recolorBusRoutes();
    document.querySelectorAll('.color-mode-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.mode === mode);
    });
}

function initColorMode() {
    const theme = COLOR_THEMES[colorMode];
    Object.entries(theme.layers).forEach(([id, color]) => {
        if (LAYER_DEFS[id]) LAYER_DEFS[id].color = color;
    });
    updateLayerDots();
    document.querySelectorAll('.color-mode-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.mode === colorMode);
    });
}

// ── Resets ────────────────────────────────────────────────────────────────────
// Things on the map that are not part of the saved state: measurements,
// checker results, the marker of the last click. Also used when the mode
// changes, so nothing of one mode is left lying around in the other.
function clearScratch() {
    clearMeasure();
    clearAdminCheck();
    clearNearestChecker();
    clearStationLength();
    clearNearestPOI();
    gzCancelDraw();
    if (clickMarker) {
        map.removeLayer(clickMarker);
        clickMarker = null;
    }
    clickedPoint = null;
    document.getElementById('clickCoords').textContent = t('coord_hint');
}

// Play: remove every question and answer – the map itself stays.
function clearQuestions() {
    clearScratch();
    clearAllTentacles();
    clearAllRadii();
    clearAllRadiusQuestions();
    updatePermalink();
    setStatus(t('status_questions_cleared'), 'ok');
}

// ── Deleting questions asks first ─────────────────────────────────────────────
// In a game a removed question is gone for everyone, and a ✕ is quickly hit
// by accident on a phone. So every button that removes questions asks before
// it does (the ask…() functions here and next to each tool). Removals that
// arrive from another device or with a new map are not asked about.
function confirmRemoval(text) {
    return confirmDialog({
        title: t('confirm_del_title'),
        bodyHtml: `<p>${esc(text)}</p><p class="dlg-note">${esc(t('confirm_del_note'))}</p>`,
        okLabel: t('btn_confirm_del'),
        danger: true,
    });
}

async function askClearQuestions() {
    const count = radiusSerialise().length + rqSerialise().length + tentSerialise().length;
    // Nothing asked yet: only measurements and markers get tidied away
    if (!count || (await confirmRemoval(tf('confirm_del_all', count)))) clearQuestions();
}

// Map maker: empty the map (play area, lines, layers) – the city stays.
function clearMapSetup() {
    clearScratch();
    clearGameZone();
    clearAllBusRoutes();
    clearAllLayers();
    clearAllBoundaryLayers();
    updatePermalink();
    setStatus(t('status_map_cleared'), 'ok');
}

// ── Map menu (lower right) ────────────────────────────────────────────────────
// One button on the map; the map tools (location, layers, zones, style, print)
// unfold above it and fold away again, so the map stays free on a phone.
function setMapMenuOpen(open) {
    document.getElementById('mapMenu').classList.toggle('open', open);
    document.getElementById('mapMenuFab').setAttribute('aria-expanded', String(open));
}

function toggleMapMenu() {
    setMapMenuOpen(!document.getElementById('mapMenu').classList.contains('open'));
}

// A menu entry was chosen: fold the menu away, then do what the entry does
function mapMenuPick(action) {
    setMapMenuOpen(false);
    action();
}

document.addEventListener('click', (e) => {
    if (!document.getElementById('mapMenu').contains(e.target)) setMapMenuOpen(false);
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') setMapMenuOpen(false);
});

// ── Map style popover ─────────────────────────────────────────────────────────
function toggleStylePopover() {
    document.getElementById('stylePopover').classList.toggle('open');
}

function selectStyle(btn, key) {
    setTileLayer(key);
    document.querySelectorAll('.style-opt').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('stylePopover').classList.remove('open');
    localStorage.setItem('hs.style', key);
}

registerPopoverClickOutside('stylePopover', 'styleFab');

// ── Layer panel ───────────────────────────────────────────────────────────────
function toggleLayerPanel() {
    document.getElementById('layerPanel').classList.toggle('open');
}

function updateLayerFabBadge() {
    const count = document.querySelectorAll('[id^="lyr-"]:checked').length;
    const badge = document.getElementById('layerFabBadge');
    const fab = document.getElementById('layerFab');
    if (count > 0) {
        badge.textContent = count;
        badge.style.display = 'flex';
        fab.classList.add('lp-active');
    } else {
        badge.style.display = 'none';
        fab.classList.remove('lp-active');
    }
}

registerPopoverClickOutside('layerPanel', 'layerFab');

// ── Mobile sidebar ────────────────────────────────────────────────────────────
function openSidebar() {
    document.getElementById('sidebar').classList.add('open');
    document.getElementById('sidebarBackdrop').classList.add('open');
    document.getElementById('menuToggle').style.display = 'none';
}

function closeSidebar() {
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('sidebarBackdrop').classList.remove('open');
    document.getElementById('menuToggle').style.display = '';
}

// Close the drawer on small screens so the map is reachable for a pick action.
// No-op on desktop, where the sidebar and map are visible side by side.
function closeSidebarForPick() {
    if (window.matchMedia('(max-width: 700px)').matches) closeSidebar();
}

// Open the collapsible sidebar section an element lives in – used when
// something in it needs attention (e.g. a line that could not be loaded).
function revealSection(el) {
    const details = el?.closest('details');
    if (details) details.open = true;
}

// ── Error popup ───────────────────────────────────────────────────────────────
function showErrorPopup(msg) {
    document.getElementById('errorText').textContent = msg;
    document.getElementById('errorCopyBtn').textContent = t('err_copy');
    document.getElementById('errorOverlay').style.display = 'flex';
}

function closeErrorPopup() {
    document.getElementById('errorOverlay').style.display = 'none';
}

function copyErrorText() {
    const text = document.getElementById('errorText').textContent;
    const btn = document.getElementById('errorCopyBtn');

    const confirm = () => {
        btn.textContent = t('err_copied');
        setTimeout(() => {
            btn.textContent = t('err_copy');
        }, 2000);
    };
    const fail = () => {
        btn.textContent = t('err_copy_fail');
        setTimeout(() => {
            btn.textContent = t('err_copy');
        }, 2000);
    };

    if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(text).then(confirm).catch(fail);
        return;
    }
    // Fallback for older browsers
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        ok ? confirm() : fail();
    } catch (_) {
        fail();
    }
}

// Close error popup when clicking the backdrop
document.getElementById('errorOverlay').addEventListener('click', (e) => {
    if (e.target === document.getElementById('errorOverlay')) closeErrorPopup();
});

// Trigger search on Enter in the city field
document.getElementById('cityInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') searchCity();
});

// Trigger addBusRoute on Enter in the bus route input
document.getElementById('busRouteInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addBusRoute();
});
