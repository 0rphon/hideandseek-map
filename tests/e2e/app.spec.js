'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { startStack, startStaticHost, newDevice } = require('./harness');

let stack;
let devices;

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

// ── Helpers ───────────────────────────────────────────────────────────────────
async function open(browser, { url = '', wait = 'ready' } = {}) {
    const device = await newDevice(browser, stack.url);
    devices.push(device);
    await device.page.goto(stack.url + '/' + url);
    if (wait === 'ready') await ready(device.page);
    return device.page;
}

// Started up and not in the middle of rebuilding the map
const ready = (page) =>
    page.waitForFunction(() => gameMode !== 'boot' && !applyingState && !dialogOpen());

const openSection = (page, key) =>
    page.evaluate((k) => {
        document.querySelector(`summary[data-i18n="${k}"]`).parentElement.open = true;
    }, key);

async function addLine(page, ref) {
    await openSection(page, 'sec_busroutes');
    await page.fill('#busRouteInput', ref);
    await page.press('#busRouteInput', 'Enter');
}

const lineEntry = (page, ref) =>
    page.locator('#busRouteList .radius-item').filter({ hasText: `Line ${ref}` });
const stopDots = (page) => page.locator('.leaflet-routeStops-pane path');

async function chooseCity(page, name) {
    await page.fill('#cityInput', name);
    await page.press('#cityInput', 'Enter');
    await expect(page.locator('#cityHint')).toContainText(name);
}

// Pick list of the city's rail lines
const lineGroup = (page, kind) => page.locator(`#routeCatalog .rc-group[data-kind="${kind}"]`);
const lineTick = (page, ref) => page.locator(`#routeCatalog input[data-ref="${ref}"]`);
const lineChip = (page, ref) =>
    page.locator('#routeCatalog .rc-line', { has: page.locator(`input[data-ref="${ref}"]`) });
const dialog = (page) => page.locator('.dlg').last();
const state = (page) => page.evaluate(() => serialiseState());

async function startGame(page, name, password) {
    await page.getByRole('button', { name: /Start a game/ }).click();
    await dialog(page).locator('input[name="name"]').fill(name);
    await dialog(page).locator('input[name="password"]').fill(password);
    await dialog(page).getByRole('button', { name: 'Start game' }).click();
    await expect(page.locator('#gamePanel')).toContainText(name);
    await expect(page.locator('#gameSyncText')).toHaveText('saved');
}

async function joinGame(page, password) {
    await dialog(page).locator('input[name="password"]').fill(password);
    await dialog(page).getByRole('button', { name: 'Join game' }).click();
}

// ── Transit lines: stations ───────────────────────────────────────────────────
test('a transit line gets one dot per station; reload is served from the cache', async ({
    browser,
}) => {
    const page = await open(browser);
    await addLine(page, 'U2');

    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expect(stopDots(page)).toHaveCount(29);
    // Dots are drawn in the line colour on a white fill
    const dot = stopDots(page).first();
    await expect(dot).toHaveAttribute('fill', '#ffffff');
    const lineColor = await page.evaluate(() => Object.values(busRouteItems)[0].color);
    await expect(dot).toHaveAttribute('stroke', lineColor);

    // Station popup names the station and the line
    await page.evaluate(() => {
        const item = Object.values(busRouteItems)[0];
        item.stopLayers
            .find((l) => l.getPopup().getContent().includes('Alexanderplatz'))
            .openPopup();
    });
    await expect(page.locator('.leaflet-popup-content')).toContainText('Alexanderplatz');
    await expect(page.locator('.leaflet-popup-content')).toContainText('Line U2');

    // The address bar no longer carries the state …
    await expect.poll(() => page.evaluate(() => location.search)).toBe('');
    // … it survives a reload anyway, without asking Overpass again
    await expect
        .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('hs.localState'))?.route))
        .toEqual(['U2']);
    await page.reload();
    await ready(page);
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expect(stopDots(page)).toHaveCount(29);
    expect(stack.mock.routeCalls('U2')).toBe(1);
});

