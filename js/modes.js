'use strict';

// ── The two modes of the app ──────────────────────────────────────────────────
//   map maker – build a map (city, game size, play area, transit lines) and
//               save it on the server; saving also fetches everything a game
//               on it may need (prefetch.js)
//   play      – the one game the server holds: started from a saved map,
//               joined with its password, synced between all devices
// Both modes show the same map; switching mode swaps the state on it
// (state.js) and what the panel offers (the body classes below, see
// style.css).

let appMode = 'boot'; // 'boot' (starting up) | 'maker' | 'play'

const MODE_KEY = 'hs.mode';

// Playing = in play mode with a joined game (game.js). In play mode without
// one there is the lobby: the map of the running game to look at, and the
// buttons to join, start or reset.
function inGame() {
    return appMode === 'play' && gameInfo !== null;
}

// Looking at the map of the running game from the lobby, without having joined
function viewingGameMap() {
    return appMode === 'play' && gameInfo === null && lobbyMap !== null;
}

// Show what belongs to the current mode. Called on every mode or game change.
function applyModeUi() {
    const body = document.body.classList;
    body.remove('mode-boot');
    body.toggle('mode-maker', appMode === 'maker');
    body.toggle('mode-play', appMode === 'play');
    body.toggle('in-game', inGame());
    body.toggle('viewing', viewingGameMap());
    document.querySelectorAll('.mode-switch [data-mode]').forEach((tab) => {
        const on = tab.dataset.mode === appMode;
        tab.classList.toggle('active', on);
        tab.setAttribute('aria-selected', String(on));
    });

    // The transit lines are the heart of the map maker; in a game they are a
    // folded card on the Game page
    const slot = document.getElementById(appMode === 'maker' ? 'linesSlotMaker' : 'linesSlotGame');
    const card = document.getElementById('linesCard');
    if (card.parentElement !== slot) {
        slot.appendChild(card);
        document.getElementById('linesDetails').open = appMode === 'maker';
    }

    syncTabs();
    qRenderAll();
    stationsRender();
    roundRender();
    divisionsRender();
}

// ── Start-up ──────────────────────────────────────────────────────────────────
async function bootApp() {
    applyI18n();
    initColorMode();
    renderChangelog();
    restorePrefs();
    sizeRender();
    gzUpdateDrawButton();
    qpInstall();
    map.on('moveend', saveView);

    const status = await waitForServer();
    serverGame = status.game ?? null;
    await mapsRefresh();

    // Where this tab is (a reload never changes the mode), else where this
    // device left off; a first visit lands in the game if there is one (or
    // could be one), and in the map maker if there is nothing yet.
    let mode = sessionStorage.getItem(MODE_KEY) ?? localStorage.getItem(MODE_KEY);
    if (mode !== 'maker' && mode !== 'play') {
        mode = serverGame || mapList.length ? 'play' : 'maker';
    }
    sessionStorage.setItem(MODE_KEY, mode);
    await (mode === 'maker' ? enterMaker() : enterPlay());
    _modeBusy = false;
    setInterval(gameWatchStatus, 20000);
}

// Nothing works without the server – keep asking until it answers.
async function waitForServer() {
    for (;;) {
        const status = await apiStatus();
        if (status) return status;
        await showDialog({
            title: t('server_down_title'),
            bodyHtml: `<p>${esc(t('server_down_body'))}</p>`,
            okLabel: t('btn_server_retry'),
            cancelLabel: null,
        });
    }
}

// ── The mode switch ───────────────────────────────────────────────────────────
// True while a mode is being entered (also during start-up)
let _modeBusy = true;

async function setMode(mode) {
    if (_modeBusy || mode === appMode) return;
    _modeBusy = true;
    try {
        // Whatever was edited last goes where it belongs first
        await flushState();
        localStorage.setItem(MODE_KEY, mode);
        sessionStorage.setItem(MODE_KEY, mode);
        await (mode === 'maker' ? enterMaker() : enterPlay());
    } finally {
        _modeBusy = false;
    }
}
