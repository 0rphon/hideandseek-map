'use strict';

// ── Shared game + presets (needs the self-hosted server, see api.js) ──────────
// The server holds at most ONE game. Whoever starts it picks a name and a
// password; everyone who enters the password works on the same map, which is
// stored on the server and synced live between their devices.
// Anyone can reset the game without the password by typing its name into a
// confirmation dialog (like deleting a repository on GitHub).
// Without a joined game the map is "local": private to this browser.

let gameMode = 'boot'; // 'boot' (starting up) | 'local' | 'game'
let gameInfo = null; // { id, name } of the game this device has joined
let serverGame = null; // the game running on the server, joined or not
let gameBase = null; // the server state this device last saw …
let gameBaseVersion = 0; // … and its version number
let gameSync = 'ok'; // 'ok' | 'saving' | 'offline'
let _gateOpen = false;

const GATE_DISMISSED_KEY = 'hs.gateDismissed';

// ── Start-up ──────────────────────────────────────────────────────────────────
async function bootApp() {
    applyI18n();
    initColorMode();
    renderChangelog();

    const url = stateFromUrl();
    restorePrefs(url);
    // The state now lives in localStorage / on the server – keep the URL clean
    if (location.search) history.replaceState(null, '', location.pathname);

    const status = await apiDetect();
    serverGame = status?.game ?? null;
    document.getElementById('gameSection').style.display = serverAvailable ? '' : 'none';
    map.on('moveend', saveView);

    // Stored token still valid → straight into the game. Otherwise ask for the
    // password (unless this tab already chose the local map, or a shared link
    // was opened – that one is shown as a local map).
    let joined = false;
    if (serverGame && status.authed) joined = await gameEnter();
    if (
        !joined &&
        serverGame &&
        !url &&
        sessionStorage.getItem(GATE_DISMISSED_KEY) !== serverGame.id
    ) {
        renderGamePanel();
        joined = await showGameGate();
    }
    if (!joined && gameMode === 'boot') await enterLocal(url);

    if (serverAvailable) {
        presetRefresh();
        setInterval(gameWatchStatus, 20000);
    }
}

