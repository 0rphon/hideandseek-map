'use strict';

// ── Play: the one game on the server ──────────────────────────────────────────
// The server holds at most ONE game. Whoever starts it picks a saved map
// (maker.js), a name and a password; everyone who enters the password works
// on the same map, which is stored on the server and synced live between
// their devices. Anyone can reset the game without the password by typing its
// name into a confirmation dialog (like deleting a repository on GitHub).
//
// The password is for the seekers. Without it, play mode is the lobby: it
// shows the map the game is played on – play area, lines, stations, but none
// of the questions and answers – so the hiders can check that their station
// lies inside the play area. From there a game is joined, started or reset.

let gameInfo = null; // { id, name } of the game this device has joined
let serverGame = null; // the game running on the server, joined or not
let gameBase = null; // the server state this device last saw …
let gameBaseVersion = 0; // … and its version number
let gameSync = 'ok'; // 'ok' | 'saving' | 'offline'
// The game map on screen in the lobby: { id, version }, null without one
let lobbyMap = null;
let _gateOpen = false;

const LAST_MAP_KEY = 'hs.lastMap';
// The game this device has been asked "seeker or hider?" for. Asked once per
// game – a hider must not get the password dialog on every reload.
const GATE_SEEN_KEY = 'hs.gateSeen';
const gateSeen = (gameId) => localStorage.getItem(GATE_SEEN_KEY) === gameId;
const markGateSeen = (gameId) => localStorage.setItem(GATE_SEEN_KEY, gameId);

// ── Enter play mode ───────────────────────────────────────────────────────────
async function enterPlay() {
    await refreshServerStatus();
    await withStateLock(async () => {
        appMode = 'play';
        gameInfo = null;
        gameBase = null;
        lobbyMap = null;
        clearScratch();
        renderGamePanel();
    });

    // Stored token still valid → straight into the game
    if (serverGame && apiToken() && (await gameEnter())) return;
    await enterLobby();
    if (serverGame && !gateSeen(serverGame.id)) showGameGate();
}

// ── The lobby: the map of the running game, without the game ──────────────────
// Needs no password (GET /api/game/map holds no questions and no answers).
// Without a game there is nothing to show and the map is empty.
async function enterLobby() {
    let shown = null;
    let target = normaliseState({});
    if (serverGame) {
        try {
            const r = await apiFetch('game/map', { timeoutMs: 20000 });
            if (r.status === 200) {
                shown = { id: r.data.id, version: r.data.mapVersion };
                target = setupOnly(r.data.map);
            }
        } catch (_) {
            /* unreachable – gameWatchStatus() tries again */
        }
    }

    await withStateLock(async () => {
        if (appMode !== 'play' || inGame()) return; // joined meanwhile
        lobbyMap = shown;
        renderGamePanel();
        const hasView = restoreView();
        await applyStateLocked(target, { fit: !hasView });
        if (shown && !hasView && gameZoneActive()) gzFitZone();
    });
}

// ── Join the server's game with the stored token ──────────────────────────────
// Resolves false when there is no game or the token is not (or no longer) valid.
async function gameEnter() {
    let r;
    try {
        r = await apiFetch('game/state', { timeoutMs: 20000 });
    } catch (_) {
        return false;
    }
    if (r.status !== 200) {
        if (r.status === 401) apiSetToken(null);
        return false;
    }
    if (appMode !== 'play') return false;

    await withStateLock(async () => {
        gameInfo = { id: r.data.id, name: r.data.name };
        lobbyMap = null;
        serverGame = { ...(serverGame ?? {}), id: r.data.id, name: r.data.name };
        gameBase = normaliseState(r.data.state);
        gameBaseVersion = r.data.version;
        gameSync = 'ok';
        renderGamePanel();

        const hasView = restoreView();
        await applyStateLocked(gameBase, { fit: !hasView });
        if (!hasView && gameZoneActive()) gzFitZone();
    });
    gamePollLoop(gameInfo.id);
    return true;
}