test('station dots can be hidden and shown; removing the line removes them', async ({
    browser,
}) => {
    const page = await open(browser);
    await addLine(page, 'U2');
    await expect(stopDots(page)).toHaveCount(29);

    await page.uncheck('#routeStopsToggle');
    await expect(stopDots(page)).toHaveCount(0);
    // The choice is remembered on this device
    await page.reload();
    await ready(page);
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expect(stopDots(page)).toHaveCount(0);
    await openSection(page, 'sec_busroutes');
    await expect(page.locator('#routeStopsToggle')).not.toBeChecked();

    await page.check('#routeStopsToggle');
    await expect(stopDots(page)).toHaveCount(29);

    await lineEntry(page, 'U2').locator('[data-act="remove"]').click();
    await expect(stopDots(page)).toHaveCount(0);
    await expect(page.locator('#busRouteList .radius-item')).toHaveCount(0);
});

test('an unknown line number is reported and not kept', async ({ browser }) => {
    const page = await open(browser);
    await addLine(page, 'NOPE');
    await expect(page.locator('#status')).toHaveText('Route NOPE not found');
    await expect(page.locator('#busRouteList .radius-item')).toHaveCount(0);
    expect((await state(page)).route).toEqual([]);
});

test('a line that fails to load while restoring stays in the map state and can be retried', async ({
    browser,
}) => {
    stack.mock.failRefs.add('U8');
    // Shared link (old URL format) with two lines
    const page = await open(browser, {
        url: '?city=Berlin&route=U2&route=U8&r=52.50000,13.40000,2',
    });

    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expect(lineEntry(page, 'U8')).toHaveClass(/route-failed/);
    await expect(lineEntry(page, 'U8')).toContainText('Could not be loaded');
    // Not dropped from the state – a hiccup must never delete a line for everyone
    expect((await state(page)).route.sort()).toEqual(['U2', 'U8']);
    expect((await state(page)).r).toEqual(['52.50000,13.40000,2']);
    expect(await page.evaluate(() => location.search)).toBe('');

    stack.mock.failRefs.delete('U8');
    await lineEntry(page, 'U8').locator('[data-act="retry"]').click();
    await expect(lineEntry(page, 'U8')).toContainText('3 stations');
    await expect(lineEntry(page, 'U8')).not.toHaveClass(/route-failed/);
    await expect(stopDots(page)).toHaveCount(32);
});

