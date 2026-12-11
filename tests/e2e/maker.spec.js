'use strict';

// Browser tests of the map maker: building a map, the list of rail lines,
// saving, the data a game needs, and what the map shows.

const {
    test,
    expect,
    useStack,
    theStack,
    newDevice,
    devicesOf,
    open,
    ready,
    reload,
    tab,
    switchMode,
    mode,
    dialog,
    state,
    status,
    chooseCity,
    addLine,
    saveMap,
    pickMap,
    prefetchBox,
    lineEntry,
    createMap,
    savedMaps,
    savedMap,
    startGame,
    pin,
    ask,
    answer,
    expectCandidates,
    pixel,
    expectPixel,
    expectShaded,
    expectClear,
    expectDot,
    expectOutline,
    expectStopDots,
    clickMap,
    showOnMap,
    popup,
    line,
    lineGroup,
    lineTick,
    lineChip,
} = require('./helpers');

useStack();
const stack = new Proxy({}, { get: (_, key) => theStack()[key] });
const draftRoute = (page) =>
    page.evaluate(() => JSON.parse(localStorage.getItem('hs.maker'))?.state.route);

// ══ Building a map ════════════════════════════════════════════════════════════
test('an empty server opens in the map maker; a line gets one dot per station; the unsaved map survives a reload', async ({
    browser,
}) => {
    const page = await open(browser);
    expect(await mode(page)).toBe('maker');
    await expect(page.locator('.page.active .mode-switch [data-mode="maker"]')).toHaveClass(
        /active/,
    );
    await expect(page.locator('#mapStatus')).toHaveText('New map – choose a city to begin');
    // Questions, the round and the station count belong to a game
    for (const hidden of ['#tabbar [data-tab="questions"]', '#tabbar [data-tab="game"]', '#hud']) {
        await expect(page.locator(hidden)).toBeHidden();
    }
    await expect(page.locator('#chipStations')).toBeHidden();

    await chooseCity(page, 'Berlin');
    await addLine(page, 'U2');
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expectStopDots(page, 29);
    // Dots are drawn in the line colour on a white fill, on top of the line
    const { color } = await line(page, 'U2');
    const alex = await page.evaluate(() => {
        const stop = Object.values(busRouteItems)[0].stops.find((s) =>
            /Alexanderplatz/.test(s.name),
        );
        return [stop.lat, stop.lng];
    });
    // (looked at a little closer: seen from far away, the ring of a dot is
    // thinner than the pixel the test reads)
    await page.evaluate(() => void map.setZoom(12, { animate: false }));
    await expectDot(page, alex, { fill: '#ffffff', ring: color });
    await expectPixel(page, 'baseCanvas', alex, [color, 0.85]);

    // A click on the station: its popup names the station and the line, and
    // how big its hiding zone is – nothing of a game
    await clickMap(page, alex);
    await expect(popup(page).locator('.popup-name')).toContainText('Alexanderplatz');
    await expect(popup(page).locator('.popup-line')).toHaveText(['U2']);
    await expect(popup(page).locator('.popup-note')).toContainText('hiding zone (402 m)');
    await expect(popup(page).locator('button[data-act]')).toHaveCount(0);

    // The Stations page lists what a hider can choose from
    await tab(page, 'stations');
    await expect(page.locator('#stSummary')).toContainText('29 stations on this map');
    await page.fill('#stSearch', 'alex');
    await expect(page.locator('#stList .st-row')).toHaveCount(1);
    await expect(page.locator('#stList .st-row')).toContainText('Alexanderplatz');
    await expect(page.locator('#stFilter')).toBeHidden();

    // Not saved: nothing on the server, but the draft is kept in this browser …
    await tab(page, 'setup');
    await expect(page.locator('#mapStatus')).toHaveText('New map – not saved yet');
    expect(await savedMaps()).toEqual([]);
    await expect.poll(() => draftRoute(page)).toEqual(['U2']);
    // … so it survives a reload, without asking Overpass again
    await reload(page);
    expect(await mode(page)).toBe('maker');
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expectStopDots(page, 29);
    await expect(page.locator('#mapStatus')).toHaveText('New map – not saved yet');
    expect(stack.mock.routeCalls('U2')).toBe(1);
});

test('station dots can be hidden and shown; removing the line removes them', async ({
    browser,
}) => {
    const page = await open(browser);
    await chooseCity(page, 'Berlin');
    await addLine(page, 'U2');
    await expectStopDots(page, 29);

    await tab(page, 'more');
    await page.uncheck('#routeStopsToggle');
    await expectStopDots(page, 0);
    // The choice is remembered on this device
    await expect.poll(() => draftRoute(page)).toEqual(['U2']);
    await reload(page);
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expectStopDots(page, 0);
    await tab(page, 'more');
    await expect(page.locator('#routeStopsToggle')).not.toBeChecked();

    await page.check('#routeStopsToggle');
    await expectStopDots(page, 29);

    await tab(page, 'setup');
    await lineEntry(page, 'U2').locator('[data-act="remove"]').click();
    await expectStopDots(page, 0);
    await expect(page.locator('#busRouteList .item')).toHaveCount(0);
});

