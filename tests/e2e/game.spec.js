'use strict';

// Browser tests of the game itself: starting, joining, syncing between
// devices, the lobby the hiders see, resetting – and the stations on the map.

const fs = require('node:fs');
const path = require('node:path');
const {
    test,
    expect,
    useStack,
    theStack,
    open,
    ready,
    reload,
    tab,
    mode,
    dialog,
    state,
    status,
    records,
    lineEntry,
    createMap,
    savedMaps,
    NETWORK_MAP,
    STATIONS,
    startGame,
    joinGame,
    synced,
    serverState,
    hud,
    expectCandidates,
    pin,
    ask,
    answer,
    expectStopDots,
    pixel,
    screenPoint,
    clickMap,
    showOnMap,
    popup,
    line,
} = require('./helpers');

useStack();
const stack = new Proxy({}, { get: (_, key) => theStack()[key] });

// The transit lines of a game are a folded card on the Game page
async function openLines(page) {
    await tab(page, 'game');
    await page.evaluate(() => (document.getElementById('linesDetails').open = true));
}
const chip = (page) => page.locator('#chipStations');

// ══ Starting and joining ══════════════════════════════════════════════════════
test('start a game on a saved map, join from a second phone with the password, questions sync both ways', async ({
    browser,
}) => {
    await createMap('Netz', NETWORK_MAP);
    const a = await open(browser, { phone: true });
    // With a saved map a first visit lands in play mode, on the Game page
    expect(await mode(a)).toBe('play');
    await expect(a.locator('#gamePanel')).toContainText('No game is running');
    await startGame(a, 'Berlin Test', 'hunter2');

    // A game starts on the map itself: the stations that are left, the round's
    // clock, and the button that asks a question
    await expect(a.locator('body')).not.toHaveClass(/sheet-open/);
    await expect(chip(a)).toHaveText('🚉 9 / 9');
    await expect(a.locator('#chipClock')).toContainText('Round');
    await expect(hud(a).getByRole('button', { name: 'Ask a question' })).toBeVisible();
    await expect(status(a)).toHaveText('Game “Berlin Test” started');

    // The map of a game is not edited here: no map maker page, no line input
    await expect(a.locator('#tabbar [data-tab="setup"]')).toBeHidden();
    await openLines(a);
    await expect(lineEntry(a, 'T1')).toContainText('5 stations');
    for (const hidden of ['#busRouteInput', '#routeCatalog']) {
        await expect(a.locator(hidden)).toBeHidden();
    }
    await expect(lineEntry(a, 'T1').locator('[data-act="remove"]')).toBeHidden();

    // The server knows the game by name but gives its state only to players
    expect((await stack.api('status')).data.game.name).toBe('Berlin Test');
    expect((await stack.api('game/state')).status).toBe(401);

    // Second device: password prompt, wrong password is refused
    const b = await open(browser, { wait: 'gate', phone: true });
    await expect(dialog(b)).toContainText('Berlin Test');
    await joinGame(b, 'wrong');
    await expect(dialog(b).locator('.dlg-error')).toHaveText('Wrong password.');
    await joinGame(b, 'hunter2');
    await ready(b);
    await expect(chip(b)).toHaveText('🚉 9 / 9');

    // A asks "are you within 3 miles of Mitte?" → B has it on the map, waiting
    await tab(a, 'map');
    await pin(a, STATIONS.Mitte, 'Mitte');
    await ask(a, 'radar:3');
    await expect(hud(b).locator('.hud-title')).toContainText('Radar: 3 mi');
    await expect(hud(b).locator('.timer')).toHaveText(/^[45]:\d\d$/);
    await expect(b.locator('#tabBadgeQ')).toHaveText('●');
    // … one question at a time: nothing else can be asked meanwhile
    await expect(hud(b).getByRole('button', { name: 'Ask a question' })).toHaveCount(0);

    // B taps the answer → both know what is left
    await answer(b, 'yes');
    for (const page of [a, b]) {
        await expectCandidates(page, ['Mitte']);
        await expect(chip(page)).toHaveText('🚉 1 / 9');
        await expect(hud(page).getByRole('button', { name: 'Ask a question' })).toBeVisible();
        await expect(page.locator('#tabBadgeQ')).toHaveText('');
    }
    await expect(status(b)).toHaveText('8 stations ruled out · 1 left');

    // B reloads: no password prompt again, the game comes from the server
    await synced(b);
    await reload(b);
    await expect(chip(b)).toHaveText('🚉 1 / 9');
    await tab(b, 'questions');
    await expect(b.locator('#qLog .log-row')).toHaveCount(1);
    await expect(b.locator('#qLog .log-row')).toContainText('Radar: 3 mi');
    await expect(b.locator('#qLog .log-row')).toContainText('Yes');
    await expect(b.locator('#qLog .log-row')).toContainText('ruled out 8');

    // Each line was fetched from Overpass exactly once for both devices
    expect(stack.mock.routeCalls('T1')).toBe(1);
    expect(stack.mock.routeCalls('T2')).toBe(1);
});

