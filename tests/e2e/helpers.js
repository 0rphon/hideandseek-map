'use strict';

// What the browser tests share: one test stack per test, devices that are
// checked for errors afterwards, and the handful of things every test does
// (open the app, build a map, start a game, ask a question, look at pixels).

const { test, expect } = require('@playwright/test');
const { startStack, newDevice } = require('./harness');

let stack;
let devices;

// Call once per spec file
function useStack() {
    test.beforeEach(async () => {
        stack = await startStack();
        devices = [];
    });

    test.afterEach(async () => {
        // No test may leave JS errors behind or reach for a host we did not expect
        for (const d of devices) {
            expect.soft(d.errors, 'page errors').toEqual([]);
            expect.soft(d.blocked, 'unexpected external requests').toEqual([]);
            await d.context.close();
        }
        await stack.close();
    });
}
const theStack = () => stack;

// ── Opening the app ───────────────────────────────────────────────────────────
// mode:  start this device in 'maker' or 'play' instead of where a first visit
//        lands (the map maker on an empty server, otherwise play).
// wait:  'ready' (default) or 'gate' – the password dialog of a running game.
// phone: a phone (the default is a desktop window)
// at:    [lat, lng] the device's GPS position; without it there is no GPS
// init:  a function run in the page before the app starts
async function open(browser, { wait = 'ready', mode = null, phone = false, at = null, init } = {}) {
    const device = await newDevice(browser, stack.url, { phone, at });
    devices.push(device);
    if (mode) {
        // once per tab – a later reload must keep what the test switched to
        await device.context.addInitScript((m) => {
            if (sessionStorage.getItem('test.mode')) return;
            sessionStorage.setItem('test.mode', '1');
            localStorage.setItem('hs.mode', m);
        }, mode);
    }
    if (init) await device.context.addInitScript(init);
    await device.page.goto(stack.url + '/');
    await fast(device.page);
    if (wait === 'ready') await ready(device.page);
    else await expect(dialog(device.page)).toBeVisible();
    return device.page;
}

// The pauses between retries and progress polls, shortened for the tests
const fast = (page) =>
    page.evaluate(() => {
        ROUTE_RETRY_DELAY_MS = 100;
        PREFETCH_POLL_MS = 100;
        PREFETCH_RETRY_PAUSE_MS = 100;
    });

// Started up, in a mode, and not in the middle of rebuilding the map
const ready = (page) => page.waitForFunction(() => !_modeBusy && !applyingState && !dialogOpen());

async function reload(page) {
    await page.reload();
    await fast(page);
    await ready(page);
}

// A page of the panel. On a phone that opens the sheet; 'map' closes it.
async function tab(page, name) {
    if (name === 'map') await page.evaluate(() => showTab('map'));
    else await page.click(`#tabbar [data-tab="${name}"]`);
}

async function switchMode(page, mode) {
    await tab(page, (await page.evaluate(() => appMode)) === 'maker' ? 'setup' : 'game');
    await page.click(`.page.active .mode-switch [data-mode="${mode}"]`);
    await page.waitForFunction((m) => appMode === m && !_modeBusy && !applyingState, mode);
}

const mode = (page) => page.evaluate(() => appMode);
const dialog = (page) => page.locator('.dlg').last();
const state = (page) => page.evaluate(() => serialiseState());
const status = (page) => page.locator('#status');
// The records of a list of the state, as objects
const records = (s, key) => s[key].map((text) => JSON.parse(text));

// ── Map maker ─────────────────────────────────────────────────────────────────
async function chooseCity(page, name) {
    await tab(page, 'setup');
    await page.fill('#cityInput', name);
    await page.press('#cityInput', 'Enter');
    await expect(page.locator('#cityHint')).toContainText(name);
}

async function addLine(page, ref) {
    await tab(page, 'setup');
    await page.fill('#busRouteInput', ref);
    await page.press('#busRouteInput', 'Enter');
}