// ── Save local changes to the server ──────────────────────────────────────────
// Runs inside the state lock (see flushState).
async function gamePushLocked() {
    for (let attempt = 0; attempt < 5 && inGame(); attempt++) {
        const local = serialiseState();
        if (statesEqual(local, gameBase)) {
            setGameSync('ok');
            return;
        }
        setGameSync('saving');

        let r;
        try {
            r = await apiFetch('game/state', {
                method: 'PUT',
                body: { baseVersion: gameBaseVersion, state: local },
                timeoutMs: 20000,
                // finish the save even if the page is being closed right now
                keepalive: true,
            });
        } catch (_) {
            r = null;
        }

        if (r?.status === 200) {
            gameBase = local;
            gameBaseVersion = r.data.version;
            setGameSync('ok');
            return;
        }
        if (r?.status === 409 && r.data?.state) {
            // Somebody else saved in the meantime: merge, then save the merge
            await gameReceiveLocked(r.data.state, r.data.version);
            continue;
        }
        if (r?.status === 401 || r?.status === 404) {
            gameLost(r.status === 404 ? 'reset' : 'unauthorized');
            return;
        }
        // Offline or server trouble – the edit stays on the map; try again later
        setGameSync('offline');
        setTimeout(scheduleStateFlush, 5000);
        return;
    }
}

// ── Take over a newer server state ────────────────────────────────────────────
// Runs inside the state lock. Unsaved local edits are merged in, not lost.
async function gameReceiveLocked(remoteRaw, version) {
    if (!inGame() || version <= gameBaseVersion) return;
    const remote = normaliseState(remoteRaw);
    const target = mergeStates(gameBase, serialiseState(), remote);
    gameBase = remote;
    gameBaseVersion = version;
    await applyStateLocked(target);
}

// ── Wait for changes made on other devices (long poll) ────────────────────────
async function gamePollLoop(gameId) {
    const active = () => inGame() && gameInfo.id === gameId;
    while (active()) {
        try {
            const r = await apiFetch(`game/state?since=${gameBaseVersion}&wait=25`, {
                timeoutMs: 40000,
            });
            if (!active()) return;

            if (r.status === 200) {
                if (r.data.id !== gameId) return gameLost('unauthorized');
                await withStateLock(() => gameReceiveLocked(r.data.state, r.data.version));
                if (gameSync === 'offline') setGameSync('ok');
            } else if (r.status === 204) {
                if (gameSync === 'offline') setGameSync('ok');
            } else if (r.status === 404) {
                return gameLost('reset');
            } else if (r.status === 401) {
                return gameLost('unauthorized');
            } else {
                await sleep(5000);
            }
        } catch (_) {
            if (!active()) return;
            setGameSync('offline');
            await sleep(5000);
        }
    }
}

// ── The joined game is gone (reset) or the token no longer fits ───────────────
async function gameLost(kind, { silent = false } = {}) {
    if (!inGame()) return;
    gameInfo = null;
    gameBase = null;
    apiSetToken(null);
    renderGamePanel();
    await refreshServerStatus();
    renderGamePanel();
    await enterLobby();

    if (!silent) {
        await infoDialog(
            t('game_ended_title'),
            esc(t(kind === 'reset' ? 'game_was_reset' : 'game_token_invalid')),
        );
    }
    if (serverGame && appMode === 'play' && !gateSeen(serverGame.id)) showGameGate();
}

// ── Leave the game on this device (the game itself goes on) ───────────────────
async function gameLeave() {
    if (!inGame()) return;
    await flushState();
    if (!inGame()) return;
    markGateSeen(gameInfo.id); // no password dialog right after leaving
    const name = gameInfo.name;
    gameInfo = null;
    gameBase = null;
    apiSetToken(null);
    renderGamePanel();
    await enterLobby();
    setStatus(tf('status_game_left', name), 'ok');
}

// ── Keep the lobby up to date ─────────────────────────────────────────────────
async function refreshServerStatus() {
    const status = await apiStatus();
    // unreachable – keep the last known status
    if (status) serverGame = status.game ?? null;
}

async function gameWatchStatus() {
    if (appMode !== 'play' || inGame()) return;
    const mapsBefore = mapList.length;
    await refreshServerStatus();
    if (!serverGame) await mapsRefresh();
    if (appMode !== 'play' || inGame()) return;

    // A game was started or reset elsewhere, or put on another map
    const shown = lobbyMap ? `${lobbyMap.id}/${lobbyMap.version}` : null;
    const now = serverGame ? `${serverGame.id}/${serverGame.mapVersion}` : null;
    if (shown !== now) await enterLobby();
    else if (mapList.length !== mapsBefore) renderGamePanel();
    if (appMode !== 'play' || inGame()) return;

    // A new game – ask once whether this device is seeking
    if (serverGame && !gateSeen(serverGame.id) && !dialogOpen()) showGameGate();
}