// ── Transit lines: pick list of all rail lines in the city ────────────────────
test('choosing a city lists its rail lines; ticking draws a line, unticking removes it', async ({
    browser,
}) => {
    const page = await open(browser);
    await openSection(page, 'sec_busroutes');
    await chooseCity(page, 'Berlin');

    await expect(page.locator('#routeCatalog .rc-title')).toHaveText('All rail lines in Berlin');
    await expect(page.locator('#routeCatalog .rc-group')).toHaveCount(5);
    expect(
        await page
            .locator('#routeCatalog .rc-group')
            .evaluateAll((groups) => groups.map((g) => [g.dataset.kind, g.open])),
    ).toEqual([
        ['subway', true],
        ['light_rail', true],
        ['tram', true],
        ['train', true],
        ['train_long', false], // long-distance trains start folded
    ]);
    // The two directions of the U2 are one entry
    await expect(lineGroup(page, 'subway').locator('input[data-ref]')).toHaveCount(2);
    await expect(lineGroup(page, 'subway').locator('.rc-count')).toHaveText('2');
    await expect(lineChip(page, 'U2')).toHaveAttribute('title', 'S+U Pankow – U Ruhleben');

    // Tick → the line and its stations are drawn, exactly like a typed line
    await lineTick(page, 'U2').check();
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expect(stopDots(page)).toHaveCount(29);
    await expect(lineGroup(page, 'subway').locator('.rc-count')).toHaveText('1 / 2');
    const color = await page.evaluate(() => Object.values(busRouteItems)[0].color);
    expect(await lineChip(page, 'U2').evaluate((el) => el.style.getPropertyValue('--line'))).toBe(
        color,
    );
    await expect
        .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('hs.localState'))?.route))
        .toEqual(['U2']);

    // Untick → gone
    await lineTick(page, 'U2').uncheck();
    await expect(page.locator('#busRouteList .radius-item')).toHaveCount(0);
    await expect(stopDots(page)).toHaveCount(0);

    // "All" ticks the whole group
    const all = lineGroup(page, 'subway').locator('input[data-all]');
    await all.check();
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expect(lineEntry(page, 'U8')).toContainText('3 stations');
    await expect(lineTick(page, 'U2')).toBeChecked();
    await expect(lineTick(page, 'U8')).toBeChecked();
    await expect(lineGroup(page, 'subway').locator('.rc-count')).toHaveText('2 / 2');

    // The list follows changes made elsewhere: ✕ in the list of drawn lines,
    // a line number typed into the field
    await lineEntry(page, 'U8').locator('[data-act="remove"]').click();
    await expect(lineTick(page, 'U8')).not.toBeChecked();
    await expect(all).not.toBeChecked();
    expect(await all.evaluate((el) => el.indeterminate)).toBe(true);
    await addLine(page, 'S1');
    await expect(lineTick(page, 'S1')).toBeChecked();

    // Reload: the ticks are back, and the list came from the server's cache
    await expect
        .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('hs.localState'))?.route))
        .toEqual(['U2', 'S1']);
    await page.reload();
    await ready(page);
    await openSection(page, 'sec_busroutes');
    await expect(lineTick(page, 'U2')).toBeChecked();
    await expect(lineTick(page, 'S1')).toBeChecked();
    await expect(lineTick(page, 'U8')).not.toBeChecked();
    await expect(lineTick(page, 'M10')).not.toBeChecked();
    const berlin = stack.mock.catalogCalls().filter((q) => q.includes('area(3600062422)'));
    expect(berlin).toHaveLength(1);
});

test('the list of rail lines can be retried when it fails to load', async ({ browser }) => {
    stack.mock.flags.failCatalog = true;
    const page = await open(browser);
    await openSection(page, 'sec_busroutes');
    await chooseCity(page, 'Berlin');
    await expect(page.locator('#routeCatalog .rc-error')).toContainText(
        'The list of lines could not be loaded.',
    );
    await expect(page.locator('#routeCatalog .rc-group')).toHaveCount(0);

    stack.mock.flags.failCatalog = false;
    await page.locator('#routeCatalog [data-act="retry"]').click();
    await expect(page.locator('#routeCatalog .rc-group')).toHaveCount(5);
    // Typing a line number keeps working either way
    await addLine(page, 'U2');
    await expect(lineTick(page, 'U2')).toBeChecked();
});

test('a line ticked on one device is ticked for every player', async ({ browser }) => {
    const a = await open(browser);
    await chooseCity(a, 'Berlin');
    await startGame(a, 'Linien', 'hunter2');
    const b = await open(browser, { wait: 'gate' });
    await joinGame(b, 'hunter2');
    await ready(b);
    await openSection(a, 'sec_busroutes');
    await openSection(b, 'sec_busroutes');
    await expect(b.locator('#routeCatalog .rc-title')).toHaveText('All rail lines in Berlin');

    await lineTick(a, 'S1').check();
    await expect(lineTick(b, 'S1')).toBeChecked();
    await expect(lineEntry(b, 'S1')).toContainText('3 stations');

    await lineTick(b, 'S1').uncheck();
    await expect(lineTick(a, 'S1')).not.toBeChecked();
    await expect(a.locator('#busRouteList .radius-item')).toHaveCount(0);
    expect((await state(a)).route).toEqual([]);
});