test('an unknown line number is reported and not kept; the next line can be typed while one loads', async ({
    browser,
}) => {
    const page = await open(browser);
    await chooseCity(page, 'Berlin');
    await addLine(page, 'NOPE');
    await expect(status(page)).toHaveText('Line NOPE not found');
    await expect(page.locator('#busRouteList .item')).toHaveCount(0);
    expect((await state(page)).route).toEqual([]);

    // A slow line does not wipe what is typed next
    stack.mock.flags.delayMs = 400;
    await page.fill('#busRouteInput', 'T1');
    await page.press('#busRouteInput', 'Enter');
    await page.fill('#busRouteInput', 'T2');
    await expect(lineEntry(page, 'T1')).toContainText('5 stations');
    await expect(page.locator('#busRouteInput')).toHaveValue('T2');
});

// ── Pick list of all rail lines in the city ───────────────────────────────────
test('choosing a city lists its rail lines; ticking draws a line, unticking removes it', async ({
    browser,
}) => {
    const page = await open(browser);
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
    await lineChip(page, 'U2').click();
    await expect(lineTick(page, 'U2')).toBeChecked();
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expectStopDots(page, 29);
    await expect(lineGroup(page, 'subway').locator('.rc-count')).toHaveText('1 / 2');
    const { color } = await line(page, 'U2');
    expect(await lineChip(page, 'U2').evaluate((el) => el.style.getPropertyValue('--line'))).toBe(
        color,
    );

    // Untick → gone
    await lineChip(page, 'U2').click();
    await expect(page.locator('#busRouteList .item')).toHaveCount(0);
    await expectStopDots(page, 0);

    // "All" ticks the whole group
    const all = lineGroup(page, 'subway').locator('input[data-all]');
    await lineGroup(page, 'subway').locator('.rc-all').click();
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expect(lineEntry(page, 'U8')).toContainText('3 stations');
    await expect(lineTick(page, 'U2')).toBeChecked();
    await expect(lineTick(page, 'U8')).toBeChecked();
    await expect(lineGroup(page, 'subway').locator('.rc-count')).toHaveText('2 / 2');
    await expect(status(page)).toHaveText('2 lines loaded');

    // The list follows changes made elsewhere: ✕ in the list of drawn lines,
    // a line number typed into the field
    await lineEntry(page, 'U8').locator('[data-act="remove"]').click();
    await expect(lineTick(page, 'U8')).not.toBeChecked();
    await expect(all).not.toBeChecked();
    expect(await all.evaluate((el) => el.indeterminate)).toBe(true);
    await addLine(page, 'S1');
    await expect(lineTick(page, 'S1')).toBeChecked();

    // Reload: the ticks are back, and the list came from the server's cache
    await expect.poll(() => draftRoute(page)).toEqual(['U2', 'S1']);
    await reload(page);
    await expect(lineTick(page, 'U2')).toBeChecked();
    await expect(lineTick(page, 'S1')).toBeChecked();
    await expect(lineTick(page, 'U8')).not.toBeChecked();
    await expect(lineTick(page, 'M10')).not.toBeChecked();
    expect(stack.mock.catalogCalls()).toHaveLength(1);
});