// ── Sidebar panel ─────────────────────────────────────────────────────────────
function renderGamePanel() {
    applyModeUi();
    const el = document.getElementById('gamePanel');

    if (inGame()) {
        el.innerHTML = `
            <div class="game-status">
                <span class="game-dot" id="gameDot"></span>
                <span><b>${esc(gameInfo.name)}</b> · <span id="gameSyncText"></span></span>
            </div>
            <div class="row">
                <button class="ghost" style="flex:1" onclick="gameLeave()">${t('btn_game_leave')}</button>
                <button class="ghost" style="flex:1" onclick="gameChangeMapDialog()">${t('btn_game_change_map')}</button>
            </div>
            <button class="ghost game-danger" style="width:100%" onclick="gameResetDialog()">${t('btn_game_end')}</button>`;
        setGameSync(gameSync);
    } else if (serverGame) {
        el.innerHTML = `
            <div class="game-status">
                <span class="game-dot locked"></span>
                <span>${tf('game_running', `<b>${esc(serverGame.name)}</b>`)}</span>
            </div>
            <div class="game-hint">${t(lobbyMap ? 'game_running_hint' : 'game_map_unavailable')}</div>
            <div class="row">
                <button style="flex:1" onclick="showGameGate()">${t('btn_game_join')}</button>
                <button class="ghost game-danger" style="flex:1" onclick="gameResetDialog()">${t('btn_game_reset')}</button>
            </div>`;
    } else if (mapList.length) {
        el.innerHTML = `
            <div class="game-status">
                <span class="game-dot local"></span>
                <span>${t('game_none')}</span>
            </div>
            <div class="game-hint">${t('game_none_hint')}</div>
            <button style="width:100%" onclick="gameStartDialog()">${t('btn_game_start')}</button>`;
    } else {
        el.innerHTML = `
            <div class="game-status">
                <span class="game-dot local"></span>
                <span>${t('game_none')}</span>
            </div>
            <div class="game-hint">${t('game_no_maps_hint')}</div>
            <button style="width:100%" onclick="setMode('maker')">${t('btn_open_maker')}</button>`;
    }
}

function setGameSync(state) {
    gameSync = state;
    const dot = document.getElementById('gameDot');
    const text = document.getElementById('gameSyncText');
    if (dot) dot.className = 'game-dot ' + state;
    if (text) text.textContent = t('game_sync_' + state);
}

function apiErrorText(r) {
    return r?.data?.message ?? tf('err_generic', r?.status ?? '?');
}

// Options for a "which map?" field, the one used last on this device first
function mapChoice() {
    const last = localStorage.getItem(LAST_MAP_KEY);
    return {
        options: mapList.map((m) => ({ value: m.id, label: m.name })),
        value: (mapList.find((m) => m.id === last) ?? mapList[0]).id,
    };
}

// The saved map with this id → { name, state }, or { error } for a dialog
async function mapFetch(id) {
    const r = await apiFetch(`presets/${id}`, { timeoutMs: 20000 });
    if (r.ok) return { name: r.data.name, state: setupOnly(r.data.state) };
    await mapsRefresh();
    return { error: r.status === 404 ? t('err_map_gone') : apiErrorText(r) };
}

// ── Dialog: start a game on a saved map ───────────────────────────────────────
async function gameStartDialog() {
    if (appMode !== 'play' || inGame()) return;
    await mapsRefresh();
    if (!mapList.length) {
        renderGamePanel();
        return;
    }
    const today = new Date().toISOString().slice(0, 10);
    const choice = mapChoice();
    const suggest = (mapId) => `${mapList.find((m) => m.id === mapId)?.name ?? ''} ${today}`.trim();
    let suggested = suggest(choice.value);

    await showDialog({
        title: t('start_title'),
        bodyHtml: `<p>${t('start_body')}</p>`,
        fields: [
            {
                id: 'map',
                type: 'select',
                label: t('start_map'),
                ...choice,
                // The suggested name follows the map, unless it was edited
                onChange: (inputs) => {
                    if (inputs.name.value !== suggested) return;
                    suggested = suggest(inputs.map.value);
                    inputs.name.value = suggested;
                },
            },
            { id: 'name', label: t('start_name'), value: suggested },
            {
                id: 'password',
                label: t('start_password'),
                hint: t('start_password_hint'),
            },
        ],
        okLabel: t('btn_start_confirm'),
        onOk: async ({ map: mapId, name, password }) => {
            name = name.trim();
            if (!name) return { error: t('err_name_required') };
            if (!password) return { error: t('err_password_required') };

            const chosen = await mapFetch(mapId);
            if (chosen.error) return chosen;
            const r = await apiFetch('game', {
                method: 'POST',
                body: { name, password, state: chosen.state },
                timeoutMs: 20000,
            });
            if (r.status === 409) {
                await refreshServerStatus();
                renderGamePanel();
                return { error: t('err_game_exists') };
            }
            if (r.status !== 201) return { error: apiErrorText(r) };

            apiSetToken(r.data.token);
            localStorage.setItem(LAST_MAP_KEY, mapId);
            serverGame = { id: r.data.id, name: r.data.name };
            markGateSeen(r.data.id);
            if (!(await gameEnter())) return { error: tf('err_generic', 'join') };
            setStatus(tf('status_game_started', name), 'ok');
            return true;
        },
    });
}

