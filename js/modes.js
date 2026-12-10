'use strict';

// ── The two modes of the app ──────────────────────────────────────────────────
//   map maker – build a map (city, play area, transit lines, layers) and save
//               it on the server; saving also fetches everything a game on it
//               may need (prefetch.js)
//   play      – the one game the server holds: started from a saved map,
//               joined with its password, synced between all devices
// Both modes show the same Leaflet map and share its tools; switching mode
// swaps the state on the map (state.js) and which sidebar sections are shown
// (the body classes below, see style.css).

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
    body.toggle('mode-maker', appMode === 'maker');
    body.toggle('mode-play', appMode === 'play');
    body.toggle('in-game', inGame());
    body.toggle('viewing', viewingGameMap());
    for (const mode of ['maker', 'play']) {
        const tab = document.getElementById(mode === 'maker' ? 'modeMaker' : 'modePlay');
        tab.classList.toggle('active', appMode === mode);
        tab.setAttribute('aria-selected', String(appMode === mode));
    }
}

// ── Start-up ──────────────────────────────────────────────────────────────────
async function bootApp() {
    applyI18n();
    initColorMode();
    renderChangelog();
    restorePrefs();
    map.on('moveend', saveView);

    const status = await waitForServer();
    serverGame = status.game ?? null;
    await mapsRefresh();

    // Where this device left off; a first visit lands in the game if there is
    // one (or could be one), and in the map maker if there is nothing yet.
    let mode = localStorage.getItem(MODE_KEY);
    if (mode !== 'maker' && mode !== 'play') {
        mode = serverGame || mapList.length ? 'play' : 'maker';
    }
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

// ── The mode tabs ─────────────────────────────────────────────────────────────
// True while a mode is being entered (also during start-up)
let _modeBusy = true;

async function setMode(mode) {
    if (_modeBusy || mode === appMode) return;
    _modeBusy = true;
    try {
        // Whatever was edited last goes where it belongs first
        await flushState();
        localStorage.setItem(MODE_KEY, mode);
        await (mode === 'maker' ? enterMaker() : enterPlay());
    } finally {
        _modeBusy = false;
    }
}