async function saveMap(page, name) {
    await tab(page, 'setup');
    await page.fill('#mapName', name);
    await page.click('#mapSaveBtn');
    await expect(page.locator('#mapStatus')).toHaveText('Saved on the server');
}

const pickMap = (page, label) => page.selectOption('#mapSelect', { label });
const prefetchBox = (page) => page.locator('#prefetchBox');
const lineEntry = (page, ref) =>
    page.locator('#busRouteList .item').filter({ hasText: `Line ${ref}` });

// A saved map, put on the server directly
async function createMap(name, setup = {}) {
    const r = await stack.api('presets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, state: { v: 1, city: 'Berlin', ...setup } }),
    });
    expect(r.status).toBe(201);
    return r.data.id;
}
const savedMaps = async () => (await stack.api('presets')).data;
const savedMap = async (id) => (await stack.api(`presets/${id}`)).data;

// The network of tests/e2e/harness.js: two lines that cross at Mitte, nine
// stations, in a play area that holds all of Berlin
const NETWORK_MAP = { route: ['T1', 'T2'], gz: ['o:R62422'] };
const STATIONS = {
    Westend: [52.5, 13.2],
    Zoo: [52.5, 13.3],
    Mitte: [52.5, 13.4],
    Ostbahnhof: [52.5, 13.5],
    Marzahn: [52.5, 13.6],
    Nordbahnhof: [52.6, 13.4],
    Gesundbrunnen: [52.55, 13.4],
    Tempelhof: [52.45, 13.4],
    Lichtenrade: [52.4, 13.4],
};
const ALL_STATIONS = Object.keys(STATIONS).sort();

// ── Play ──────────────────────────────────────────────────────────────────────
async function startGame(page, name, password, { map = null } = {}) {
    await tab(page, 'game');
    await page.getByRole('button', { name: /Start a game/ }).click();
    if (map) await dialog(page).locator('select[name="map"]').selectOption({ label: map });
    await dialog(page).locator('input[name="name"]').fill(name);
    await dialog(page).locator('input[name="password"]').fill(password);
    await dialog(page).getByRole('button', { name: 'Start game' }).click();
    await page.waitForFunction(() => inGame());
    await ready(page);
    await expect.poll(() => page.evaluate(() => gameSync)).toBe('ok');
}

// In the dialog a device without the game's password gets on its first visit
async function joinGame(page, password) {
    await dialog(page).locator('input[name="password"]').fill(password);
    await dialog(page).getByRole('button', { name: 'Join as seeker', exact: true }).click();
}

// A game on the test network, with all its stations on the map
async function startNetworkGame(browser, options = {}) {
    await createMap('Netz', NETWORK_MAP);
    const page = await open(browser, { phone: true, ...options });
    await startGame(page, 'Runde', 'pw');
    await expect.poll(() => page.evaluate(() => stationList.length)).toBe(9);
    return page;
}

// Everything this device changed has reached the server
const synced = (page) =>
    expect
        .poll(() =>
            page.evaluate(() => gameSync === 'ok' && _stateTimer === null && !applyingState),
        )
        .toBe(true);

const serverState = async (page) => {
    const token = await page.evaluate(() => apiToken());
    const r = await stack.api('game/state', { headers: { Authorization: `Bearer ${token}` } });
    return r.data.state;
};

// ── Questions ─────────────────────────────────────────────────────────────────
const hud = (page) => page.locator('#hud');
const candidates = (page) =>
    page.evaluate(() =>
        qCandidates()
            .map((s) => s.name)
            .sort(),
    );
const expectCandidates = (page, names) =>
    expect.poll(() => candidates(page)).toEqual([...names].sort());

// Where the seekers are, without GPS: the pin
const pin = (page, [lat, lng], label = '') =>
    page.evaluate(([lat, lng, label]) => qSetPin(lat, lng, label), [lat, lng, label]);