// ── Dialog: put the running game on another (or a corrected) map ──────────────
// Everything asked and answered so far stays.
async function gameChangeMapDialog() {
    if (!inGame()) return;
    await mapsRefresh();
    if (!mapList.length) {
        setStatus(t('err_no_maps'), 'error');
        return;
    }

    await showDialog({
        title: t('change_map_title'),
        bodyHtml: `<p>${t('change_map_body')}</p>`,
        fields: [{ id: 'map', type: 'select', label: t('start_map'), ...mapChoice() }],
        okLabel: t('btn_change_map_confirm'),
        onOk: async ({ map: mapId }) => {
            const chosen = await mapFetch(mapId);
            if (chosen.error) return chosen;
            if (!inGame()) return true;

            localStorage.setItem(LAST_MAP_KEY, mapId);
            setStatus(tf('status_loading', chosen.name), 'loading');
            // Saved to the server – and so to everybody else – like any edit
            await applyState(withSetupOf(serialiseState(), chosen.state));
            if (gameZoneActive()) gzFitZone();
            setStatus(tf('status_map_changed', chosen.name), 'ok');
            return true;
        },
    });
}

// ── Dialog: a game is running – seekers enter its password ────────────────────
// Dismissed, the lobby keeps showing the game's map (for the hiders).
// Resolves true when the game was joined.
async function showGameGate() {
    if (_gateOpen || !serverGame || appMode !== 'play' || inGame()) return false;
    _gateOpen = true;
    const game = serverGame;
    markGateSeen(game.id);

    const result = await showDialog({
        title: t('gate_title'),
        bodyHtml: `<p>${tf('gate_body', `<b>${esc(game.name)}</b>`)}</p>`,
        fields: [
            {
                id: 'password',
                type: 'password',
                label: t('gate_password'),
                autocomplete: 'current-password',
            },
        ],
        okLabel: t('btn_gate_join'),
        cancelLabel: t('btn_gate_view'),
        extras: [
            {
                label: t('btn_gate_reset'),
                cls: 'ghost game-danger',
                onClick: async () => ((await gameResetDialog()) ? 'reset' : undefined),
            },
        ],
        onOk: async ({ password }) => {
            if (!password) return { error: t('err_password_required') };
            const r = await apiFetch('game/login', {
                method: 'POST',
                body: { password },
                timeoutMs: 20000,
            });
            if (r.status === 401) return { error: t('err_bad_password') };
            if (r.status === 404) {
                await refreshServerStatus();
                renderGamePanel();
                return 'gone';
            }
            if (r.status !== 200) return { error: apiErrorText(r) };

            apiSetToken(r.data.token);
            return (await gameEnter()) ? 'joined' : { error: tf('err_generic', 'join') };
        },
    });

    _gateOpen = false;
    return result === 'joined';
}

// ── Dialog: reset / end the game (no password needed, by design) ──────────────
// Resolves true when the game was reset.
async function gameResetDialog() {
    await refreshServerStatus();
    if (!serverGame) {
        renderGamePanel();
        return false;
    }
    const name = serverGame.name;

    const result = await showDialog({
        title: t('reset_title'),
        bodyHtml: `
            <div class="dlg-warning">${t('reset_warning')}</div>
            <p>${tf('reset_body', `<b>${esc(name)}</b>`)}</p>`,
        fields: [
            {
                id: 'confirm',
                label: tf('reset_confirm_label', `<b class="dlg-code">${esc(name)}</b>`),
            },
        ],
        requireText: name,
        okLabel: t('btn_reset_confirm'),
        danger: true,
        onOk: async ({ confirm }) => {
            const r = await apiFetch('game/reset', {
                method: 'POST',
                body: { confirm },
                timeoutMs: 20000,
            });
            if (r.data?.error === 'confirm_mismatch') return { error: t('err_confirm_mismatch') };
            if (r.status !== 200 && r.status !== 404) return { error: apiErrorText(r) };
            return true;
        },
    });
    if (result !== true) return false;

    if (inGame()) {
        await gameLost('reset', { silent: true });
    } else {
        await refreshServerStatus();
        renderGamePanel();
        // The map of the game goes with it
        if (appMode === 'play') await enterLobby();
    }
    setStatus(t('status_game_reset'), 'ok');
    return true;
}