// ── Local mode ────────────────────────────────────────────────────────────────
// url: a state passed in the address bar (shared link) wins over the stored one.
function enterLocal(url = null) {
    return withStateLock(async () => {
        gameMode = 'local';
        gameInfo = null;
        gameBase = null;
        renderGamePanel();

        const state =
            url?.state ??
            loadLocalState() ??
            normaliseState({ city: document.getElementById('cityInput').value });
        let hasView = false;
        if (url?.view) {
            map.setView([url.view[0], url.view[1]], url.view[2], { animate: false });
            hasView = true;
        } else if (!url) {
            hasView = restoreView();
        }
        await applyStateLocked(state, { fit: !hasView });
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

    await withStateLock(async () => {
        // Leaving the local map: store it first, it comes back after the game
        if (gameMode === 'local') saveLocalState();
        gameMode = 'game';
        gameInfo = { id: r.data.id, name: r.data.name };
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
    for (let attempt = 0; attempt < 5 && gameMode === 'game'; attempt++) {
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
    if (gameMode !== 'game' || version <= gameBaseVersion) return;
    const remote = normaliseState(remoteRaw);
    const target = mergeStates(gameBase, serialiseState(), remote);
    gameBase = remote;
    gameBaseVersion = version;
    await applyStateLocked(target);
}

// ── Wait for changes made on other devices (long poll) ────────────────────────
async function gamePollLoop(gameId) {
    const active = () => gameMode === 'game' && gameInfo?.id === gameId;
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
// The map on screen is kept and becomes this device's local map.
async function gameLost(kind, { silent = false } = {}) {
    if (gameMode !== 'game') return;
    gameMode = 'local';
    gameInfo = null;
    gameBase = null;
    apiSetToken(null);
    saveLocalState();
    await refreshServerStatus();
    renderGamePanel();

    if (!silent) {
        await infoDialog(
            t('game_ended_title'),
            esc(t(kind === 'reset' ? 'game_was_reset' : 'game_token_invalid')),
        );
    }
    if (serverGame) showGameGate();
}

// ── Leave the game on this device (the game itself goes on) ───────────────────
function gameLeave() {
    if (gameMode !== 'game') return;
    sessionStorage.setItem(GATE_DISMISSED_KEY, gameInfo.id);
    apiSetToken(null);
    location.reload();
}

// ── Poll the server status while on the local map ─────────────────────────────
async function refreshServerStatus() {
    try {
        const r = await apiFetch('status', { timeoutMs: 8000 });
        if (r.ok) serverGame = r.data.game ?? null;
    } catch (_) {
        /* offline – keep the last known status */
    }
}

async function gameWatchStatus() {
    if (gameMode !== 'local') return;
    const before = serverGame?.id ?? null;
    await refreshServerStatus();
    const now = serverGame?.id ?? null;
    if (now === before || gameMode !== 'local') return;

    renderGamePanel();
    // A game was started elsewhere – offer to join it once
    if (now && !dialogOpen() && sessionStorage.getItem(GATE_DISMISSED_KEY) !== now) {
        showGameGate();
    }
}

// ── Sidebar panel ─────────────────────────────────────────────────────────────
function renderGamePanel() {
    const el = document.getElementById('gamePanel');
    if (!el) return;

    if (gameMode === 'game') {
        el.innerHTML = `
            <div class="game-status">
                <span class="game-dot" id="gameDot"></span>
                <span><b>${esc(gameInfo.name)}</b> · <span id="gameSyncText"></span></span>
            </div>
            <div class="row">
                <button class="ghost" style="flex:1" onclick="gameLeave()">${t('btn_game_leave')}</button>
                <button class="ghost game-danger" style="flex:1" onclick="gameResetDialog()">${t('btn_game_end')}</button>
            </div>`;
        setGameSync(gameSync);
    } else if (serverGame) {
        el.innerHTML = `
            <div class="game-status">
                <span class="game-dot locked"></span>
                <span>${tf('game_running', `<b>${esc(serverGame.name)}</b>`)}</span>
            </div>
            <div class="game-hint">${t('game_running_hint')}</div>
            <div class="row">
                <button style="flex:1" onclick="showGameGate()">${t('btn_game_join')}</button>
                <button class="ghost game-danger" style="flex:1" onclick="gameResetDialog()">${t('btn_game_reset')}</button>
            </div>`;
    } else {
        el.innerHTML = `
            <div class="game-status">
                <span class="game-dot local"></span>
                <span>${t('game_local')}</span>
            </div>
            <div class="game-hint">${t('game_local_hint')}</div>
            <button style="width:100%;margin-bottom:6px" onclick="gameStartDialog()">${t('btn_game_start')}</button>`;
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

// ── Dialog: start a game from the current map ─────────────────────────────────
async function gameStartDialog() {
    if (gameMode !== 'local') return;
    const today = new Date().toISOString().slice(0, 10);
    const cityName = (currentCity?.name ?? cityQuery).split(',')[0].trim();

    await showDialog({
        title: t('start_title'),
        bodyHtml: `<p>${t('start_body')}</p>`,
        fields: [
            { id: 'name', label: t('start_name'), value: `${cityName} ${today}`.trim() },
            {
                id: 'password',
                label: t('start_password'),
                hint: t('start_password_hint'),
            },
        ],
        okLabel: t('btn_start_confirm'),
        onOk: async ({ name, password }) => {
            name = name.trim();
            if (!name) return { error: t('err_name_required') };
            if (!password) return { error: t('err_password_required') };

            return withStateLock(async () => {
                const state = serialiseState();
                const r = await apiFetch('game', {
                    method: 'POST',
                    body: { name, password, state },
                    timeoutMs: 20000,
                });
                if (r.status === 409) {
                    await refreshServerStatus();
                    renderGamePanel();
                    return { error: t('err_game_exists') };
                }
                if (r.status !== 201) return { error: apiErrorText(r) };

                saveLocalState();
                apiSetToken(r.data.token);
                gameMode = 'game';
                gameInfo = { id: r.data.id, name: r.data.name };
                serverGame = { id: r.data.id, name: r.data.name };
                gameBase = state;
                gameBaseVersion = r.data.version;
                gameSync = 'ok';
                saveView();
                renderGamePanel();
                gamePollLoop(gameInfo.id);
                setStatus(tf('status_game_started', name), 'ok');
                return true;
            });
        },
    });
}

// ── Dialog: a game is running – password, reset, or stay local ────────────────
// Resolves true when the game was joined.
async function showGameGate() {
    if (_gateOpen || !serverGame || gameMode === 'game') return false;
    _gateOpen = true;
    const game = serverGame;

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
        cancelLabel: null,
        extras: [
            {
                label: t('btn_gate_local'),
                onClick: () => {
                    sessionStorage.setItem(GATE_DISMISSED_KEY, game.id);
                    return 'local';
                },
            },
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

    if (gameMode === 'game') {
        await gameLost('reset', { silent: true });
    } else {
        await refreshServerStatus();
        renderGamePanel();
    }
    setStatus(t('status_game_reset'), 'ok');
    return true;
}

// ── Presets: named map states stored on the server ────────────────────────────
let presetList = [];

async function presetRefresh() {
    if (!serverAvailable) return;
    try {
        const r = await apiFetch('presets', { timeoutMs: 8000 });
        if (r.ok && Array.isArray(r.data)) presetList = r.data;
    } catch (_) {
        return;
    }
    const sel = document.getElementById('presetSelect');
    const chosen = sel.value;
    sel.innerHTML =
        `<option value="">${presetList.length ? t('preset_choose') : t('preset_none')}</option>` +
        presetList.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    if (presetList.some((p) => p.id === chosen)) sel.value = chosen;
}

function presetSelected() {
    const id = document.getElementById('presetSelect').value;
    return presetList.find((p) => p.id === id) ?? null;
}

async function presetSave() {
    const selected = presetSelected();
    await showDialog({
        title: t('preset_save_title'),
        bodyHtml: `<p>${t('preset_save_body')}</p>`,
        fields: [{ id: 'name', label: t('preset_name'), value: selected?.name ?? '' }],
        okLabel: t('btn_preset_save_confirm'),
        onOk: async ({ name }) => {
            name = name.trim();
            if (!name) return { error: t('err_name_required') };

            await flushState();
            const state = serialiseState();
            let r = await apiFetch('presets', { method: 'POST', body: { name, state } });
            if (r.status === 409 && r.data?.id) {
                const overwrite = await confirmDialog({
                    title: t('preset_save_title'),
                    bodyHtml: `<p>${tf('preset_overwrite', `<b>${esc(name)}</b>`)}</p>`,
                    okLabel: t('btn_preset_overwrite'),
                    danger: true,
                });
                if (!overwrite) return { error: '' };
                r = await apiFetch(`presets/${r.data.id}`, { method: 'PUT', body: { state } });
            }
            if (!r.ok) return { error: apiErrorText(r) };

            await presetRefresh();
            document.getElementById('presetSelect').value = r.data.id;
            setStatus(tf('status_preset_saved', name), 'ok');
            return true;
        },
    });
}

async function presetLoad() {
    const preset = presetSelected();
    if (!preset) {
        setStatus(t('preset_pick_first'), 'error');
        return;
    }
    const ok = await confirmDialog({
        title: t('preset_load_title'),
        bodyHtml: `<p>${tf(
            gameMode === 'game' ? 'preset_load_body_game' : 'preset_load_body_local',
            `<b>${esc(preset.name)}</b>`,
        )}</p>`,
        okLabel: t('btn_preset_load'),
        danger: gameMode === 'game',
    });
    if (!ok) return;

    let r;
    try {
        r = await apiFetch(`presets/${preset.id}`, { timeoutMs: 20000 });
    } catch (e) {
        setStatus(tf('err_network', e.message), 'error');
        return;
    }
    if (!r.ok) {
        setStatus(apiErrorText(r), 'error');
        presetRefresh();
        return;
    }

    setStatus(tf('status_loading', preset.name), 'loading');
    await applyState(normaliseState(r.data.state));
    if (gameZoneActive()) gzFitZone();
    setStatus(tf('status_preset_loaded', preset.name), 'ok');
}

async function presetDelete() {
    const preset = presetSelected();
    if (!preset) {
        setStatus(t('preset_pick_first'), 'error');
        return;
    }
    const ok = await confirmDialog({
        title: t('preset_delete_title'),
        bodyHtml: `<p>${tf('preset_delete_body', `<b>${esc(preset.name)}</b>`)}</p>`,
        okLabel: t('btn_preset_delete'),
        danger: true,
    });
    if (!ok) return;

    const r = await apiFetch(`presets/${preset.id}`, { method: 'DELETE' });
    if (r.ok || r.status === 404) setStatus(tf('status_preset_deleted', preset.name), 'ok');
    else setStatus(apiErrorText(r), 'error');
    presetRefresh();
}