test('the list of rail lines can be retried when it fails to load', async ({ browser }) => {
    stack.mock.flags.failCatalog = true;
    const page = await open(browser);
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

// ── Lines that fail to load ───────────────────────────────────────────────────
test('lines that fail in a bulk download are retried once the others are through', async ({
    browser,
}) => {
    // The server asks Overpass three times per request: U8's first request fails
    stack.mock.failTimes.set('U8', 3);
    const page = await open(browser);
    await chooseCity(page, 'Berlin');

    await lineGroup(page, 'subway').locator('.rc-all').click();
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expect(lineEntry(page, 'U8')).toContainText('3 stations');
    await expect(status(page)).toHaveText('2 lines loaded');
    expect((await line(page, 'U8')).retries).toBe(1);
    expect((await line(page, 'U2')).retries).toBe(0);
    expect(stack.mock.routeCalls('U8')).toBe(4);
    expect(stack.mock.routeCalls('U2')).toBe(1);

    // A line that keeps failing is given up after three more attempts: it
    // stays on the list – and in the map – with a retry button
    stack.mock.failRefs.add('S1');
    await lineChip(page, 'S1').click();
    await expect(status(page)).toHaveText(
        'Line S1 could not be loaded – retry with ↻ under Transit lines',
    );
    await expect(lineEntry(page, 'S1')).toHaveClass(/route-failed/);
    await expect(lineEntry(page, 'S1')).toContainText('Could not be loaded');
    expect((await line(page, 'S1')).retries).toBe(3);
    expect(stack.mock.routeCalls('S1')).toBe(12); // (1 + 3 retries) × 3 by the server
    expect((await state(page)).route).toEqual(['U2', 'U8', 'S1']);
    await expect(lineChip(page, 'S1')).toHaveClass(/rc-failed/);

    stack.mock.failRefs.delete('S1');
    await lineEntry(page, 'S1').locator('[data-act="retry"]').click();
    await expect(lineEntry(page, 'S1')).toContainText('3 stations');
    await expect(lineEntry(page, 'S1')).not.toHaveClass(/route-failed/);
});

test('a line that fails while a saved map is opened is retried, never dropped', async ({
    browser,
}) => {
    const id = await createMap('Zwei Linien', { route: ['U2', 'U8'] });
    stack.mock.failTimes.set('U8', 3);
    const page = await open(browser, { mode: 'maker' });
    await pickMap(page, 'Zwei Linien');

    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expect(lineEntry(page, 'U8')).toContainText('3 stations');
    expect((await line(page, 'U8')).retries).toBe(1);
    expect(stack.mock.routeCalls('U8')).toBe(4);
    await expectStopDots(page, 32);
    // The failure never counted as a change to the map
    await expect(page.locator('#mapStatus')).toHaveText('Saved on the server');
    expect((await savedMap(id)).state.route).toEqual(['U2', 'U8']);
});

// ══ What a map says about the game ════════════════════════════════════════════
test('the size of the game and its administrative divisions are part of the map', async ({
    browser,
}) => {
    const page = await open(browser);
    await chooseCity(page, 'Berlin');

    // Medium unless chosen otherwise; the facts follow the size
    await expect(page.locator('#sizePicker [data-size="M"]')).toHaveClass(/active/);
    await expect(page.locator('#sizeFacts')).toContainText('Hiding period 60 min');
    await expect(page.locator('#sizeFacts')).toContainText('71 questions');
    await page.click('#sizePicker [data-size="L"]');
    await expect(page.locator('#sizeFacts')).toContainText('Hiding period 180 min');
    await expect(page.locator('#sizeFacts')).toContainText('½ mi (805 m)');
    await expect(page.locator('#sizeFacts')).toContainText('80 questions');
    await expect(page.locator('#sizeFacts')).toContainText('photos due in 20 min');
    await page.click('#sizePicker [data-size="S"]');
    await expect(page.locator('#sizeFacts')).toContainText('58 questions');
    expect((await state(page)).size).toBe('S');

    // The divisions are worked out from what OpenStreetMap has on this map:
    // the state, its districts, their quarters – and there is no fourth
    const level = (n) => page.locator(`#admBox select[data-adm="${n}"]`);
    await expect(level(1)).toHaveValue('4');
    await expect(level(2)).toHaveValue('9');
    await expect(level(3)).toHaveValue('10');
    await expect(level(4)).toHaveValue('');
    await expect(level(2).locator('option:checked')).toHaveText('Level 9: Bezirk Ost, Bezirk West');
    await expect(page.locator('#admBox')).toContainText('Chosen automatically from the map.');
    expect((await state(page)).adm).toEqual([]);

    // A group that plays it differently says so; that is saved with the map
    await level(1).selectOption('9');
    await level(2).selectOption('10');
    await level(3).selectOption('');
    await expect.poll(async () => (await state(page)).adm).toEqual(['1=9', '2=10']);
    await saveMap(page, 'Eigene Ebenen');
    const [saved] = await savedMaps();
    expect((await savedMap(saved.id)).state).toMatchObject({ size: 'S', adm: ['1=9', '2=10'] });

    await reload(page);
    await expect(level(1)).toHaveValue('9');
    await expect(level(2)).toHaveValue('10');
    await expect(level(3)).toHaveValue('');
    await expect(page.locator('#sizePicker [data-size="S"]')).toHaveClass(/active/);

    // … and "back to automatic" forgets it again
    await page.click('#admBox [data-act="adm-auto"]');
    await expect(level(1)).toHaveValue('4');
    await expect(level(3)).toHaveValue('10');
    expect((await state(page)).adm).toEqual([]);
    await expect(page.locator('#mapStatus')).toHaveText('Unsaved changes');
});

// ── Saving a map: prefetch ────────────────────────────────────────────────────
test('saving a map stores it on the server and fetches its game data; the game then needs no public server', async ({
    browser,
}) => {
    const page = await open(browser);
    await chooseCity(page, 'Berlin');
    await addLine(page, 'T1');
    await expect(lineEntry(page, 'T1')).toContainText('5 stations');

    stack.mock.flags.delayMs = 60; // slow enough to see the progress
    await page.fill('#mapName', 'Berlin Ring');
    await page.click('#mapSaveBtn');
    await expect(status(page)).toHaveText('Map “Berlin Ring” saved');
    await expect(page.locator('#mapStatus')).toHaveText('Saved on the server');
    await expect(prefetchBox(page).locator('.pf-running')).toContainText(
        /Fetching game data … \d+ \/ \d+/,
    );
    await expect(prefetchBox(page).locator('.pf-ready')).toContainText(
        /Game data ready \(\d+ data sets on the server\)/,
        { timeout: 60_000 },
    );
    stack.mock.flags.delayMs = 0;

    // The map is on the server, without anything of a game
    const maps = await savedMaps();
    expect(maps.map((m) => m.name)).toEqual(['Berlin Ring']);
    expect((await savedMap(maps[0].id)).state).toEqual({
        v: 1,
        city: 'Berlin',
        size: 'M',
        gz: [],
        route: ['T1'],
        adm: [],
        q: [],
        out: [],
        ban: [],
        rd: [],
        px: [],
        pa: [],
        res: [],
    });
    await expect(page.locator('#mapSelect option')).toHaveText(['＋ New map', 'Berlin Ring']);

    // What was fetched: every kind of place the questions ask about, once,
    // for the whole map …
    const queries = stack.mock.calls.overpass;
    const asked = (...parts) => queries.some((q) => parts.every((part) => q.includes(part)));
    const box = '(52.33,13.08,52.68,13.77)';
    expect(asked(`nwr${box}["amenity"="hospital"];`, 'out center tags;')).toBe(true);
    expect(asked(`nwr${box}["tourism"="museum"];`)).toBe(true);
    expect(asked(`nwr${box}["aeroway"="aerodrome"]["iata"];`)).toBe(true);
    expect(asked(`way${box}["natural"="coastline"];`, 'out geom;')).toBe(true);
    expect(asked(`way${box}["waterway"~"^(river|canal)$"]["name"];`)).toBe(true);
    expect(stack.mock.placeCalls()).toHaveLength(13);
    // … which administrative divisions there are, and the outlines of those
    // the game uses (here: levels 4, 9 and 10), and the national border
    expect(asked(`relation${box}["boundary"="administrative"]["admin_level"]["name"];`)).toBe(true);
    for (const level of [4, 9, 10]) {
        expect(asked(`["admin_level"="${level}"];`, 'out geom;')).toBe(true);
    }
    expect(asked('["admin_level"="6"]')).toBe(false);
    expect(asked('["admin_level"="2"];', 'way(r)')).toBe(true);
    // … and the city, in both languages of the app
    const searches = stack.mock.calls.nominatim
        .map((url, i) => ({ url, lang: stack.mock.calls.languages[i] }))
        .filter((l) => l.url.startsWith('/search'));
    for (const lang of ['de', 'en']) {
        expect(searches.some((l) => l.lang === lang)).toBe(true);
    }
    const job = await page.evaluate(() => ({
        total: prefetchJob.total,
        done: prefetchJob.done,
        failed: prefetchJob.failed.length,
        queries: prefetchJob.plan.overpass.length,
    }));
    expect(job.done).toBe(job.total);
    expect(job.failed).toBe(0);
    expect(queries.length).toBe(job.queries);

    // A game on this map is served from the server's cache alone
    const upstream = () => queries.length + stack.mock.calls.nominatim.length;
    const before = upstream();
    await switchMode(page, 'play');
    await startGame(page, 'Finale', 'pw');
    await expect.poll(() => page.evaluate(() => stationList.length)).toBe(5);
    // "Is your nearest museum the same as mine?" from Ostbahnhof – no
    await pin(page, [52.5, 13.5]);
    await ask(page, 'matching:museum');
    await expect(page.locator('#hud .hud-ref')).toContainText('Museum Ost');
    await answer(page, 'no');
    await expectCandidates(page, ['Westend', 'Zoo']);
    // … and the same for a division and for the places on the map
    await ask(page, 'matching:adm2');
    await expect(page.locator('#hud .hud-ref')).toContainText('Bezirk Ost');
    await answer(page, 'no');
    await expectCandidates(page, ['Westend', 'Zoo']);
    await tab(page, 'more');
    await expect(page.locator('#placeList .place-kind').nth(10)).toContainText('Hospital');
    await expect(page.locator('#placeList .place-kind').nth(10)).toContainText('2');
    expect(upstream()).toBe(before);

    // Back in the map maker the saved map is checked again – all there
    await switchMode(page, 'maker');
    await expect(page.locator('#mapStatus')).toHaveText('Saved on the server');
    await expect(prefetchBox(page).locator('.pf-ready')).toBeVisible();
    expect(upstream()).toBe(before);
});

test('game data that cannot be fetched is tried again at the end, then reported with a retry button', async ({
    browser,
}) => {
    stack.mock.flags.failPlaces = true;
    const page = await open(browser);
    await chooseCity(page, 'Berlin');
    await saveMap(page, 'Pech');

    await expect(prefetchBox(page).locator('.pf-failed')).toContainText(
        /\d+ of \d+ data sets could not be fetched/,
        { timeout: 60_000 },
    );
    const job = await page.evaluate(() => ({
        total: prefetchJob.total,
        done: prefetchJob.done,
        failed: prefetchJob.failed.map((f) => f.what),
    }));
    // Lines and divisions are there; every kind of place is missing
    expect(job.failed).toHaveLength(13);
    expect(job.done + job.failed.length).toBe(job.total);
    expect(job.failed.every((q) => /out center tags;$/.test(q))).toBe(true);
    // Each was asked for three times (and the server asks Overpass 3× per try)
    const hospitals = '["amenity"="hospital"]';
    expect(stack.mock.placeCalls().filter((q) => q.includes(hospitals))).toHaveLength(9);
    // The map itself is saved all the same
    await expect(page.locator('#mapStatus')).toHaveText('Saved on the server');

    stack.mock.flags.failPlaces = false;
    await prefetchBox(page).getByRole('button', { name: 'Retry' }).click();
    await expect(prefetchBox(page).locator('.pf-ready')).toBeVisible({ timeout: 60_000 });
    expect(await page.evaluate(() => prefetchJob.failed.length)).toBe(0);
});

test('an area too large to fetch whole only gets its lines prepared, and says so', async ({
    browser,
}) => {
    const page = await open(browser);
    await chooseCity(page, 'Japan');
    await saveMap(page, 'Ganz Japan');

    await expect(prefetchBox(page).locator('.pf-ready')).toBeVisible();
    await expect(prefetchBox(page).locator('.pf-note')).toContainText('too large');
    await expect(prefetchBox(page).locator('.pf-note')).toContainText('km²');
    // Only the list of rail lines was asked for – no museum of all of Japan
    expect(await page.evaluate(() => prefetchJob.plan.overpass.length)).toBe(1);
    expect(stack.mock.placeCalls()).toEqual([]);
});

// ── Saved maps ────────────────────────────────────────────────────────────────
test('saved maps can be opened, changed, renamed, overwritten and deleted', async ({ browser }) => {
    const alt = await createMap('Alt', { route: ['U2'] });
    const zweite = await createMap('Zweite', { route: ['U8'] });
    const page = await open(browser, { mode: 'maker' });
    await expect(page.locator('#mapSelect option')).toHaveText(['＋ New map', 'Alt', 'Zweite']);
    await expect(page.locator('#mapDeleteBtn')).toBeDisabled();

    await pickMap(page, 'Alt');
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expect(page.locator('#mapName')).toHaveValue('Alt');
    await expect(page.locator('#mapStatus')).toHaveText('Saved on the server');
    await expect(status(page)).toHaveText('Map “Alt” opened');

    // A change shows as unsaved; opening another map asks first
    await addLine(page, 'S1');
    await expect(lineEntry(page, 'S1')).toContainText('3 stations');
    await expect(page.locator('#mapStatus')).toHaveText('Unsaved changes');
    await pickMap(page, 'Zweite');
    await expect(dialog(page)).toContainText('not saved');
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('#mapSelect')).toHaveValue(alt);
    await expect(lineEntry(page, 'S1')).toContainText('3 stations');

    // Saving under a new name renames the map – it stays the same map
    await saveMap(page, 'Neu');
    expect((await savedMaps()).map((m) => [m.id, m.name])).toEqual([
        [alt, 'Neu'],
        [zweite, 'Zweite'],
    ]);
    expect((await savedMap(alt)).state.route).toEqual(['U2', 'S1']);
    // … but not to the name of another map
    await page.fill('#mapName', 'zweite');
    await page.click('#mapSaveBtn');
    await expect(status(page)).toHaveText('Another map is already called “zweite”');
    expect((await savedMap(alt)).name).toBe('Neu');
    await page.fill('#mapName', 'Neu');
    await expect(page.locator('#mapStatus')).toHaveText('Saved on the server');

    // A new map starts empty; saving it under an existing name asks first
    await pickMap(page, '＋ New map');
    await expect(page.locator('#busRouteList .item')).toHaveCount(0);
    await expect(page.locator('#mapName')).toHaveValue('');
    expect(await state(page)).toMatchObject({ city: '', route: [] });
    await chooseCity(page, 'Berlin');
    await addLine(page, 'M10');
    await expect(lineEntry(page, 'M10')).toContainText('3 stations');
    await page.fill('#mapName', 'ZWEITE');
    await page.click('#mapSaveBtn');
    await expect(dialog(page)).toContainText('already exists');
    await dialog(page).getByRole('button', { name: 'Overwrite' }).click();
    await expect(page.locator('#mapStatus')).toHaveText('Saved on the server');
    expect(await savedMaps()).toHaveLength(2);
    expect((await savedMap(zweite)).state.route).toEqual(['M10']);
    await expect(page.locator('#mapSelect')).toHaveValue(zweite);

    // Delete
    await page.click('#mapDeleteBtn');
    await expect(dialog(page)).toContainText('Delete the map Zweite');
    await dialog(page).getByRole('button', { name: 'Delete map' }).click();
    await expect(status(page)).toHaveText('Map “Zweite” deleted');
    expect((await savedMaps()).map((m) => m.name)).toEqual(['Neu']);
    await expect(page.locator('#mapSelect option')).toHaveText(['＋ New map', 'Neu']);
    await expect(page.locator('#busRouteList .item')).toHaveCount(0);
    await expect(page.locator('#mapStatus')).toHaveText('New map – choose a city to begin');
});

test('a map needs a name and a city before it can be saved', async ({ browser }) => {
    const page = await open(browser);
    await page.click('#mapSaveBtn');
    await expect(status(page)).toHaveText('Give the map a name first');
    await page.fill('#mapName', 'Leer');
    await page.click('#mapSaveBtn');
    await expect(status(page)).toHaveText('Choose a city first');
    expect(await savedMaps()).toEqual([]);
});

// ── Modes ─────────────────────────────────────────────────────────────────────
test('switching to play and back keeps the unsaved map; the mode is remembered', async ({
    browser,
}) => {
    const page = await open(browser);
    await chooseCity(page, 'Berlin');
    await addLine(page, 'U2');
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');

    await switchMode(page, 'play');
    await expect(page.locator('.page.active .mode-switch [data-mode="play"]')).toHaveClass(
        /active/,
    );
    // Without a game – and without a saved map to start one on – only the lobby
    await expect(page.locator('#gamePanel')).toContainText('No game is running');
    await expect(page.locator('#gamePanel')).toContainText('Build one in the map maker');
    expect(await state(page)).toMatchObject({ city: '', route: [] });
    await expectStopDots(page, 0);
    for (const hidden of [
        '#tabbar [data-tab="setup"]',
        '#tabbar [data-tab="questions"]',
        '#linesCard',
        '#hud',
    ]) {
        await expect(page.locator(hidden)).toBeHidden();
    }

    // Remembered across a reload
    await reload(page);
    expect(await mode(page)).toBe('play');
    await expect(page.locator('#gamePanel')).toContainText('No game is running');

    await page.getByRole('button', { name: /Open the map maker/ }).click();
    await page.waitForFunction(() => appMode === 'maker' && !_modeBusy && !applyingState);
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expect(page.locator('#cityInput')).toHaveValue('Berlin');
    await expect(page.locator('#mapStatus')).toHaveText('New map – not saved yet');
    expect(stack.mock.routeCalls('U2')).toBe(1);
});

test('without the server the app waits and asks to try again', async ({ browser }) => {
    const device = await newDevice(browser, stack.url);
    devicesOf().push(device);
    const { page, context } = device;
    await context.route('**/api/status', (route) => route.abort());
    await page.goto(stack.url + '/');

    await expect(dialog(page)).toContainText('Server not reachable');
    await dialog(page).getByRole('button', { name: 'Try again' }).click();
    await expect(dialog(page)).toContainText('Server not reachable');
    expect(await mode(page)).toBe('boot');

    await context.unroute('**/api/status');
    await dialog(page).getByRole('button', { name: 'Try again' }).click();
    await ready(page);
    expect(await mode(page)).toBe('maker');
});

// ══ What the map shows ════════════════════════════════════════════════════════
test('parts of lines and stations outside the play area are grey', async ({ browser }) => {
    // The line runs 2.6 km from (52.50, 13.40) to the south-east; the play
    // area is a circle of 0.8 km around its first station
    await createMap('Kiez', { route: ['U8'], gz: ['c:52.50000,13.40000,0.8,Kiez'] });
    const page = await open(browser, { mode: 'maker' });
    await pickMap(page, 'Kiez');
    await expect(lineEntry(page, 'U8')).toContainText('3 stations');

    const GREY = '#8b949e';
    const GREY_FILL = '#d0d7de';
    const NORD = [52.5, 13.4];
    const MITTE = [52.49, 13.41];
    const SUED = [52.48, 13.42];
    const NEAR_NORD = [52.4975, 13.4025]; // on the line, 0.3 km from the first station
    const NEAR_SUED = [52.485, 13.415]; // on the line, between the 2nd and 3rd station
    const drawn = () =>
        page.evaluate(() => {
            const item = Object.values(busRouteItems)[0];
            const place = (xy, i) => map.unproject([xy[2 * i] * 256, xy[2 * i + 1] * 256], 0);
            const ends = (path) => [place(path.xy, 0), place(path.xy, path.xy.length / 2 - 1)];
            const inside = item.geom.inside.map(ends);
            const outside = item.geom.outside.map(ends);
            return {
                color: item.color,
                parts: [inside.length, outside.length],
                // by station, north to south
                stops: item.stops.map((s) => [s.lat, s.inside]).sort((a, b) => b[0] - a[0]),
                // where the coloured part ends and the grey part goes on
                cutMetres: inside[0] && map.distance([52.5, 13.4], inside[0][1]),
                joined: !!outside[0] && inside[0][1].equals(outside[0][0]),
            };
        });

    let d = await drawn();
    expect(d.parts).toEqual([1, 1]);
    expect(d.stops).toEqual([
        [52.5, true],
        [52.49, false],
        [52.48, false],
    ]);
    // The line changes colour exactly on the border of the play area
    expect(d.cutMetres).toBeGreaterThan(780);
    expect(d.cutMetres).toBeLessThan(801);
    expect(d.joined).toBe(true);
    // Only what is inside is a station of the game
    expect(await page.evaluate(() => stationList.map((s) => s.name))).toEqual(['U8 Nord']);

    // … and that is what is on the screen
    await page.evaluate(
        () =>
            void map.fitBounds(
                [
                    [52.476, 13.396],
                    [52.504, 13.424],
                ],
                { animate: false },
            ),
    );
    const looks = async (color) => {
        await expectStopDots(page, 3);
        await expectDot(page, NORD, { fill: '#ffffff', ring: color });
        await expectDot(page, MITTE, { fill: GREY_FILL, ring: GREY });
        await expectDot(page, SUED, { fill: GREY_FILL, ring: GREY });
        await expectPixel(page, 'baseCanvas', NEAR_NORD, [color, 0.85]);
        // grey, on the shading of everything outside the play area
        const px = await pixel(page, 'baseCanvas', NEAR_SUED);
        expect(px[3]).toBeGreaterThan(200);
        expect(Math.max(...px.slice(0, 3)) - Math.min(...px.slice(0, 3))).toBeLessThan(40);
    };
    await looks(d.color);

    // Another colour palette recolours the inside only
    await page.evaluate(() => setColorMode('colorblind'));
    const cb = await drawn();
    expect(cb.color).not.toBe(d.color);
    expect(cb.parts).toEqual([1, 1]);
    await looks(cb.color);

    // Without a play area nothing is outside …
    await page.locator('#gzList [data-act="remove"]').click();
    await expect.poll(async () => (await drawn()).parts).toEqual([1, 0]);
    d = await drawn();
    expect(d.stops.every(([, inside]) => inside)).toBe(true);
    for (const station of [NORD, MITTE, SUED]) {
        await expectDot(page, station, { fill: '#ffffff', ring: d.color });
    }
    await expectPixel(page, 'baseCanvas', NEAR_SUED, [d.color, 0.85]);
    await expect.poll(() => page.evaluate(() => stationList.length)).toBe(3);

    // … and an area that holds the whole line leaves it coloured
    await page.fill('#gzInput', 'Berlin');
    await page.press('#gzInput', 'Enter');
    await expect(page.locator('#gzList .item')).toHaveCount(1);
    await expect.poll(async () => (await drawn()).parts).toEqual([1, 0]);

    // The same holds during a game (the saved map still has the small circle)
    await switchMode(page, 'play');
    await startGame(page, 'Grau', 'pw');
    await expect.poll(async () => (await drawn()).parts).toEqual([1, 1]);
    d = await drawn();
    expect(d.stops.map(([, inside]) => inside)).toEqual([true, false, false]);
    await expect(page.locator('#chipStations')).toHaveText('🚉 1 / 1');
});

test('lines, stations and the play area stay in place while the map is zoomed, dragged and resized', async ({
    browser,
}) => {
    // A rectangle around the first station; the line leaves it to the south
    await createMap('Kiez', {
        route: ['U8'],
        gz: ['d:52.49500,13.39000;52.49500,13.41500;52.50500,13.41500;52.50500,13.39000'],
    });
    const page = await open(browser, { mode: 'maker' });
    await pickMap(page, 'Kiez');
    await expect(lineEntry(page, 'U8')).toContainText('3 stations');
    const { color } = await line(page, 'U8');

    const inPlace = async () => {
        await expectDot(page, [52.5, 13.4], { fill: '#ffffff', ring: color });
        await expectDot(page, [52.49, 13.41], { fill: '#d0d7de', ring: '#8b949e' });
        await expectPixel(page, 'baseCanvas', [52.4975, 13.4025], [color, 0.85]); // the line
        await expectClear(page, [52.503, 13.395]); // in the area
        await expectShaded(page, [52.4925, 13.395]);
        await expectOutline(page, [52.5, 13.39]);
        await expectOutline(page, [52.495, 13.4]);
    };
    const moved = (action) =>
        page.evaluate(
            (act) =>
                new Promise((done) => {
                    map.once('moveend', () => done(map.getZoom()));
                    if (act === 'in') map.zoomIn(1);
                    else map.setView([52.4975, 13.4], 14, { animate: false });
                }),
            action,
        );

    expect(await moved('start')).toBe(14);
    await inPlace();

    // Double click, keyboard, pinch: an animated zoom step
    expect(await moved('in')).toBe(15);
    await inPlace();

    // The mouse wheel, away from the middle of the map
    const corner = await page.evaluate(() => {
        const frame = map.getContainer().getBoundingClientRect();
        const at = map.latLngToContainerPoint([52.502, 13.393]);
        return { x: frame.left + at.x, y: frame.top + at.y };
    });
    await page.mouse.move(corner.x, corner.y);
    await page.mouse.wheel(0, 300);
    await expect.poll(() => page.evaluate(() => map.getZoom())).toBeLessThan(15);
    await inPlace();
    await moved('start');

    // While the map is dragged the picture goes along with it …
    const hold = await page.evaluate(() => {
        const frame = map.getContainer().getBoundingClientRect();
        const at = map.latLngToContainerPoint([52.503, 13.41]);
        return { x: frame.left + at.x, y: frame.top + at.y };
    });
    await page.mouse.move(hold.x, hold.y);
    await page.mouse.down();
    await page.mouse.move(hold.x - 120, hold.y - 60, { steps: 6 });
    await inPlace();
    // … and far beyond what had been painted, the map is still complete
    const centre = () => page.evaluate(() => map.getCenter().lng);
    const lngBefore = await centre();
    await page.mouse.move(hold.x - 400, hold.y - 60, { steps: 20 });
    const lngNow = await centre();
    expect(lngNow).toBeGreaterThan(lngBefore + 0.01);
    await expectShaded(page, [52.4975, lngNow + 0.01]);
    await page.mouse.up();
    await page.waitForTimeout(400);
    await expectShaded(page, await page.evaluate(() => [map.getCenter().lat, map.getCenter().lng]));

    // A window of another size
    await moved('start');
    await page.setViewportSize({ width: 1100, height: 640 });
    await page.waitForTimeout(300);
    await inPlace();

    // … and a phone, where the panel comes and goes over the map
    await page.setViewportSize({ width: 390, height: 780 });
    await page.waitForTimeout(300);
    await tab(page, 'map');
    await moved('start');
    await inPlace();
    await tab(page, 'stations');
    await moved('start');
    await inPlace();
});

test('everything outside the play area is shaded; areas that overlap add up', async ({
    browser,
}) => {
    // Two rectangles that share a strip in the middle – one drawn clockwise,
    // the other counter-clockwise
    await createMap('Zwei Felder', {
        gz: [
            'd:52.49500,13.39000;52.50500,13.39000;52.50500,13.40800;52.49500,13.40800',
            'd:52.49500,13.40200;52.49500,13.42000;52.50500,13.42000;52.50500,13.40200',
        ],
    });
    const page = await open(browser, { mode: 'maker' });
    await pickMap(page, 'Zwei Felder');
    await expect(page.locator('#gzList .item')).toHaveCount(2);
    await showOnMap(page, [52.5, 13.405], 14);

    const WEST_ONLY = [52.5, 13.395];
    const BOTH = [52.5, 13.405];
    const EAST_ONLY = [52.5, 13.415];
    const NEITHER = [52.51, 13.405];
    for (const allowed of [WEST_ONLY, BOTH, EAST_ONLY]) await expectClear(page, allowed);
    await expectShaded(page, NEITHER);
    await expectOutline(page, [52.5, 13.39]);
    // … which is also what the questions go by
    expect(
        await page.evaluate(
            (places) => places.map(([lat, lng]) => gameZoneContains(lat, lng)),
            [WEST_ONLY, BOTH, EAST_ONLY, NEITHER],
        ),
    ).toEqual([true, true, true, false]);

    // One area less: what only it allowed is out
    await page.locator('#gzList .item').first().locator('[data-act="remove"]').click();
    await expect(page.locator('#gzList .item')).toHaveCount(1);
    await expectShaded(page, WEST_ONLY);
    await expectClear(page, BOTH);
    await expectClear(page, EAST_ONLY);
    await expectShaded(page, NEITHER);

    // No play area: nothing is shaded
    await page.locator('#gzList [data-act="remove"]').click();
    for (const place of [WEST_ONLY, BOTH, EAST_ONLY, NEITHER]) await expectClear(page, place);
});

test('the map maker works on a phone: the panel is a sheet over the map', async ({ browser }) => {
    const page = await open(browser, { phone: true });
    // It starts with the settings; the map is what the sheet leaves of the screen
    await expect(page.locator('#sheet')).toBeVisible();
    await expect(page.locator('#tabbar [data-tab="setup"]')).toHaveClass(/active/);
    const mapBox = () => page.locator('#map').boundingBox();
    expect((await mapBox()).height).toBeLessThan(400);

    await chooseCity(page, 'Berlin');
    await addLine(page, 'T1');
    await expect(lineEntry(page, 'T1')).toContainText('5 stations');
    // Nothing is wider than the screen
    expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    expect(
        await page.evaluate(() => {
            const body = document.getElementById('sheetBody');
            return body.scrollWidth <= body.clientWidth;
        }),
    ).toBe(true);

    // The Map tab puts the sheet away
    await page.click('#tabbar [data-tab="map"]');
    await expect(page.locator('body')).not.toHaveClass(/sheet-open/);
    await expect.poll(async () => (await mapBox()).height).toBeGreaterThan(700);
    await expectStopDots(page, 5);
    await page.click('#tabbar [data-tab="setup"]');
    await expect(page.locator('body')).toHaveClass(/sheet-open/);

    // The grip: a tap makes the sheet tall, another one normal again
    await page.click('#sheetHandle');
    await expect(page.locator('body')).toHaveClass(/sheet-full/);
    await page.click('#sheetHandle');
    await expect(page.locator('body')).not.toHaveClass(/sheet-full/);

    await saveMap(page, 'Vom Handy');
    expect((await savedMaps()).map((m) => m.name)).toEqual(['Vom Handy']);
});

// ── Everything of a map survives a round trip ─────────────────────────────────
test('every part of a saved map is restored in the map maker and in a game', async ({
    browser,
}) => {
    const setup = {
        city: 'Berlin',
        size: 'L',
        gz: [
            'o:R62422',
            'c:52.40000,13.10000,2,Dorf',
            'd:52.50000,13.30000;52.50000,13.40000;52.55000,13.35000',
        ],
        route: ['U2', 'U8'],
        adm: ['1=9', '2=10'],
    };
    const none = { q: [], out: [], ban: [], rd: [], px: [], pa: [], res: [] };
    await createMap('Voll', setup);

    const page = await open(browser, { mode: 'maker' });
    await pickMap(page, 'Voll');
    await expect(status(page)).toHaveText('Map “Voll” opened');
    expect(await state(page)).toEqual({ v: 1, ...setup, ...none });
    await expect(page.locator('#gzList .item')).toHaveCount(3);
    await expect(page.locator('#gzList')).toContainText('Berlin');
    await expect(page.locator('#sizePicker [data-size="L"]')).toHaveClass(/active/);
    await expect(page.locator('#admBox select[data-adm="1"]')).toHaveValue('9');
    await expect(page.locator('#mapStatus')).toHaveText('Saved on the server');

    await switchMode(page, 'play');
    await startGame(page, 'Alles', 'pw');
    expect(await state(page)).toEqual({ v: 1, ...setup, ...none });
    await expect(page.locator('#mapFacts')).toContainText('Large game');
    await expect(page.locator('#mapFacts')).toContainText('Hiding period: 180 min');
    await expect(page.locator('#mapFacts')).toContainText(
        '1st admin. division: Bezirk Ost, Bezirk West',
    );

    await reload(page);
    expect(await state(page)).toEqual({ v: 1, ...setup, ...none });
});