// ── Game: start, join, live sync ──────────────────────────────────────────────
test('start a game, join from a second device with the password, edits sync both ways', async ({
    browser,
}) => {
    const a = await open(browser);
    await addLine(a, 'U2');
    await expect(lineEntry(a, 'U2')).toContainText('29 stations');
    await startGame(a, 'Berlin Test', 'hunter2');

    // The server knows the game by name but gives its map only to players
    expect((await stack.api('status')).data.game.name).toBe('Berlin Test');
    expect((await stack.api('game/state')).status).toBe(401);

    // Second device: password prompt, wrong password is refused
    const b = await open(browser, { wait: 'gate' });
    await expect(dialog(b)).toContainText('Berlin Test');
    await joinGame(b, 'wrong');
    await expect(dialog(b).locator('.dlg-error')).toHaveText('Wrong password.');
    await joinGame(b, 'hunter2');
    await ready(b);
    await expect(b.locator('#gamePanel')).toContainText('Berlin Test');
    await expect(lineEntry(b, 'U2')).toContainText('29 stations');
    await expect(stopDots(b)).toHaveCount(29);

    // A draws a radius → appears on B
    await a.evaluate(() => {
        setClickedPoint(L.latLng(52.5, 13.4));
        drawRadius();
    });
    await expect(b.locator('#radiusList .radius-item')).toHaveCount(1);

    // B removes the line → disappears on A, the radius stays
    await openSection(b, 'sec_busroutes');
    await lineEntry(b, 'U2').locator('[data-act="remove"]').click();
    await expect(a.locator('#busRouteList .radius-item')).toHaveCount(0);
    await expect(stopDots(a)).toHaveCount(0);
    await expect(a.locator('#radiusList .radius-item')).toHaveCount(1);

    // B reloads: no password prompt again, the game map comes from the server
    await b.reload();
    await ready(b);
    await expect(b.locator('#gamePanel')).toContainText('Berlin Test');
    await expect(b.locator('#radiusList .radius-item')).toHaveCount(1);
    expect((await state(b)).route).toEqual([]);

    // Each line was fetched from Overpass exactly once for both devices
    expect(stack.mock.routeCalls('U2')).toBe(1);
});

test('simultaneous edits on two devices are merged, nothing is lost', async ({ browser }) => {
    const a = await open(browser);
    await startGame(a, 'Merge', 'pw');
    const b = await open(browser, { wait: 'gate' });
    await joinGame(b, 'pw');
    await ready(b);

    const addQuestion = (lat) => (page) =>
        page.evaluate((y) => {
            addRadiusQuestion();
            _rqSetCenter(_rqQuestions.at(-1), y, 13.4);
        }, lat);
    await Promise.all([
        addQuestion(52.5)(a),
        addQuestion(52.6)(b),
        a.evaluate(() => busRouteAdd('U2').then(updatePermalink)),
        b.evaluate(() => busRouteAdd('U8').then(updatePermalink)),
    ]);

    for (const page of [a, b]) {
        await expect(page.locator('#rqCards .tent-card')).toHaveCount(2);
        await expect(page.locator('#busRouteList .radius-item')).toHaveCount(2);
        await expect(page.locator('#gameSyncText')).toHaveText('saved');
    }
    const sa = await state(a);
    const sb = await state(b);
    expect(sa.rq.sort()).toEqual(['52.50000,13.40000,1,y', '52.60000,13.40000,1,y']);
    expect(sb.rq.sort()).toEqual(sa.rq.sort());
    expect(sa.route.sort()).toEqual(['U2', 'U8']);
    expect(sb.route.sort()).toEqual(['U2', 'U8']);

    // … and that is what the server holds
    const token = await a.evaluate(() => apiToken());
    const server = await stack.api('game/state', { headers: { Authorization: `Bearer ${token}` } });
    expect(server.data.state.rq.sort()).toEqual(sa.rq.sort());
    expect(server.data.state.route.sort()).toEqual(['U2', 'U8']);
});