test('simultaneous edits on two devices are merged, nothing is lost', async ({ browser }) => {
    await createMap('Netz', NETWORK_MAP);
    const a = await open(browser, { phone: true });
    await startGame(a, 'Merge', 'pw');
    const b = await open(browser, { wait: 'gate', phone: true });
    await joinGame(b, 'pw');
    await ready(b);
    await expect.poll(() => b.evaluate(() => stationList.length)).toBe(9);

    // At the same moment: A notes an answered question and blocks one, B
    // notes another question and rules a station out by hand
    const note = (id, key, lat) => (page) =>
        page.evaluate(
            ([id, k, lat]) => {
                qPut({ id, k, at: [lat, 13.4], t0: Date.now() - 1000, t1: Date.now(), a: 'no' });
            },
            [id, key, lat],
        );
    await Promise.all([
        note('aaaa', 'radar:1', 52.5)(a),
        note('bbbb', 'radar:0.5', 52.6)(b),
        a.evaluate(() => qSetBan('photos:tree', true)),
        b.evaluate(() =>
            qSetOut(
                stationList.find((s) => s.name === 'Westend'),
                true,
            ),
        ),
    ]);

    for (const page of [a, b]) {
        await expect
            .poll(async () =>
                records(await state(page), 'q')
                    .map((r) => r.id)
                    .sort(),
            )
            .toEqual(['aaaa', 'bbbb']);
        await synced(page);
    }
    const sa = await state(a);
    const sb = await state(b);
    expect(sa.out).toEqual(['52.50000,13.20000']);
    expect(sa.ban).toEqual(['photos:tree']);
    expect(sb.out).toEqual(sa.out);
    expect(sb.ban).toEqual(sa.ban);
    expect([...sb.q].sort()).toEqual([...sa.q].sort());
    // Nordbahnhof and Mitte are within a mile of where the questions were
    // asked ("no"), Westend went by hand
    for (const page of [a, b]) {
        await expectCandidates(page, [
            'Gesundbrunnen',
            'Lichtenrade',
            'Marzahn',
            'Ostbahnhof',
            'Tempelhof',
            'Zoo',
        ]);
    }

    // … and that is what the server holds
    const server = await serverState(a);
    expect([...server.q].sort()).toEqual([...sa.q].sort());
    expect(server.out).toEqual(sa.out);
    expect(server.ban).toEqual(sa.ban);
});