// Choose a question from the picker: its card is then on the map
async function compose(page, key) {
    const [cat] = key.split(':');
    await page.evaluate(() => qAskOpen());
    await page.click(`#qCats [data-cat="${cat}"]`);
    await page.click(`#qPickList [data-key="${key}"]`);
    await expect(hud(page).locator('.hud-card')).toBeVisible();
}

// … and ask it: the card now waits for the hider's answer
async function ask(page, key) {
    await compose(page, key);
    await hud(page).locator('[data-act="q-ask"]').click();
    await expect(hud(page).locator('.timer')).toBeVisible();
}

const answer = (page, a) => hud(page).locator(`[data-act="q-answer"][data-a="${a}"]`).click();

// ── What the map shows ────────────────────────────────────────────────────────
// Lines, stations, the play area and everything the answers rule out are
// painted on two canvases (js/mapcanvas.js): 'baseCanvas' with the shading and
// the lines, and 'topCanvas' with the station dots and the marks of the
// questions. There is no element per line or station to ask, so the tests
// look at the pixels – found through the page layout alone, so a canvas that
// is painted right but sits in the wrong place fails.

// The pixel of a canvas at a place on the map, dx / dy screen pixels to the
// right of / below it: [r, g, b, a]
const pixel = (page, pane, [lat, lng], { dx = 0, dy = 0 } = {}) =>
    page.evaluate(
        ([pane, lat, lng, dx, dy]) => {
            const canvas = document.querySelector(`.leaflet-${pane}-pane canvas`);
            const box = canvas.getBoundingClientRect();
            const frame = map.getContainer().getBoundingClientRect();
            const at = map.latLngToContainerPoint([lat, lng]);
            const x = ((frame.left + at.x + dx - box.left) * canvas.width) / box.width;
            const y = ((frame.top + at.y + dy - box.top) * canvas.height) / box.height;
            return [
                ...canvas.getContext('2d').getImageData(Math.round(x), Math.round(y), 1, 1).data,
            ];
        },
        [pane, lat, lng, dx, dy],
    );

// want: '#rrggbb' (opaque), ['#rrggbb', opacity], or null for "nothing painted"
function pixelIs([r, g, b, a], want) {
    if (want === null) return a === 0;
    const [hex, opacity] = Array.isArray(want) ? want : [want, 1];
    const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    // translucent colours come back from the canvas a little rounded
    const slack = opacity === 1 ? 1 : 4;
    return (
        Math.abs(a - Math.round(opacity * 255)) <= slack &&
        [r, g, b].every((v, i) => Math.abs(v - rgb[i]) <= slack)
    );
}

// Painting follows a change with the next frame, hence the waiting
async function expectPixel(page, pane, place, want, offset) {
    await expect
        .poll(
            async () => {
                const px = await pixel(page, pane, place, offset);
                return pixelIs(px, want) ? 'as expected' : `rgba(${px.join(', ')})`;
            },
            { message: `${pane} at ${place}: ${JSON.stringify(want)}` },
        )
        .toBe('as expected');
}

// The shading of everything that is ruled out (js/qpaint.js)
const SHADE = ['#0d1117', 0.55];
const expectShaded = (page, place) => expectPixel(page, 'baseCanvas', place, SHADE);
const expectClear = (page, place) => expectPixel(page, 'baseCanvas', place, null);

// A station dot: filled, with a ring – the ring is `radius` pixels from the centre
async function expectDot(page, place, { fill, ring }) {
    const radius = await page.evaluate(() => routeStopStyle(map.getZoom()).radius);
    await expectPixel(page, 'topCanvas', place, fill);
    for (const [dx, dy] of [
        [radius, 0],
        [-radius, 0],
        [0, radius],
        [0, -radius],
    ]) {
        await expectPixel(page, 'topCanvas', place, ring, { dx, dy });
    }
}