test('only one game at a time', async ({ browser }) => {
    const a = await open(browser);
    const b = await open(browser);
    await startGame(a, 'First', 'pw');

    // B still shows the start button (it has not polled yet) – the server refuses
    await b.getByRole('button', { name: /Start a game/ }).click();
    await dialog(b).locator('input[name="name"]').fill('Second');
    await dialog(b).locator('input[name="password"]').fill('pw2');
    await dialog(b).getByRole('button', { name: 'Start game' }).click();
    await expect(dialog(b).locator('.dlg-error')).toContainText('already running');
    expect((await stack.api('status')).data.game.name).toBe('First');
});

// ── Game: reset without the password ──────────────────────────────────────────
test('anyone can reset the game by typing its name; players keep their map locally', async ({
    browser,
}) => {
    const a = await open(browser);
    await addLine(a, 'U2');
    await expect(lineEntry(a, 'U2')).toContainText('29 stations');
    await startGame(a, 'Berlin Finale', 'secret');

    // A stranger without the password
    const c = await open(browser, { wait: 'gate' });
    await dialog(c)
        .getByRole('button', { name: /Reset game/ })
        .click();
    const reset = dialog(c);
    await expect(reset).toContainText('Reset the game?');
    await expect(reset).toContainText('Berlin Finale');
    const confirmBtn = reset.getByRole('button', { name: 'I understand, reset this game' });
    await expect(confirmBtn).toBeDisabled();

    // Almost right is not enough
    await reset.locator('input[name="confirm"]').fill('berlin finale');
    await expect(confirmBtn).toBeDisabled();
    await reset.locator('input[name="confirm"]').fill('Berlin Finale');
    await expect(confirmBtn).toBeEnabled();
    await confirmBtn.click();

    await ready(c);
    await expect(c.locator('#gamePanel')).toContainText('Local map');
    expect((await stack.api('status')).data.game).toBeNull();
    // The stranger never saw the game map
    expect((await state(c)).route).toEqual([]);

    // The player is told, and keeps the map as a local one
    await expect(dialog(a)).toContainText('The game was reset');
    await dialog(a).getByRole('button', { name: 'OK' }).click();
    await expect(a.locator('#gamePanel')).toContainText('Local map');
    await expect(lineEntry(a, 'U2')).toContainText('29 stations');
    expect(await a.evaluate(() => apiToken())).toBeNull();

    // The old game is archived on disk, not destroyed
    const archived = fs.readdirSync(path.join(stack.dataDir, 'archive'));
    expect(archived).toHaveLength(1);

    // A new game can be started right away
    await startGame(a, 'Rematch', 'secret2');
    expect((await stack.api('status')).data.game.name).toBe('Rematch');
});

test('the server refuses a reset whose confirmation text is wrong', async ({ browser }) => {
    const a = await open(browser);
    await startGame(a, 'Exact Name', 'pw');
    const post = (confirm) =>
        stack.api('game/reset', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ confirm }),
        });
    expect((await post('exact name')).status).toBe(400);
    expect((await post('')).status).toBe(400);
    expect((await stack.api('status')).data.game.name).toBe('Exact Name');
});

test('"use my local map" keeps a visitor out of the game without nagging', async ({ browser }) => {
    const a = await open(browser);
    await startGame(a, 'Private', 'pw');

    const c = await open(browser, { wait: 'gate' });
    await dialog(c).getByRole('button', { name: 'Use my local map' }).click();
    await ready(c);
    await expect(c.locator('#gamePanel')).toContainText('Game Private is running');
    // Reload in the same tab: no prompt again, but the join button is there
    await c.reload();
    await ready(c);
    await expect(c.locator('.dlg')).toHaveCount(0);
    await c.getByRole('button', { name: 'Join …' }).click();
    await joinGame(c, 'pw');
    await ready(c);
    await expect(c.locator('#gameSyncText')).toHaveText('saved');
});