test('only one game at a time', async ({ browser }) => {
    await createMap('Berlin');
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

test('a line that cannot be loaded stays part of the game for everyone and can be retried', async ({
    browser,
}) => {
    await createMap('Berlin', { route: ['U2', 'U8'] });
    stack.mock.failRefs.add('U8');
    const a = await open(browser);
    await startGame(a, 'Wackelig', 'pw');

    await expect(status(a)).toHaveText(
        'Line U8 could not be loaded – retry with ↻ under Transit lines',
    );
    await tab(a, 'game');
    // … and the folded card of the lines has opened to show it
    await expect(lineEntry(a, 'U8')).toBeVisible();
    await expect(lineEntry(a, 'U2')).toContainText('29 stations');
    await expect(lineEntry(a, 'U8')).toHaveClass(/route-failed/);
    expect((await line(a, 'U8')).retries).toBe(3);
    // Not dropped from the game – a hiccup must never delete a line for everyone
    expect((await state(a)).route.sort()).toEqual(['U2', 'U8']);
    expect((await serverState(a)).route.sort()).toEqual(['U2', 'U8']);

    stack.mock.failRefs.delete('U8');
    await lineEntry(a, 'U8').locator('[data-act="retry"]').click();
    await expect(lineEntry(a, 'U8')).toContainText('3 stations');
    await expectStopDots(a, 32);
});

test('the map of a running game can be changed; questions stay', async ({ browser }) => {
    await createMap('Eins', NETWORK_MAP);
    await createMap('Zwei', { route: ['T1'], size: 'L' });
    const a = await open(browser);

    // The suggested game name follows the chosen map until it is edited
    await a.getByRole('button', { name: /Start a game/ }).click();
    const name = dialog(a).locator('input[name="name"]');
    await expect(name).toHaveValue(/^Eins \d{4}-\d\d-\d\d$/);
    await dialog(a).locator('select[name="map"]').selectOption({ label: 'Zwei' });
    await expect(name).toHaveValue(/^Zwei \d{4}-\d\d-\d\d$/);
    await dialog(a).locator('select[name="map"]').selectOption({ label: 'Eins' });
    await expect(name).toHaveValue(/^Eins \d{4}-\d\d-\d\d$/);
    await dialog(a).getByRole('button', { name: 'Cancel' }).click();

    await startGame(a, 'Wechsel', 'pw', { map: 'Eins' });
    const b = await open(browser, { wait: 'gate' });
    await joinGame(b, 'pw');
    await ready(b);
    await expect(chip(b)).toHaveText('🚉 9 / 9');
    await pin(a, STATIONS.Mitte);
    await ask(a, 'radar:3');
    await answer(a, 'no');
    await expect(chip(b)).toHaveText('🚉 8 / 9');

    await tab(a, 'game');
    await a.getByRole('button', { name: 'Change map …' }).click();
    await expect(dialog(a)).toContainText('All questions and answers stay');
    await dialog(a).locator('select[name="map"]').selectOption({ label: 'Zwei' });
    await dialog(a).getByRole('button', { name: 'Use this map' }).click();
    await expect(status(a)).toHaveText('The game now uses the map “Zwei”');

    for (const page of [a, b]) {
        // one line, without its station at Mitte – the answer still counts
        await expect(chip(page)).toHaveText('🚉 4 / 5');
        const s = await state(page);
        expect(s).toMatchObject({ route: ['T1'], size: 'L', gz: [] });
        expect(records(s, 'q')).toMatchObject([{ k: 'radar:3', a: 'no' }]);
        await tab(page, 'game');
        await expect(page.locator('#mapFacts')).toContainText('Large game');
    }
    // The saved maps themselves are untouched by a game
    expect((await savedMaps()).map((m) => m.name)).toEqual(['Eins', 'Zwei']);
});

// ── Reset without the password ────────────────────────────────────────────────
test('anyone can reset the game by typing its name; the saved maps stay', async ({ browser }) => {
    await createMap('Berlin', { route: ['U2'] });
    const a = await open(browser);
    await startGame(a, 'Berlin Finale', 'secret');
    await expect(chip(a)).toHaveText('🚉 29 / 29');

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
    await expect(c.locator('#gamePanel')).toContainText('No game is running');
    expect((await stack.api('status')).data.game).toBeNull();
    // The map of the game is gone with it
    expect(await state(c)).toMatchObject({ city: '', route: [] });
    await expectStopDots(c, 0);

    // The player is told and is back in the lobby
    await expect(dialog(a)).toContainText('The game was reset');
    await dialog(a).getByRole('button', { name: 'OK' }).click();
    await expect(a.locator('#gamePanel')).toContainText('No game is running');
    await expect(a.locator('#gamePanel')).toBeVisible();
    await expect(hud(a)).toBeHidden();
    expect(await state(a)).toMatchObject({ city: '', route: [] });
    expect(await a.evaluate(() => apiToken())).toBeNull();

    // The old game is archived on disk, not destroyed
    const archived = fs.readdirSync(path.join(stack.dataDir, 'archive'));
    expect(archived).toHaveLength(1);

    // The map is still there, and a new game can be started on it right away
    expect((await savedMaps()).map((m) => m.name)).toEqual(['Berlin']);
    await startGame(a, 'Rematch', 'secret2');
    expect((await stack.api('status')).data.game.name).toBe('Rematch');
    await expect(chip(a)).toHaveText('🚉 29 / 29');
});

test('the server refuses a reset whose confirmation text is wrong', async ({ browser }) => {
    await createMap('Berlin');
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

// ══ The lobby: what the hiders see ════════════════════════════════════════════
test('hiders see the map of the running game without the password, but nothing the seekers found out', async ({
    browser,
}) => {
    const zone = 'c:52.50000,13.40000,3,Mitte';
    await createMap('Berlin', { route: ['U2'], gz: [zone], size: 'L' });
    await createMap('Anders', { route: ['U8'] });
    const a = await open(browser, { phone: true });
    await startGame(a, 'Private', 'pw', { map: 'Berlin' });
    // A question is asked and answered, a station ruled out, a curse noted
    await pin(a, [52.51234, 13.41234]);
    await ask(a, 'radar:1');
    await answer(a, 'no');
    await a.evaluate(() => {
        qSetOut(stationList[0], true);
        qSetBan('photos:tree', true);
    });
    await synced(a);
    const version = (await stack.api('status')).data.game.version;
    expect(version).toBeGreaterThan(1);

    // A hider opens the page: asked once whether they are seeking – they are not
    const c = await open(browser, { wait: 'gate', phone: true });
    await expect(dialog(c)).toContainText('Hiding? You need no password');
    await dialog(c).getByRole('button', { name: 'Just view the map' }).click();
    await ready(c);
    await expect(c.locator('#gamePanel')).toContainText('Game Private is running');
    await expect(c.locator('#gamePanel')).toContainText('without the questions');
    // … and what kind of game it is
    await expect(c.locator('#mapFacts')).toContainText('Large game');
    await expect(c.locator('#mapFacts')).toContainText('Hiding zone: ½ mi (805 m)');

    // The map is there: city, play area, line, stations – and nothing else
    await expect.poll(() => c.evaluate(() => busRoutesDrawn().length)).toBe(1);
    expect(await state(c)).toEqual({
        v: 1,
        city: 'Berlin',
        size: 'L',
        gz: [zone],
        route: ['U2'],
        adm: [],
        q: [],
        out: [],
        ban: [],
        rd: [],
        px: [],
        pa: [],
        res: [],
    });
    expect(await c.evaluate(() => gameZoneActive())).toBe(true);

    // The hider checks their station: is it in the play area, where exactly,
    // and how big is its hiding zone?
    await tab(c, 'map');
    for (const [name, verdict] of [
        ['Alexanderplatz', '✓ Inside the play area'],
        ['Ruhleben', '✗ Outside the play area'],
    ]) {
        const place = await c.evaluate((n) => {
            const stop = Object.values(busRouteItems)[0].stops.find((s) => s.name === n);
            map.setView([stop.lat, stop.lng], 14, { animate: false });
            return [stop.lat, stop.lng];
        }, name);
        await clickMap(c, place);
        await expect(popup(c).locator('.popup-name')).toContainText(name);
        await expect(popup(c).locator('.popup-zone')).toHaveText(verdict);
        await expect(popup(c).locator('.popup-coords')).toContainText(
            `${place[0].toFixed(5)}, ${place[1].toFixed(5)}`,
        );
        await expect(popup(c).getByRole('button', { name: 'Copy' })).toBeVisible();
        // (nothing of the seekers: no verdict, nothing to rule out)
        await expect(popup(c).locator('button[data-act]')).toHaveCount(0);
        await expect(popup(c).locator('.popup-verdict')).toHaveCount(0);
    }
    await expect(popup(c).locator('.popup-note')).toHaveCount(0); // not a station of the game
    // The stations of the game can also be looked up by name
    await tab(c, 'stations');
    await c.fill('#stSearch', 'alex');
    await expect(c.locator('#stList .st-row')).toHaveCount(1);
    await c.locator('#stList .st-row').click();
    await expect(popup(c).locator('.popup-name')).toContainText('Alexanderplatz');
    await expect(popup(c).locator('.popup-note')).toContainText('hiding zone (805 m)');
    // … to look at, not to change, and without the tools of the seekers
    for (const hidden of [
        '#tabbar [data-tab="questions"]',
        '#tabbar [data-tab="setup"]',
        '#hud',
        '#chipStations',
        '#chipClock',
    ]) {
        await expect(c.locator(hidden)).toBeHidden();
    }
    expect(await c.evaluate(() => ({ token: apiToken(), inGame: inGame() }))).toEqual({
        token: null,
        inGame: false,
    });

    // The server hands out nothing else without the password
    expect((await stack.api('game/state')).status).toBe(401);
    const shown = (await stack.api('game/map')).data;
    expect(shown).toMatchObject({ name: 'Private', mapVersion: 1 });
    expect(Object.keys(shown.map).sort()).toEqual(['adm', 'city', 'gz', 'route', 'size', 'v']);
    expect(JSON.stringify(shown)).not.toContain('52.51234');
    expect(JSON.stringify(shown)).not.toContain('photos');

    // What a hider looks at stays on their device
    await tab(c, 'more');
    await c.locator('#placeList .place-kind').nth(8).locator('.switch').click();
    await c.waitForTimeout(700);
    expect((await stack.api('status')).data.game.version).toBe(version);

    // A reload keeps the map and does not ask again
    await reload(c);
    await expect.poll(() => c.evaluate(() => busRoutesDrawn().length)).toBe(1);
    await expect(c.locator('.dlg')).toHaveCount(0);

    // The seekers put the game on another map: the lobby follows
    await tab(a, 'game');
    await a.getByRole('button', { name: 'Change map …' }).click();
    await dialog(a).locator('select[name="map"]').selectOption({ label: 'Anders' });
    await dialog(a).getByRole('button', { name: 'Use this map' }).click();
    await expect(status(a)).toHaveText('The game now uses the map “Anders”');
    await expect.poll(async () => (await stack.api('status')).data.game.mapVersion).toBe(2);
    await c.evaluate(() => gameWatchStatus());
    await expect.poll(async () => (await state(c)).route).toEqual(['U8']);
    expect(await state(c)).toMatchObject({ route: ['U8'], gz: [], size: 'M', q: [] });

    // With the password the same device joins – and sees the questions
    await tab(c, 'game');
    await c.getByRole('button', { name: 'Join as seeker …' }).click();
    await joinGame(c, 'pw');
    await ready(c);
    await expect(c.locator('#tabbar [data-tab="questions"]')).toBeVisible();
    await expect(chip(c)).toBeVisible();
    const joined = await state(c);
    expect(records(joined, 'q')).toMatchObject([{ k: 'radar:1', at: [52.51234, 13.41234] }]);
    expect(joined.ban).toEqual(['photos:tree']);

    // Leave: back to the lobby and its map, without a password prompt
    await tab(c, 'game');
    await c.getByRole('button', { name: 'Leave' }).click();
    await expect(c.locator('#gamePanel')).toContainText('Game Private is running');
    await expect(status(c)).toHaveText('Left the game “Private” on this device');
    await expect(c.locator('.dlg')).toHaveCount(0);
    expect(await state(c)).toMatchObject({ route: ['U8'], q: [], ban: [] });
    expect(await c.evaluate(() => apiToken())).toBeNull();

    // The game goes on for the others
    expect((await stack.api('status')).data.game.name).toBe('Private');
    expect(records(await state(a), 'q')).toHaveLength(1);
});

// ══ Stations on the map ═══════════════════════════════════════════════════════
const KIEZ_VIEW = [
    [52.476, 13.396],
    [52.504, 13.424],
];
const showKiez = (page) =>
    page.evaluate((box) => void map.fitBounds(box, { animate: false }), KIEZ_VIEW);

test('a station shows its lines, whether it is in the play area and coordinates to copy; in a game it can be ruled out or be where the seekers are', async ({
    browser,
}) => {
    // Two lines with the same three stations; the play area is a circle of
    // 2 km around the first of them – it holds the second station, too
    await createMap('Kiez', { route: ['U8', 'S1'], gz: ['c:52.50000,13.40000,2,Kiez'] });
    const page = await open(browser);
    await startGame(page, 'Stationen', 'pw');
    const b = await open(browser, { wait: 'gate' });
    await joinGame(b, 'pw');
    await ready(b);
    await expect(chip(page)).toHaveText('🚉 2 / 2');
    await showKiez(page);
    await expectStopDots(page, 6);

    // The mouse pointer turns into a hand and the station says its name
    const nord = await screenPoint(page, [52.5, 13.4]);
    await page.mouse.move(nord.x + 3, nord.y - 2);
    await expect(page.locator('#map')).toHaveClass(/hs-route-hover/);
    await expect(page.locator('.leaflet-tooltip')).toHaveText('U8 Nord');

    // A click that is a little off still means the station
    await page.mouse.click(nord.x + 3, nord.y - 2);
    await expect(popup(page).locator('.popup-name')).toContainText('U8 Nord');
    await expect(popup(page).locator('.popup-line')).toHaveText(['U8', 'S1']);
    await expect(popup(page).locator('.popup-zone')).toHaveText('✓ Inside the play area');
    await expect(popup(page).locator('.popup-verdict')).toHaveText('Still possible');
    await expect(popup(page).locator('.popup-note')).toContainText('hiding zone (402 m)');
    await expect(popup(page).locator('.popup-coords')).toContainText('52.50000, 13.40000');
    // … and its hiding zone is drawn around it
    expect(await page.evaluate(() => stationSelected?.name)).toBe('U8 Nord');

    // Copy puts the coordinates on the clipboard; the popup stays
    await popup(page).getByRole('button', { name: 'Copy' }).click();
    await expect(status(page)).toHaveText('Copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('52.50000, 13.40000');
    await expect(popup(page)).toBeVisible();

    // "Rule out": the seekers know the hider is not here – for everyone
    await popup(page).getByRole('button', { name: 'Rule out' }).click();
    await expect(popup(page).locator('.popup-verdict')).toHaveText('Ruled out by hand');
    await expect(chip(page)).toHaveText('🚉 1 / 2');
    await expect(chip(b)).toHaveText('🚉 1 / 2');
    expect((await state(page)).out).toEqual(['52.50000,13.40000']);
    // … and "Put back" takes it back
    await popup(page).getByRole('button', { name: 'Put back' }).click();
    await expect(popup(page).locator('.popup-verdict')).toHaveText('Still possible');
    await expect(chip(b)).toHaveText('🚉 2 / 2');
    expect((await state(page)).out).toEqual([]);

    // "We are here": the next question is asked from exactly this station
    await popup(page).getByRole('button', { name: 'We are here' }).click();
    await expect(page.locator('.leaflet-popup')).toHaveCount(0);
    expect(await page.evaluate(() => qPosition())).toMatchObject({
        lat: 52.5,
        lng: 13.4,
        src: 'pin',
        label: 'U8 Nord',
    });

    // A station outside the play area says so, and is not a station of the
    // game; one without a name is a "Stop"
    await clickMap(page, [52.48, 13.42]);
    await expect(popup(page).locator('.popup-name')).toContainText('Stop');
    await expect(popup(page).locator('.popup-zone')).toHaveText('✗ Outside the play area');
    await expect(popup(page).locator('.popup-coords')).toContainText('52.48000, 13.42000');
    await expect(popup(page).locator('button[data-act]')).toHaveCount(0);

    // Beside the lines the map is the map: no hand, and a click closes the popup
    const beside = await screenPoint(page, [52.5, 13.42]);
    await page.mouse.move(beside.x, beside.y);
    await expect(page.locator('#map')).not.toHaveClass(/hs-route-hover/);
    await page.mouse.click(beside.x, beside.y);
    await expect(page.locator('.leaflet-popup')).toHaveCount(0);

    // Between two stations it is the line that answers
    const between = await screenPoint(page, [52.485, 13.415]);
    await page.mouse.move(between.x, between.y);
    await expect(page.locator('#map')).toHaveClass(/hs-route-hover/);
    await expect(page.locator('.leaflet-tooltip')).toHaveCount(0);
    await page.mouse.click(between.x, between.y);
    await expect(popup(page).locator('.popup-name')).toContainText('Line S1');
    await expect(popup(page)).toContainText('S1: Nord => Süd');
    await expect(popup(page).locator('.popup-coords')).toHaveCount(0);
    await page.mouse.click(beside.x, beside.y);
    await expect(page.locator('.leaflet-popup')).toHaveCount(0);

    // Dragging the map with the pointer on a station moves the map – no popup
    const before = await page.evaluate(() => map.getCenter().lng);
    const grab = await screenPoint(page, [52.5, 13.4]);
    await page.mouse.move(grab.x, grab.y);
    await page.mouse.down();
    await page.mouse.move(grab.x + 90, grab.y + 40, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => map.getCenter().lng)).toBeLessThan(before);
    await expect(page.locator('.leaflet-popup')).toHaveCount(0);

    // With the station dots switched off, the line is what is clicked there
    // (the seekers' own pin is put away first: it is painted on that station)
    await page.evaluate(() => {
        qPin = null;
        qPositionChanged(true);
    });
    await tab(page, 'more');
    await page.uncheck('#routeStopsToggle');
    await expectStopDots(page, 0);
    await clickMap(page, [52.5, 13.4]);
    await expect(popup(page).locator('.popup-name')).toContainText('Line S1');
});

test("a station's popup is put away without losing its hiding zone: the first tap beside it closes the popup, the second lets go of the station", async ({
    browser,
}) => {
    await createMap('Kiez', { route: ['U8', 'S1'], gz: ['c:52.50000,13.40000,2,Kiez'] });
    const page = await open(browser, { phone: true });
    await startGame(page, 'Zonen', 'pw');
    await expect(chip(page)).toHaveText('🚉 2 / 2');
    await showKiez(page);
    await expectStopDots(page, 6);

    const NORD = [52.5, 13.4];
    const NEXT = [52.49, 13.41];
    // A place beside a station: clear of its popup (which opens above it),
    // of the lines and of the other station
    const beside = ([lat, lng]) => [lat - 0.003, lng - 0.003];
    const BESIDE = beside(NORD);
    // One tap at a time: two in a row would be a double tap, which zooms.
    // And the map has come to rest – a popup that opens moves it into view.
    await page.evaluate(() => void map.doubleClickZoom.disable());
    const tap = async (place) => {
        await expect
            .poll(() => page.evaluate(() => !map._animatingZoom && !map._panAnim?._inProgress))
            .toBe(true);
        const at = await screenPoint(page, place);
        await page.touchscreen.tap(at.x, at.y);
    };
    const selected = () =>
        page.evaluate(() => stationSelected && [stationSelected.lat, stationSelected.lng]);
    // The hiding zone is a tinted disc: looked at 200 m east of the station
    const zoneAt = (station) =>
        expect.poll(async () => {
            const [, , , alpha] = await pixel(page, 'topCanvas', [station[0], station[1] + 0.003]);
            return alpha > 0;
        });
    const popupBox = page.locator('.leaflet-popup');

    // A tap on the station: its popup, and its hiding zone around it
    await tap(NORD);
    await expect(popup(page).locator('.popup-name')).toContainText('U8 Nord');
    expect(await selected()).toEqual(NORD);
    await zoneAt(NORD).toBe(true);

    // The popup covers a good part of the zone. The first tap beside it puts
    // the popup away – the zone stays to be looked at
    await tap(BESIDE);
    await expect(popupBox).toHaveCount(0);
    expect(await selected()).toEqual(NORD);
    await zoneAt(NORD).toBe(true);
    // … however the map is moved meanwhile
    await page.evaluate(() => map.panBy([40, 30], { animate: false }));
    await zoneAt(NORD).toBe(true);
    // … and the second one lets go of the station
    await tap(BESIDE);
    expect(await selected()).toBe(null);
    await zoneAt(NORD).toBe(false);
    // (a third changes nothing)
    await tap(BESIDE);
    expect(await selected()).toBe(null);

    // The ✕ of the popup is the first step just the same
    await tap(NORD);
    await expect(popupBox).toHaveCount(1);
    await page.locator('.leaflet-popup-close-button').click();
    await expect(popupBox).toHaveCount(0);
    expect(await selected()).toEqual(NORD);
    await zoneAt(NORD).toBe(true);
    // A tap on the station that is still picked brings its popup back …
    await tap(NORD);
    await expect(popup(page).locator('.popup-name')).toContainText('U8 Nord');
    await tap(BESIDE);
    await expect(popupBox).toHaveCount(0);
    await zoneAt(NORD).toBe(true);
    // … and one on another station moves on to that one
    await tap(NEXT);
    await expect(popupBox).toHaveCount(1);
    expect(await selected()).toEqual(NEXT);
    await zoneAt(NEXT).toBe(true);
    await zoneAt(NORD).toBe(false);
    await tap(beside(NEXT));
    await expect(popupBox).toHaveCount(0);
    expect(await selected()).toEqual(NEXT);
    await tap(beside(NEXT));
    expect(await selected()).toBe(null);
    await zoneAt(NEXT).toBe(false);

    // "We are here" is done with the station at once
    await tap(NORD);
    await popup(page).getByRole('button', { name: 'We are here' }).click();
    await expect(popupBox).toHaveCount(0);
    expect(await selected()).toBe(null);

    // From the list of stations: the same two steps
    await tab(page, 'stations');
    await page.locator('#stList .st-row').first().click();
    await expect(page.locator('body')).not.toHaveClass(/sheet-open/);
    await expect(popupBox).toHaveCount(1);
    const shown = await selected();
    expect(shown).not.toBe(null);
    await tap(beside(shown));
    await expect(popupBox).toHaveCount(0);
    expect(await selected()).toEqual(shown);
    await tap(beside(shown));
    expect(await selected()).toBe(null);
});

test('the Stations page lists what is still possible, what is ruled out and why', async ({
    browser,
}) => {
    await createMap('Netz', NETWORK_MAP);
    const page = await open(browser, { phone: true });
    await startGame(page, 'Liste', 'pw');
    await expect(chip(page)).toHaveText('🚉 9 / 9');
    await pin(page, STATIONS.Mitte, 'Mitte');
    await ask(page, 'radar:5');
    await answer(page, 'yes');
    // 5 miles around Mitte: the four neighbours stay, the ends of the lines go
    await expectCandidates(page, ['Gesundbrunnen', 'Mitte', 'Ostbahnhof', 'Tempelhof', 'Zoo']);

    // The chip on the map opens the page
    await chip(page).click();
    await expect(page.locator('#stSummary')).toContainText('5 of 9 stations still possible');
    await expect(page.locator('#stList .st-row')).toHaveCount(5);
    await expect(page.locator('#stList .st-row').first()).toContainText('Gesundbrunnen');
    await expect(page.locator('#stList .st-row').first()).toContainText('T2');

    await page.click('#stFilter [data-filter="out"]');
    await expect(page.locator('#stList .st-row')).toHaveCount(4);
    await expect(page.locator('#stList .st-row').first()).toContainText('Lichtenrade');
    await expect(page.locator('#stList .st-row').first()).toContainText(
        'Ruled out by question 1 – Radar: 5 mi',
    );
    await page.click('#stFilter [data-filter="all"]');
    await expect(page.locator('#stList .st-row')).toHaveCount(9);
    // Search by name, or by line
    await page.fill('#stSearch', 't1');
    await expect(page.locator('#stList .st-row')).toHaveCount(5);
    await page.fill('#stSearch', 'bahnhof');
    await expect(page.locator('#stList .st-row')).toHaveText([/Nordbahnhof/, /Ostbahnhof/]);

    // A tap goes to the station on the map, with its popup
    await page.locator('#stList .st-row').first().click();
    await expect(page.locator('body')).not.toHaveClass(/sheet-open/);
    await expect(popup(page).locator('.popup-name')).toContainText('Nordbahnhof');
    await expect(popup(page).locator('.popup-verdict')).toHaveText(
        'Ruled out by question 1 – Radar: 5 mi (8.05 km)',
    );
    // (what a question ruled out is not put back by hand)
    await expect(popup(page).getByRole('button', { name: 'Put back' })).toHaveCount(0);
    await expect(popup(page).getByRole('button', { name: 'Rule out' })).toHaveCount(0);
    // Ruled out stations are small grey dots on the map
    await showOnMap(page, STATIONS.Mitte, 11);
    expect(await page.evaluate(() => stationList.filter((s) => s.out).length)).toBe(4);
});