// The green border of a play area (drawn half on the shading around the area)
async function expectOutline(page, place) {
    await expect
        .poll(
            async () => {
                const [r, g, b, a] = await pixel(page, 'baseCanvas', place);
                return a > 200 && g > r + 60 && g > b + 60 ? 'green' : `rgba(${[r, g, b, a]})`;
            },
            { message: `border of the play area at ${place}` },
        )
        .toBe('green');
}

// How many stations of the lines on the map have a dot painted on them.
// 'stray pixels' when there is paint, but not on a station.
const stopDots = (page) =>
    page.evaluate(() => {
        const canvas = document.querySelector('.leaflet-topCanvas-pane canvas');
        const box = canvas.getBoundingClientRect();
        const frame = map.getContainer().getBoundingClientRect();
        const { data, width, height } = canvas
            .getContext('2d')
            .getImageData(0, 0, canvas.width, canvas.height);
        let dots = 0;
        for (const item of Object.values(busRouteItems)) {
            for (const stop of item.stops ?? []) {
                const at = map.latLngToContainerPoint([stop.lat, stop.lng]);
                const x = Math.round(((frame.left + at.x - box.left) * width) / box.width);
                const y = Math.round(((frame.top + at.y - box.top) * height) / box.height);
                if (x < 0 || y < 0 || x >= width || y >= height) continue;
                if (data[4 * (y * width + x) + 3] === 255) dots++;
            }
        }
        if (dots === 0) {
            for (let i = 3; i < data.length; i += 4) if (data[i]) return 'stray pixels';
        }
        return dots;
    });
const expectStopDots = (page, count) => expect.poll(() => stopDots(page)).toBe(count);

// Where a place on the map is on the screen, for real clicks and taps
const screenPoint = (page, [lat, lng]) =>
    page.evaluate(
        ([lat, lng]) => {
            const frame = map.getContainer().getBoundingClientRect();
            const at = map.latLngToContainerPoint([lat, lng]);
            return { x: frame.left + at.x, y: frame.top + at.y };
        },
        [lat, lng],
    );
const clickMap = async (page, place) => {
    const at = await screenPoint(page, place);
    await page.mouse.click(at.x, at.y);
};
const showOnMap = (page, centre, zoom) =>
    page.evaluate(([c, z]) => void map.setView(c, z, { animate: false }), [centre, zoom]);
const popup = (page) => page.locator('.leaflet-popup-content');
const line = (page, ref) =>
    page.evaluate((r) => {
        const item = Object.values(busRouteItems).find((i) => i.ref === r);
        return item && { state: item.state, retries: item.retries, color: item.color };
    }, ref);

// Pick list of the city's rail lines
const lineGroup = (page, kind) => page.locator(`#routeCatalog .rc-group[data-kind="${kind}"]`);
const lineTick = (page, ref) => page.locator(`#routeCatalog input[data-ref="${ref}"]`);
const lineChip = (page, ref) =>
    page.locator('#routeCatalog .rc-line', { has: page.locator(`input[data-ref="${ref}"]`) });

module.exports = {
    test,
    expect,
    useStack,
    theStack,
    newDevice,
    devicesOf: () => devices,
    open,
    fast,
    ready,
    reload,
    tab,
    switchMode,
    mode,
    dialog,
    state,
    status,
    records,
    chooseCity,
    addLine,
    saveMap,
    pickMap,
    prefetchBox,
    lineEntry,
    createMap,
    savedMaps,
    savedMap,
    NETWORK_MAP,
    STATIONS,
    ALL_STATIONS,
    startGame,
    joinGame,
    startNetworkGame,
    synced,
    serverState,
    hud,
    candidates,
    expectCandidates,
    pin,
    compose,
    ask,
    answer,
    pixel,
    expectPixel,
    expectShaded,
    expectClear,
    SHADE,
    expectDot,
    expectOutline,
    stopDots,
    expectStopDots,
    screenPoint,
    clickMap,
    showOnMap,
    popup,
    line,
    lineGroup,
    lineTick,
    lineChip,
};