// ── Presets ───────────────────────────────────────────────────────────────────
test('save a preset, load it on another device, overwrite and delete it', async ({ browser }) => {
    const a = await open(browser);
    await addLine(a, 'U2');
    await expect(lineEntry(a, 'U2')).toContainText('29 stations');
    await a.evaluate(() => radiusAddFromSpec('52.50000,13.40000,3'));

    await a.getByRole('button', { name: /Save current map as preset/ }).click();
    await dialog(a).locator('input[name="name"]').fill('Berlin base');
    await dialog(a).getByRole('button', { name: 'Save preset' }).click();
    await expect(a.locator('#status')).toHaveText('Preset “Berlin base” saved');
    await expect(a.locator('#presetSelect option')).toHaveText([
        '– choose a preset –',
        'Berlin base',
    ]);

    // Another device starts empty and loads the preset
    const b = await open(browser);
    expect((await state(b)).route).toEqual([]);
    await b.locator('#presetSelect').selectOption({ label: 'Berlin base' });
    await b.getByRole('button', { name: 'Load', exact: true }).click();
    await dialog(b).getByRole('button', { name: 'Load', exact: true }).click();
    await expect(b.locator('#status')).toHaveText('Preset “Berlin base” loaded');
    await expect(lineEntry(b, 'U2')).toContainText('29 stations');
    await expect(b.locator('#radiusList .radius-item')).toHaveCount(1);
    expect(stack.mock.routeCalls('U2')).toBe(1);

    // Saving under the same name asks before overwriting
    await a.evaluate(() => clearAllRadii());
    await a.getByRole('button', { name: /Save current map as preset/ }).click();
    await dialog(a).locator('input[name="name"]').fill('berlin BASE');
    await dialog(a).getByRole('button', { name: 'Save preset' }).click();
    await expect(dialog(a)).toContainText('already exists');
    await dialog(a).getByRole('button', { name: 'Overwrite' }).click();
    await expect(a.locator('.dlg')).toHaveCount(0);
    const list = (await stack.api('presets')).data;
    expect(list).toHaveLength(1);
    expect((await stack.api(`presets/${list[0].id}`)).data.state.r).toEqual([]);

    // Delete
    await a.locator('#presetSelect').selectOption({ label: 'Berlin base' });
    await a.locator('.preset-box button.danger').click();
    await dialog(a).getByRole('button', { name: 'Delete preset' }).click();
    await expect(a.locator('#presetSelect option')).toHaveText(['– no presets yet –']);
    expect((await stack.api('presets')).data).toEqual([]);
});

test('loading a preset during a game changes the map for every player', async ({ browser }) => {
    const a = await open(browser);
    await addLine(a, 'U2');
    await expect(lineEntry(a, 'U2')).toContainText('29 stations');
    await a.getByRole('button', { name: /Save current map as preset/ }).click();
    await dialog(a).locator('input[name="name"]').fill('With U2');
    await dialog(a).getByRole('button', { name: 'Save preset' }).click();
    await expect(a.locator('.dlg')).toHaveCount(0);
    await a.evaluate(() => clearAllBusRoutes());

    await startGame(a, 'G', 'pw');
    const b = await open(browser, { wait: 'gate' });
    await joinGame(b, 'pw');
    await ready(b);
    await expect(b.locator('#busRouteList .radius-item')).toHaveCount(0);

    await a.locator('#presetSelect').selectOption({ label: 'With U2' });
    await a.getByRole('button', { name: 'Load', exact: true }).click();
    await expect(dialog(a)).toContainText('for everyone in the game');
    await dialog(a).getByRole('button', { name: 'Load', exact: true }).click();
    await expect(lineEntry(b, 'U2')).toContainText('29 stations');
});

// ── Everything in the map state survives a round trip ─────────────────────────
test('every kind of map content is restored from the saved state', async ({ browser }) => {
    const full = {
        city: 'Berlin',
        layers: ['hospitals', 'plz'],
        bnd: ['admin2'],
        gz: [
            'o:R62422',
            'c:52.40000,13.10000,2,Dorf',
            'd:52.50000,13.30000;52.50000,13.40000;52.55000,13.35000',
        ],
        route: ['U2', 'U8'],
        r: ['52.50000,13.40000,2', '52.51000,13.41000,1,3,i'],
        rq: ['52.52000,13.42000,1.5,y', '52.53000,13.43000,2,n'],
        tent: ['museum,15,km,52.50000,13.40000,0'],
    };
    const page = await open(browser);
    await page.evaluate((s) => applyState(normaliseState(s)), full);
    await ready(page);

    const sorted = (s) =>
        Object.fromEntries(
            Object.entries(s).map(([k, v]) => [k, Array.isArray(v) ? [...v].sort() : v]),
        );
    expect(sorted(await state(page))).toEqual(sorted({ v: 1, ...full }));
    await expect(page.locator('#gzList .radius-item')).toHaveCount(3);
    await expect(page.locator('#gzList')).toContainText('Berlin');
    await expect(page.locator('#radiusList .radius-item')).toHaveCount(2);
    await expect(page.locator('#rqCards .tent-card')).toHaveCount(2);
    await expect(page.locator('#tentacleCards .tent-card')).toHaveCount(1);
    await expect(page.locator('#lyr-hospitals')).toBeChecked();
    await expect(page.locator('#bnd-plz')).toHaveClass(/active/);
    await expect(page.locator('#bnd-admin2')).toHaveClass(/active/);

    // Reload: the same state comes back from localStorage, byte for byte
    await expect
        .poll(() =>
            page.evaluate(() => JSON.parse(localStorage.getItem('hs.localState'))?.gz.length),
        )
        .toBe(3);
    await page.reload();
    await ready(page);
    expect(sorted(await state(page))).toEqual(sorted({ v: 1, ...full }));

    // The share link carries it too and opens as a local map elsewhere
    const link = await page.evaluate(() => buildPermalink());
    const other = await open(browser, { url: link.slice(link.indexOf('?')) });
    expect(sorted(await state(other))).toEqual(sorted({ v: 1, ...full }));
});

// ── Without the server (GitHub Pages, runserver.py) ───────────────────────────
test('on a plain static host the app still works, without the game features', async ({
    browser,
}) => {
    const host = await startStaticHost();
    const device = await newDevice(browser, host.url, { directOverpass: true });
    devices.push(device);
    const { page } = device;
    try {
        await page.goto(host.url + '/');
        await ready(page);
        await expect(page.locator('#gameSection')).toBeHidden();
        expect(await page.evaluate(() => serverAvailable)).toBe(false);

        await addLine(page, 'U2');
        await expect(lineEntry(page, 'U2')).toContainText('29 stations');
        await expect(stopDots(page)).toHaveCount(29);
        expect(device.direct.overpass).toBeGreaterThan(0);

        await page.reload();
        await ready(page);
        await expect(lineEntry(page, 'U2')).toContainText('29 stations');

        // The list of rail lines would hit the public Overpass servers here,
        // so it is only fetched once somebody opens the section
        const before = device.direct.catalog;
        await chooseCity(page, 'Berlin');
        await expect(page.locator('#status')).toContainText('Berlin');
        expect(device.direct.catalog).toBe(before);
        await openSection(page, 'sec_busroutes');
        await expect(lineGroup(page, 'subway').locator('input[data-ref]')).toHaveCount(2);
        await expect(lineTick(page, 'U2')).toBeChecked();
        expect(device.direct.catalog).toBe(before + 1);
    } finally {
        await host.close();
    }
});
