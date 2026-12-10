'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { startStack, newDevice } = require('./harness');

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
// mode: start this device in 'maker' or 'play' instead of where a first visit
//       lands (the map maker on an empty server, otherwise play).
// wait: 'ready' (default) or 'gate' – the password dialog of a running game.
async function open(browser, { wait = 'ready', mode = null } = {}) {
    const device = await newDevice(browser, stack.url);
    devices.push(device);
    if (mode) {
        // once per tab – a later reload must keep what the test switched to
        await device.context.addInitScript((m) => {
            if (sessionStorage.getItem('test.mode')) return;
            sessionStorage.setItem('test.mode', '1');
            localStorage.setItem('hs.mode', m);
        }, mode);
    }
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

async function switchMode(page, mode) {
    await page.click(mode === 'maker' ? '#modeMaker' : '#modePlay');
    await page.waitForFunction((m) => appMode === m && !_modeBusy && !applyingState, mode);
}

const mode = (page) => page.evaluate(() => appMode);
const dialog = (page) => page.locator('.dlg').last();
const state = (page) => page.evaluate(() => serialiseState());
const sorted = (s) =>
    Object.fromEntries(
        Object.entries(s).map(([k, v]) => [k, Array.isArray(v) ? [...v].sort() : v]),
    );

const openSection = (page, key) =>
    page.evaluate((k) => {
        document.querySelector(`summary[data-i18n="${k}"]`).parentElement.open = true;
    }, key);

// ── Map maker ──
async function chooseCity(page, name) {
    await page.fill('#cityInput', name);
    await page.press('#cityInput', 'Enter');
    await expect(page.locator('#cityHint')).toContainText(name);
}

async function addLine(page, ref) {
    await openSection(page, 'sec_busroutes');
    await page.fill('#busRouteInput', ref);
    await page.press('#busRouteInput', 'Enter');
}

async function saveMap(page, name) {
    await page.fill('#mapName', name);
    await page.click('#mapSaveBtn');
    await expect(page.locator('#mapStatus')).toHaveText('Saved on the server');
}

const pickMap = (page, label) => page.selectOption('#mapSelect', { label });
const prefetchBox = (page) => page.locator('#prefetchBox');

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

const lineEntry = (page, ref) =>
    page.locator('#busRouteList .radius-item').filter({ hasText: `Line ${ref}` });

// ── What the map shows ────────────────────────────────────────────────────────
// Lines, stations and the play area are painted on two canvases
// (js/mapcanvas.js): 'baseCanvas' with the play area and the lines, and
// 'topCanvas' with the station dots. There is no element per line or station
// to ask, so the tests look at the pixels – found through the page layout
// alone, so a canvas that is painted right but sits in the wrong place fails.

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

// The green border of a play area (drawn half on the dimming around the area)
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

// Where a place on the map is on the screen, for real mouse clicks
const screenPoint = (page, [lat, lng]) =>
    page.evaluate(
        ([lat, lng]) => {
            const frame = map.getContainer().getBoundingClientRect();
            const at = map.latLngToContainerPoint([lat, lng]);
            return { x: frame.left + at.x, y: frame.top + at.y };
        },
        [lat, lng],
    );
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

// ── Play ──
async function startGame(page, name, password, { map = null } = {}) {
    await page.getByRole('button', { name: /Start a game/ }).click();
    if (map) await dialog(page).locator('select[name="map"]').selectOption({ label: map });
    await dialog(page).locator('input[name="name"]').fill(name);
    await dialog(page).locator('input[name="password"]').fill(password);
    await dialog(page).getByRole('button', { name: 'Start game' }).click();
    await expect(page.locator('#gamePanel')).toContainText(name);
    await expect(page.locator('#gameSyncText')).toHaveText('saved');
    await ready(page);
}

// In the dialog a device without the game's password gets on its first visit
async function joinGame(page, password) {
    await dialog(page).locator('input[name="password"]').fill(password);
    await dialog(page).getByRole('button', { name: 'Join as seeker', exact: true }).click();
}

// ══ Map maker ═════════════════════════════════════════════════════════════════
test('an empty server opens in the map maker; a line gets one dot per station; the unsaved map survives a reload', async ({
    browser,
}) => {
    const page = await open(browser);
    expect(await mode(page)).toBe('maker');
    await expect(page.locator('#modeMaker')).toHaveClass(/active/);
    await expect(page.locator('#mapStatus')).toHaveText('New map – choose a city to begin');
    // The question tools belong to a game
    await expect(page.locator('summary[data-i18n="sec_radius"]')).toBeHidden();
    await expect(page.locator('#gameSection')).toBeHidden();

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

    // A click on the station: its popup names the station and the line
    const at = await screenPoint(page, alex);
    await page.mouse.click(at.x, at.y);
    await expect(popup(page).locator('.popup-name')).toContainText('Alexanderplatz');
    await expect(popup(page).locator('.popup-line')).toHaveText(['U2']);
    // … and nothing more: the radius centre belongs to a game
    expect(await page.evaluate(() => clickedPoint)).toBeNull();

    // Not saved: nothing on the server, but the draft is kept in this browser …
    await expect(page.locator('#mapStatus')).toHaveText('New map – not saved yet');
    expect(await savedMaps()).toEqual([]);
    await expect
        .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('hs.maker'))?.state.route))
        .toEqual(['U2']);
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

    await page.uncheck('#routeStopsToggle');
    await expectStopDots(page, 0);
    // The choice is remembered on this device
    await expect
        .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('hs.maker'))?.state.route))
        .toEqual(['U2']);
    await reload(page);
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expectStopDots(page, 0);
    await openSection(page, 'sec_busroutes');
    await expect(page.locator('#routeStopsToggle')).not.toBeChecked();

    await page.check('#routeStopsToggle');
    await expectStopDots(page, 29);

    await lineEntry(page, 'U2').locator('[data-act="remove"]').click();
    await expectStopDots(page, 0);
    await expect(page.locator('#busRouteList .radius-item')).toHaveCount(0);
});

test('an unknown line number is reported and not kept', async ({ browser }) => {
    const page = await open(browser);
    await chooseCity(page, 'Berlin');
    await addLine(page, 'NOPE');
    await expect(page.locator('#status')).toHaveText('Route NOPE not found');
    await expect(page.locator('#busRouteList .radius-item')).toHaveCount(0);
    expect((await state(page)).route).toEqual([]);
});

// ── Pick list of all rail lines in the city ───────────────────────────────────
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
    await expectStopDots(page, 29);
    await expect(lineGroup(page, 'subway').locator('.rc-count')).toHaveText('1 / 2');
    const { color } = await line(page, 'U2');
    expect(await lineChip(page, 'U2').evaluate((el) => el.style.getPropertyValue('--line'))).toBe(
        color,
    );

    // Untick → gone
    await lineTick(page, 'U2').uncheck();
    await expect(page.locator('#busRouteList .radius-item')).toHaveCount(0);
    await expectStopDots(page, 0);

    // "All" ticks the whole group
    const all = lineGroup(page, 'subway').locator('input[data-all]');
    await all.check();
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expect(lineEntry(page, 'U8')).toContainText('3 stations');
    await expect(lineTick(page, 'U2')).toBeChecked();
    await expect(lineTick(page, 'U8')).toBeChecked();
    await expect(lineGroup(page, 'subway').locator('.rc-count')).toHaveText('2 / 2');
    await expect(page.locator('#status')).toHaveText('2 lines loaded');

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
        .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('hs.maker'))?.state.route))
        .toEqual(['U2', 'S1']);
    await reload(page);
    await openSection(page, 'sec_busroutes');
    await expect(lineTick(page, 'U2')).toBeChecked();
    await expect(lineTick(page, 'S1')).toBeChecked();
    await expect(lineTick(page, 'U8')).not.toBeChecked();
    await expect(lineTick(page, 'M10')).not.toBeChecked();
    expect(stack.mock.catalogCalls()).toHaveLength(1);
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

// ── Lines that fail to load ───────────────────────────────────────────────────
test('lines that fail in a bulk download are retried once the others are through', async ({
    browser,
}) => {
    // The server asks Overpass three times per request: U8's first request fails
    stack.mock.failTimes.set('U8', 3);
    const page = await open(browser);
    await chooseCity(page, 'Berlin');
    await openSection(page, 'sec_busroutes');

    await lineGroup(page, 'subway').locator('input[data-all]').check();
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expect(lineEntry(page, 'U8')).toContainText('3 stations');
    await expect(page.locator('#status')).toHaveText('2 lines loaded');
    expect((await line(page, 'U8')).retries).toBe(1);
    expect((await line(page, 'U2')).retries).toBe(0);
    expect(stack.mock.routeCalls('U8')).toBe(4);
    expect(stack.mock.routeCalls('U2')).toBe(1);

    // A line that keeps failing is given up after three more attempts: it
    // stays on the list – and in the map – with a retry button
    stack.mock.failRefs.add('S1');
    await lineTick(page, 'S1').check();
    await expect(page.locator('#status')).toHaveText(
        'Line S1 could not be loaded – retry with ↻ in Transit Lines',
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

// ── Saving a map: prefetch ────────────────────────────────────────────────────
test('saving a map stores it on the server and fetches its game data; the game then needs no public server', async ({
    browser,
}) => {
    const page = await open(browser);
    await chooseCity(page, 'Berlin');
    await addLine(page, 'U2');
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');

    stack.mock.flags.delayMs = 60; // slow enough to see the progress
    await page.fill('#mapName', 'Berlin Ring');
    await page.click('#mapSaveBtn');
    await expect(page.locator('#status')).toHaveText('Map “Berlin Ring” saved');
    await expect(page.locator('#mapStatus')).toHaveText('Saved on the server');
    await expect(prefetchBox(page).locator('.pf-running')).toContainText(
        /Fetching game data … \d+ \/ \d+/,
    );
    await expect(prefetchBox(page).locator('.pf-ready')).toContainText(
        /Game data ready \(\d+ data sets on the server\)/,
        { timeout: 60_000 },
    );
    stack.mock.flags.delayMs = 0;

    // The map is on the server, without any questions
    const maps = await savedMaps();
    expect(maps.map((m) => m.name)).toEqual(['Berlin Ring']);
    expect(sorted((await savedMap(maps[0].id)).state)).toEqual({
        v: 1,
        city: 'Berlin',
        layers: [],
        bnd: [],
        gz: [],
        route: ['U2'],
        r: [],
        rq: [],
        tent: [],
    });
    await expect(page.locator('#mapSelect option')).toHaveText(['＋ New map', 'Berlin Ring']);

    // What was fetched: the POI layers of the city …
    const queries = stack.mock.calls.overpass;
    const asked = (...parts) => queries.some((q) => parts.every((part) => q.includes(part)));
    expect(asked('node(52.3382448,13.088345,52.6755087,13.7611609)["amenity"="hospital"]')).toBe(
        true,
    );
    expect(asked('["boundary"="postal_code"]')).toBe(true);
    // … the data sets of the "nearest" tools: the city's box plus 25 km …
    expect(asked('node(52.11,12.71,52.91,14.14)["amenity"="hospital"]', 'out center tags;')).toBe(
        true,
    );
    expect(asked('node(52.11,12.71,52.91,14.14)["tourism"="museum"]')).toBe(true);
    // … the stations for the name-length question …
    expect(asked('["highway"="bus_stop"]["name"]')).toBe(true);
    expect(asked('["railway"="tram_stop"]["name"]')).toBe(true);
    // … and the admin-level overlays, in both languages of the app
    const lookups = stack.mock.calls.nominatim.map((url, i) => ({
        url,
        lang: stack.mock.calls.languages[i],
    }));
    for (const lang of ['de', 'en']) {
        const zooms = lookups
            .filter((l) => l.lang === lang && l.url.startsWith('/reverse'))
            .map((l) => Number(new URL(l.url, 'http://x').searchParams.get('zoom')));
        expect(zooms.sort((a, b) => a - b)).toEqual([5, 8, 10, 14]);
        expect(lookups.some((l) => l.lang === lang && l.url.startsWith('/search'))).toBe(true);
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
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await page.evaluate(() => toggleLayer('hospitals', true));
    await expect(page.locator('#cnt-hospitals')).toHaveText('(2)');
    await page.evaluate(() => toggleBoundaryLayer('admin2'));
    await expect(page.locator('#bnd-admin2')).toHaveClass(/active/);
    await page.evaluate(() => fetchNearestPOIs({ lat: 52.5, lng: 13.4 }));
    await expect(page.locator('#npResult')).toContainText('Klinik Nord');
    await expect(page.locator('#npResult')).toContainText('Altes Museum');
    // "Our station's name has 12 characters" – Hauptbahnhof stays, Ostkreuz goes
    await openSection(page, 'sec_stationlen');
    await page.fill('#slLen', '12');
    await page.evaluate(() => runStationLengthCheck());
    await expect(page.locator('#slResult')).toContainText('1 possible · ❌ 1 eliminated');
    await expect(page.locator('#slResult')).toContainText('Hauptbahnhof');
    // A tentacle question: museums within 15 km of a point
    await page.evaluate(() => tentAddFromSpec('museum,15,km,52.50000,13.40000,0'));
    await expect(page.locator('#tentacleCards .tent-card')).toHaveCount(1);
    await expect(page.locator('#tentacleCards')).toContainText('Altes Museum');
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
    stack.mock.flags.failPois = true;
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
    // Lines and boundaries are there; every POI data set is missing
    expect(job.failed.length).toBeGreaterThan(20);
    expect(job.done + job.failed.length).toBe(job.total);
    expect(job.failed.every((q) => /out center( bb)? tags;$/.test(q))).toBe(true);
    // Each was asked for three times (and the server asks Overpass 3× per try)
    const hospitals = 'node(52.11,12.71,52.91,14.14)["amenity"="hospital"]';
    expect(stack.mock.poiCalls().filter((q) => q.includes(hospitals))).toHaveLength(9);
    // The map itself is saved all the same
    await expect(page.locator('#mapStatus')).toHaveText('Saved on the server');

    stack.mock.flags.failPois = false;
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
    // Only the list of rail lines was asked for – no POI of all of Japan
    expect(await page.evaluate(() => prefetchJob.plan.overpass.length)).toBe(1);
    expect(stack.mock.poiCalls()).toEqual([]);

    // The "nearest" tools ask around the clicked point there, as they used to
    await page.evaluate(() => fetchNearestPOIs({ lat: 35.68, lng: 139.76 }));
    await expect(page.locator('#status')).toHaveText('Comparison complete');
    expect(stack.mock.poiCalls()).toHaveLength(1);
    expect(stack.mock.poiCalls()[0]).toContain('around:25000,35.68,139.76');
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
    await expect(page.locator('#status')).toHaveText('Map “Alt” opened');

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
    await expect(page.locator('#status')).toHaveText('Another map is already called “zweite”');
    expect((await savedMap(alt)).name).toBe('Neu');
    await page.fill('#mapName', 'Neu');
    await expect(page.locator('#mapStatus')).toHaveText('Saved on the server');

    // A new map starts empty; saving it under an existing name asks first
    await pickMap(page, '＋ New map');
    await expect(page.locator('#busRouteList .radius-item')).toHaveCount(0);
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
    await expect(page.locator('#status')).toHaveText('Map “Zweite” deleted');
    expect((await savedMaps()).map((m) => m.name)).toEqual(['Neu']);
    await expect(page.locator('#mapSelect option')).toHaveText(['＋ New map', 'Neu']);
    await expect(page.locator('#busRouteList .radius-item')).toHaveCount(0);
    await expect(page.locator('#mapStatus')).toHaveText('New map – choose a city to begin');
});

test('the local map of the version before the modes becomes the first draft', async ({
    browser,
}) => {
    const device = await newDevice(browser, stack.url);
    devices.push(device);
    const { page } = device;
    await device.context.addInitScript(() => {
        if (localStorage.getItem('hs.maker')) return;
        localStorage.setItem(
            'hs.localState',
            JSON.stringify({ v: 1, city: 'Berlin', route: ['U2'], r: ['52.50000,13.40000,2'] }),
        );
    });
    await page.goto(stack.url + '/');
    await ready(page);

    expect(await mode(page)).toBe('maker');
    await expect(lineEntry(page, 'U2')).toContainText('29 stations');
    await expect(page.locator('#mapStatus')).toHaveText('New map – not saved yet');
    // the map only – a radius is a question, and those belong to a game
    expect(await state(page)).toMatchObject({ city: 'Berlin', route: ['U2'], r: [] });
});

test('a map needs a name and a city before it can be saved', async ({ browser }) => {
    const page = await open(browser);
    await page.click('#mapSaveBtn');
    await expect(page.locator('#status')).toHaveText('Give the map a name first');
    await page.fill('#mapName', 'Leer');
    await page.click('#mapSaveBtn');
    await expect(page.locator('#status')).toHaveText('Choose a city first');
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
    await expect(page.locator('#modePlay')).toHaveClass(/active/);
    // Without a game – and without a saved map to start one on – only the lobby
    await expect(page.locator('#gamePanel')).toContainText('No game is running');
    await expect(page.locator('#gamePanel')).toContainText('Build one in the map maker');
    expect(await state(page)).toMatchObject({ city: '', route: [] });
    await expectStopDots(page, 0);
    for (const hidden of ['#cityInput', '#makerSection', '#busRouteList']) {
        await expect(page.locator(hidden)).toBeHidden();
    }
    await expect(page.locator('summary[data-i18n="sec_radius"]')).toBeHidden();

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
    devices.push(device);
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

// ── Lines and stations outside the play area ──────────────────────────────────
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
        // grey, on the dimming of everything outside the play area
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
    await openSection(page, 'sec_gamezone');
    await page.locator('#gzList [data-act="remove"]').click();
    await expect.poll(async () => (await drawn()).parts).toEqual([1, 0]);
    d = await drawn();
    expect(d.stops.every(([, inside]) => inside)).toBe(true);
    for (const station of [NORD, MITTE, SUED]) {
        await expectDot(page, station, { fill: '#ffffff', ring: d.color });
    }
    await expectPixel(page, 'baseCanvas', NEAR_SUED, [d.color, 0.85]);

    // … and an area that holds the whole line leaves it coloured
    await page.fill('#gzInput', 'Berlin');
    await page.press('#gzInput', 'Enter');
    await expect(page.locator('#gzList .radius-item')).toHaveCount(1);
    await expect.poll(async () => (await drawn()).parts).toEqual([1, 0]);

    // The same holds during a game (the saved map still has the small circle)
    await switchMode(page, 'play');
    await startGame(page, 'Grau', 'pw');
    await expect(lineEntry(page, 'U8')).toContainText('3 stations');
    await expect.poll(async () => (await drawn()).parts).toEqual([1, 1]);
    // (a line drawn anew takes the next colour of the palette)
    d = await drawn();
    expect(d.stops.map(([, inside]) => inside)).toEqual([true, false, false]);
});

// ── Stations and lines on the map ─────────────────────────────────────────────
const KIEZ_VIEW = [
    [52.476, 13.396],
    [52.504, 13.424],
];
const showKiez = (page) =>
    page.evaluate((box) => void map.fitBounds(box, { animate: false }), KIEZ_VIEW);

test('a station shows its lines, whether it is in the play area and coordinates to copy; in a game a click on it is the exact radius centre', async ({
    browser,
}) => {
    // Two lines with the same three stations; the play area is a circle of
    // 0.8 km around the first of them
    await createMap('Kiez', { route: ['U8', 'S1'], gz: ['c:52.50000,13.40000,0.8,Kiez'] });
    const page = await open(browser);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await startGame(page, 'Stationen', 'pw');
    await expect(lineEntry(page, 'U8')).toContainText('3 stations');
    await expect(lineEntry(page, 'S1')).toContainText('3 stations');
    await showKiez(page);
    await expectStopDots(page, 6);

    // The mouse pointer turns into a hand and the station says its name
    const nord = await screenPoint(page, [52.5, 13.4]);
    await page.mouse.move(nord.x + 3, nord.y - 2);
    await expect(page.locator('#map')).toHaveClass(/hs-route-hover/);
    await expect(page.locator('.leaflet-tooltip')).toHaveText('S1 Nord');

    // A click that is a little off still means the station
    await page.mouse.click(nord.x + 3, nord.y - 2);
    await expect(popup(page).locator('.popup-name')).toContainText('S1 Nord');
    await expect(popup(page).locator('.popup-line')).toHaveText(['U8', 'S1']);
    await expect(popup(page).locator('.popup-zone')).toHaveText('✓ Inside the play area');
    await expect(popup(page).locator('.popup-coords')).toContainText('52.50000, 13.40000');
    // … and counts exactly at the station: that is the radius centre now
    expect(await page.evaluate(() => [clickedPoint.lat, clickedPoint.lng])).toEqual([52.5, 13.4]);
    await expect(page.locator('#status')).toHaveText('Centre: S1 Nord');
    await expect(page.locator('#clickCoords')).toContainText('52.500000');

    // Copy puts the coordinates on the clipboard; the popup stays
    await popup(page).getByRole('button', { name: 'Copy' }).click();
    await expect(page.locator('#status')).toHaveText('Copied: 52.50000, 13.40000');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('52.50000, 13.40000');
    await expect(popup(page)).toBeVisible();
    expect(await page.evaluate(() => [clickedPoint.lat, clickedPoint.lng])).toEqual([52.5, 13.4]);

    // A station outside the play area says so; one without a name is a "Stop"
    const mitte = await screenPoint(page, [52.49, 13.41]);
    await page.mouse.click(mitte.x, mitte.y);
    await expect(popup(page).locator('.popup-name')).toContainText('S1 Mitte');
    await expect(popup(page).locator('.popup-zone')).toHaveText('✗ Outside the play area');
    await expect(popup(page).locator('.popup-coords')).toContainText('52.49000, 13.41000');
    const sued = await screenPoint(page, [52.48, 13.42]);
    await page.mouse.click(sued.x, sued.y);
    await expect(popup(page).locator('.popup-name')).toContainText('Stop');
    await expect(page.locator('#status')).toHaveText('Centre: Stop');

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
    const centre = await page.evaluate(() => [clickedPoint.lat, clickedPoint.lng]);
    expect(centre[0]).toBeCloseTo(52.485, 3);
    expect(centre[1]).toBeCloseTo(13.415, 3);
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
    await openSection(page, 'sec_busroutes');
    await page.uncheck('#routeStopsToggle');
    await expectStopDots(page, 0);
    const again = await screenPoint(page, [52.5, 13.4]);
    await page.mouse.click(again.x, again.y);
    await expect(popup(page).locator('.popup-name')).toContainText('Line S1');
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
        await expectPixel(page, 'baseCanvas', [52.503, 13.395], null); // in the area: clear
        await expectPixel(page, 'baseCanvas', [52.4925, 13.395], ['#0d1117', 0.55]); // dimmed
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

    // Zoom buttons, double click, keyboard: an animated zoom step
    expect(await moved('in')).toBe(15);
    await inPlace();

    // The mouse wheel, away from the middle of the map
    const corner = await screenPoint(page, [52.502, 13.393]);
    await page.mouse.move(corner.x, corner.y);
    await page.mouse.wheel(0, 300);
    await expect.poll(() => page.evaluate(() => map.getZoom())).toBeLessThan(15);
    await inPlace();
    await moved('start');

    // While the map is dragged the picture goes along with it …
    const hold = await screenPoint(page, [52.503, 13.41]);
    await page.mouse.move(hold.x, hold.y);
    await page.mouse.down();
    await page.mouse.move(hold.x - 120, hold.y - 60, { steps: 6 });
    await inPlace();
    // … and far beyond what had been painted, the map is still complete
    const centre = () => page.evaluate(() => map.getCenter().lng);
    const lngBefore = await centre();
    await page.mouse.move(hold.x - 760, hold.y - 60, { steps: 20 });
    const lngNow = await centre();
    expect(lngNow).toBeGreaterThan(lngBefore + 0.03);
    await expectPixel(page, 'baseCanvas', [52.4975, lngNow + 0.01], ['#0d1117', 0.55]);
    await expectStopDots(page, 3);
    await page.mouse.up();
    await page.waitForTimeout(400);
    await expectPixel(
        page,
        'baseCanvas',
        await page.evaluate(() => [map.getCenter().lat, map.getCenter().lng]),
        ['#0d1117', 0.55],
    );

    // A window of another size
    await moved('start');
    await page.setViewportSize({ width: 1100, height: 640 });
    await page.waitForTimeout(300);
    await inPlace();
});

test('everything outside the play area is dimmed; areas that overlap add up', async ({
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
    await expect(page.locator('#gzList .radius-item')).toHaveCount(2);
    await page.evaluate(() => void map.setView([52.5, 13.405], 14, { animate: false }));

    const DIM = ['#0d1117', 0.55];
    const WEST_ONLY = [52.5, 13.395];
    const BOTH = [52.5, 13.405];
    const EAST_ONLY = [52.5, 13.415];
    const NEITHER = [52.51, 13.405];
    for (const allowed of [WEST_ONLY, BOTH, EAST_ONLY]) {
        await expectPixel(page, 'baseCanvas', allowed, null);
    }
    await expectPixel(page, 'baseCanvas', NEITHER, DIM);
    await expectOutline(page, [52.5, 13.39]);
    // … which is also what the tools go by
    expect(
        await page.evaluate(
            (places) => places.map(([lat, lng]) => gameZoneContains(lat, lng)),
            [WEST_ONLY, BOTH, EAST_ONLY, NEITHER],
        ),
    ).toEqual([true, true, true, false]);

    // One area less: what only it allowed is out
    await openSection(page, 'sec_gamezone');
    await page.locator('#gzList .radius-item').first().locator('[data-act="remove"]').click();
    await expect(page.locator('#gzList .radius-item')).toHaveCount(1);
    await expectPixel(page, 'baseCanvas', WEST_ONLY, DIM);
    await expectPixel(page, 'baseCanvas', BOTH, null);
    await expectPixel(page, 'baseCanvas', EAST_ONLY, null);
    await expectPixel(page, 'baseCanvas', NEITHER, DIM);

    // No play area: nothing is dimmed
    await page.locator('#gzList [data-act="remove"]').click();
    for (const place of [WEST_ONLY, BOTH, EAST_ONLY, NEITHER]) {
        await expectPixel(page, 'baseCanvas', place, null);
    }
});

// ══ Play ══════════════════════════════════════════════════════════════════════
test('start a game on a saved map, join from a second device with the password, questions sync both ways', async ({
    browser,
}) => {
    await createMap('Berlin', { route: ['U2'] });
    const a = await open(browser);
    // With a saved map a first visit lands in play mode
    expect(await mode(a)).toBe('play');
    await expect(a.locator('#gamePanel')).toContainText('No game is running');
    await startGame(a, 'Berlin Test', 'hunter2');
    await expect(lineEntry(a, 'U2')).toContainText('29 stations');
    await expectStopDots(a, 29);

    // The map of a game is not edited here: no city, no play area, no line input
    await openSection(a, 'sec_busroutes');
    for (const hidden of ['#cityInput', '#gzInput', '#busRouteInput', '#routeCatalog']) {
        await expect(a.locator(hidden)).toBeHidden();
    }
    await expect(lineEntry(a, 'U2').locator('[data-act="remove"]')).toBeHidden();
    await expect(a.locator('#routeStopsToggle')).toBeVisible();
    await expect(a.locator('summary[data-i18n="sec_radius"]')).toBeVisible();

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
    await expectStopDots(b, 29);

    // A draws a radius → appears on B
    await a.evaluate(() => {
        setClickedPoint(L.latLng(52.5, 13.4));
        drawRadius();
    });
    await expect(b.locator('#radiusList .radius-item')).toHaveCount(1);

    // B adds a radius question → appears on A; B removes the radius → gone on A
    await b.evaluate(() => {
        addRadiusQuestion();
        _rqSetCenter(_rqQuestions.at(-1), 52.52, 13.41);
    });
    await expect(a.locator('#rqCards .tent-card')).toHaveCount(1);
    await b.evaluate(() => clearAllRadii());
    await expect(a.locator('#radiusList .radius-item')).toHaveCount(0);
    await expect(a.locator('#rqCards .tent-card')).toHaveCount(1);

    // B reloads: no password prompt again, the game comes from the server
    await reload(b);
    await expect(b.locator('#gamePanel')).toContainText('Berlin Test');
    await expect(b.locator('#rqCards .tent-card')).toHaveCount(1);
    await expect(lineEntry(b, 'U2')).toContainText('29 stations');

    // The line was fetched from Overpass exactly once for both devices
    expect(stack.mock.routeCalls('U2')).toBe(1);
});

test('a plain click on the map sets the radius centre only during a game', async ({ browser }) => {
    await createMap('Berlin');
    const page = await open(browser, { mode: 'maker' });
    await page.mouse.click(800, 400);
    expect(await page.evaluate(() => clickedPoint)).toBeNull();

    await switchMode(page, 'play');
    await startGame(page, 'Klick', 'pw');
    await page.mouse.click(800, 400);
    expect(await page.evaluate(() => clickedPoint)).not.toBeNull();
    // … and leaving the game clears it again
    await switchMode(page, 'maker');
    expect(await page.evaluate(() => clickedPoint)).toBeNull();
});

test('simultaneous edits on two devices are merged, nothing is lost', async ({ browser }) => {
    await createMap('Berlin');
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
    const addRadius = (spec) => (page) =>
        page.evaluate((s) => {
            radiusAddFromSpec(s);
            updatePermalink();
        }, spec);
    await Promise.all([
        addQuestion(52.5)(a),
        addQuestion(52.6)(b),
        addRadius('52.50000,13.40000,2')(a),
        addRadius('52.51000,13.41000,3')(b),
    ]);

    for (const page of [a, b]) {
        await expect(page.locator('#rqCards .tent-card')).toHaveCount(2);
        await expect(page.locator('#radiusList .radius-item')).toHaveCount(2);
        await expect(page.locator('#gameSyncText')).toHaveText('saved');
    }
    const sa = await state(a);
    const sb = await state(b);
    expect(sa.rq.sort()).toEqual(['52.50000,13.40000,1,y', '52.60000,13.40000,1,y']);
    expect(sb.rq.sort()).toEqual(sa.rq.sort());
    expect(sa.r.sort()).toEqual(['52.50000,13.40000,2', '52.51000,13.41000,3']);
    expect(sb.r.sort()).toEqual(sa.r.sort());

    // … and that is what the server holds
    const token = await a.evaluate(() => apiToken());
    const server = await stack.api('game/state', { headers: { Authorization: `Bearer ${token}` } });
    expect(server.data.state.rq.sort()).toEqual(sa.rq.sort());
    expect(server.data.state.r.sort()).toEqual(sa.r.sort());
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

    await expect(lineEntry(a, 'U2')).toContainText('29 stations');
    await expect(a.locator('#status')).toHaveText(
        'Line U8 could not be loaded – retry with ↻ in Transit Lines',
    );
    await expect(lineEntry(a, 'U8')).toHaveClass(/route-failed/);
    expect((await line(a, 'U8')).retries).toBe(3);
    // Not dropped from the game – a hiccup must never delete a line for everyone
    expect((await state(a)).route.sort()).toEqual(['U2', 'U8']);
    const token = await a.evaluate(() => apiToken());
    const server = await stack.api('game/state', { headers: { Authorization: `Bearer ${token}` } });
    expect(server.data.state.route.sort()).toEqual(['U2', 'U8']);

    stack.mock.failRefs.delete('U8');
    await lineEntry(a, 'U8').locator('[data-act="retry"]').click();
    await expect(lineEntry(a, 'U8')).toContainText('3 stations');
    await expectStopDots(a, 32);
});

test('the map of a running game can be changed; questions stay', async ({ browser }) => {
    await createMap('Eins', { route: ['U2'] });
    await createMap('Zwei', { route: ['U8'], layers: ['hospitals'] });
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
    await expect(lineEntry(b, 'U2')).toContainText('29 stations');
    await a.evaluate(() => {
        radiusAddFromSpec('52.50000,13.40000,2');
        updatePermalink();
    });
    await expect(b.locator('#radiusList .radius-item')).toHaveCount(1);

    await a.getByRole('button', { name: 'Change map …' }).click();
    await expect(dialog(a)).toContainText('All questions and answers stay');
    await dialog(a).locator('select[name="map"]').selectOption({ label: 'Zwei' });
    await dialog(a).getByRole('button', { name: 'Use this map' }).click();
    await expect(a.locator('#status')).toHaveText('The game now uses the map “Zwei”');

    for (const page of [a, b]) {
        await expect(lineEntry(page, 'U8')).toContainText('3 stations');
        await expect(lineEntry(page, 'U2')).toHaveCount(0);
        await expect(page.locator('#lyr-hospitals')).toBeChecked();
        await expect(page.locator('#radiusList .radius-item')).toHaveCount(1);
    }
    expect(sorted(await state(b))).toMatchObject({
        route: ['U8'],
        layers: ['hospitals'],
        r: ['52.50000,13.40000,2'],
    });
    // The saved maps themselves are untouched by a game
    expect((await savedMaps()).map((m) => m.name)).toEqual(['Eins', 'Zwei']);
});

test('the "nearest" tools are answered from one data set per kind of POI', async ({ browser }) => {
    await createMap('Berlin');
    const page = await open(browser);
    await startGame(page, 'POI', 'pw');

    await page.evaluate(() => fetchNearestPOIs({ lat: 52.5, lng: 13.4 }));
    await expect(page.locator('#npResult')).toContainText('Klinik Nord');
    await expect(page.locator('#npResult')).toContainText('Hauptbahnhof');
    // One query per kind of POI, for the whole city – none around the point
    const sets = stack.mock.poiCalls();
    expect(sets).toHaveLength(11);
    expect(sets.every((q) => q.includes('(52.11,12.71,52.91,14.14)'))).toBe(true);
    expect(sets.some((q) => q.includes('around:'))).toBe(false);

    // Another point, another tool: nothing is asked again
    await page.evaluate(() => fetchNearestPOIs({ lat: 52.41, lng: 13.49 }));
    await expect(page.locator('#npResult')).toContainText('Klinik Süd');
    const nearest = await page.evaluate(async () => {
        const found = await ncFetchForPoint({ lat: 52.5, lng: 13.4 }, ['hospitals', 'museum']);
        return Object.fromEntries(
            Object.entries(found).map(([key, list]) => [key, list.map((el) => el.tags.name)]),
        );
    });
    expect(nearest.hospitals).toEqual(['Klinik Nord', 'Klinik Süd']);
    expect(nearest.museum).toEqual(['Altes Museum']);
    expect(stack.mock.poiCalls()).toHaveLength(11);

    // A point whose 25 km circle leaves the data sets is asked for directly
    await page.evaluate(() => fetchNearestPOIs({ lat: 52.4, lng: 12.6 }));
    await expect(page.locator('#status')).toHaveText('Comparison complete');
    expect(stack.mock.poiCalls()).toHaveLength(12);
    expect(stack.mock.poiCalls().at(-1)).toContain('around:25000,52.4,12.6');
});

// ── Reset without the password ────────────────────────────────────────────────
test('anyone can reset the game by typing its name; the saved maps stay', async ({ browser }) => {
    await createMap('Berlin', { route: ['U2'] });
    const a = await open(browser);
    await startGame(a, 'Berlin Finale', 'secret');
    await expect(lineEntry(a, 'U2')).toContainText('29 stations');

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
    await expect(c.locator('#busRouteList .radius-item')).toHaveCount(0);
    expect(await state(c)).toMatchObject({ city: '', route: [] });

    // The player is told and is back in the lobby
    await expect(dialog(a)).toContainText('The game was reset');
    await dialog(a).getByRole('button', { name: 'OK' }).click();
    await expect(a.locator('#gamePanel')).toContainText('No game is running');
    await expect(a.locator('#busRouteList .radius-item')).toHaveCount(0);
    expect(await a.evaluate(() => apiToken())).toBeNull();

    // The old game is archived on disk, not destroyed
    const archived = fs.readdirSync(path.join(stack.dataDir, 'archive'));
    expect(archived).toHaveLength(1);

    // The map is still there, and a new game can be started on it right away
    expect((await savedMaps()).map((m) => m.name)).toEqual(['Berlin']);
    await startGame(a, 'Rematch', 'secret2');
    expect((await stack.api('status')).data.game.name).toBe('Rematch');
    await expect(lineEntry(a, 'U2')).toContainText('29 stations');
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

test('hiders see the map of the running game without the password, but none of its questions', async ({
    browser,
}) => {
    const zone = 'c:52.50000,13.40000,3,Mitte';
    await createMap('Berlin', { route: ['U2'], gz: [zone] });
    await createMap('Anders', { route: ['U8'] });
    const a = await open(browser);
    await startGame(a, 'Private', 'pw', { map: 'Berlin' });
    // Questions are asked, a layer is switched on
    await a.evaluate(() => {
        radiusAddFromSpec('52.51234,13.41234,2');
        layerSetWanted('hospitals', true);
        updatePermalink();
    });
    await expect(a.locator('#gameSyncText')).toHaveText('saved');
    await expect.poll(async () => (await stack.api('status')).data.game.version).toBe(2);

    // A hider opens the page: asked once whether they are seeking – they are not
    const c = await open(browser, { wait: 'gate' });
    await expect(dialog(c)).toContainText('Hiding? You need no password');
    await dialog(c).getByRole('button', { name: 'Just view the map' }).click();
    await ready(c);
    await expect(c.locator('#gamePanel')).toContainText('Game Private is running');
    await expect(c.locator('#gamePanel')).toContainText('without the questions');

    // The map is there: city, play area, line, stations …
    await expect(lineEntry(c, 'U2')).toContainText('29 stations');
    expect(await state(c)).toEqual({
        v: 1,
        city: 'Berlin',
        layers: [],
        bnd: [],
        gz: [zone],
        route: ['U2'],
        r: [],
        rq: [],
        tent: [],
    });
    expect(await c.evaluate(() => gameZoneActive())).toBe(true);
    // The hider checks their station: is it in the play area, and where exactly?
    for (const [name, verdict] of [
        ['Alexanderplatz', '✓ Inside the play area'],
        ['Ruhleben', '✗ Outside the play area'],
    ]) {
        const place = await c.evaluate((n) => {
            const stop = Object.values(busRouteItems)[0].stops.find((s) => s.name === n);
            map.setView([stop.lat, stop.lng], 14, { animate: false });
            return [stop.lat, stop.lng];
        }, name);
        const at = await screenPoint(c, place);
        await c.mouse.click(at.x, at.y);
        await expect(popup(c).locator('.popup-name')).toContainText(name);
        await expect(popup(c).locator('.popup-zone')).toHaveText(verdict);
        await expect(popup(c).locator('.popup-coords')).toContainText(
            `${place[0].toFixed(5)}, ${place[1].toFixed(5)}`,
        );
        await expect(popup(c).getByRole('button', { name: 'Copy' })).toBeVisible();
    }
    // (a radius centre is a tool of the seekers)
    expect(await c.evaluate(() => clickedPoint)).toBeNull();
    // … to look at, not to change, and without the tools of the seekers
    await expect(c.locator('summary[data-i18n="sec_busroutes"]')).toBeVisible();
    await expect(c.locator('summary[data-i18n="sec_radius"]')).toBeHidden();
    await expect(c.locator('#busRouteInput')).toBeHidden();
    await openSection(c, 'sec_busroutes');
    await expect(lineEntry(c, 'U2').locator('[data-act="remove"]')).toBeHidden();
    await expect(c.locator('#radiusList .radius-item')).toHaveCount(0);
    expect(await c.evaluate(() => ({ token: apiToken(), inGame: inGame() }))).toEqual({
        token: null,
        inGame: false,
    });

    // The server hands out nothing else without the password
    expect((await stack.api('game/state')).status).toBe(401);
    const shown = (await stack.api('game/map')).data;
    expect(shown).toMatchObject({ name: 'Private', mapVersion: 1 });
    expect(JSON.stringify(shown)).not.toContain('52.51234');
    expect(JSON.stringify(shown)).not.toContain('hospitals');

    // What a hider switches on stays on their device
    await c.evaluate(() => layerSetWanted('museum', true));
    await c.waitForTimeout(700);
    expect((await stack.api('status')).data.game.version).toBe(2);

    // A reload keeps the map and does not ask again
    await reload(c);
    await expect(lineEntry(c, 'U2')).toContainText('29 stations');
    await expect(c.locator('.dlg')).toHaveCount(0);

    // The seekers put the game on another map: the lobby follows
    await a.getByRole('button', { name: 'Change map …' }).click();
    await dialog(a).locator('select[name="map"]').selectOption({ label: 'Anders' });
    await dialog(a).getByRole('button', { name: 'Use this map' }).click();
    await expect(a.locator('#status')).toHaveText('The game now uses the map “Anders”');
    await expect.poll(async () => (await stack.api('status')).data.game.mapVersion).toBe(2);
    await c.evaluate(() => gameWatchStatus());
    await expect(lineEntry(c, 'U8')).toContainText('3 stations');
    await expect(lineEntry(c, 'U2')).toHaveCount(0);
    expect(await state(c)).toMatchObject({ route: ['U8'], gz: [], r: [] });

    // With the password the same device joins – and sees the questions
    await c.getByRole('button', { name: 'Join as seeker …' }).click();
    await joinGame(c, 'pw');
    await ready(c);
    await expect(c.locator('#gameSyncText')).toHaveText('saved');
    await expect(c.locator('#radiusList .radius-item')).toHaveCount(1);
    await expect(c.locator('summary[data-i18n="sec_radius"]')).toBeVisible();
    expect((await state(c)).r).toEqual(['52.51234,13.41234,2']);

    // Leave: back to the lobby and its map, without a password prompt
    await c.getByRole('button', { name: 'Leave' }).click();
    await expect(c.locator('#gamePanel')).toContainText('Game Private is running');
    await expect(c.locator('#status')).toHaveText('Left the game “Private” on this device');
    await expect(c.locator('.dlg')).toHaveCount(0);
    await expect(c.locator('#radiusList .radius-item')).toHaveCount(0);
    await expect(lineEntry(c, 'U8')).toContainText('3 stations');
    expect(await c.evaluate(() => apiToken())).toBeNull();

    // The game goes on for the others
    expect((await stack.api('status')).data.game.name).toBe('Private');
    await expect(a.locator('#gameSyncText')).toHaveText('saved');
    await expect(a.locator('#radiusList .radius-item')).toHaveCount(1);
});

test('removing a question asks first; an empty card and a removal from another device do not', async ({
    browser,
}) => {
    await createMap('Berlin');
    const a = await open(browser);
    await startGame(a, 'Fragen', 'pw');
    const b = await open(browser, { wait: 'gate' });
    await joinGame(b, 'pw');
    await ready(b);

    const questions = {
        r: ['52.50000,13.40000,2', '52.51000,13.41000,1'],
        rq: ['52.52000,13.42000,1.5,y', '52.53000,13.43000,2,n'],
        tent: ['museum,15,km,52.50000,13.40000,0'],
    };
    await a.evaluate((q) => applyState({ ...serialiseState(), ...q }), questions);
    await ready(a);
    await expect(a.locator('#gameSyncText')).toHaveText('saved');
    await expect(b.locator('#radiusList .radius-item')).toHaveCount(2);
    const remove = (page) => dialog(page).getByRole('button', { name: 'Remove', exact: true });
    const cancel = (page) => dialog(page).getByRole('button', { name: 'Cancel' });

    // ── A radius: ✕ asks, "Cancel" keeps it, "Remove" removes it for everyone
    await openSection(a, 'sec_radius');
    const firstRadius = a.locator('#radiusList .radius-item').first();
    await firstRadius.locator('button.danger').click();
    await expect(dialog(a)).toContainText('Remove the radius');
    await expect(dialog(a)).toContainText('removed for everyone');
    await cancel(a).click();
    await expect(a.locator('#radiusList .radius-item')).toHaveCount(2);
    expect((await state(a)).r).toEqual(questions.r);

    await firstRadius.locator('button.danger').click();
    await remove(a).click();
    await expect(a.locator('#radiusList .radius-item')).toHaveCount(1);
    // … and the other device just follows, without being asked anything
    await expect(b.locator('#radiusList .radius-item')).toHaveCount(1);
    await expect(b.locator('.dlg')).toHaveCount(0);
    expect((await state(b)).r).toEqual([questions.r[1]]);

    // ── "Remove all radii"
    await a.getByRole('button', { name: 'Remove all radii' }).click();
    await expect(dialog(a)).toContainText('Remove all 1 radii?');
    await cancel(a).click();
    await expect(a.locator('#radiusList .radius-item')).toHaveCount(1);

    // ── Radius questions: a card without a centre holds nothing and just goes
    await openSection(a, 'sec_rq');
    await a.getByRole('button', { name: '+ Add question' }).click();
    await expect(a.locator('#rqCards .tent-card')).toHaveCount(3);
    await a.locator('#rqCards .tent-card').nth(2).locator('.tent-card-del').click();
    await expect(a.locator('#rqCards .tent-card')).toHaveCount(2);
    await expect(a.locator('.dlg')).toHaveCount(0);
    // … an answered one asks
    await a.locator('#rqCards .tent-card').first().locator('.tent-card-del').click();
    await expect(dialog(a)).toContainText('Remove radius question 1?');
    await cancel(a).click();
    await expect(a.locator('#rqCards .tent-card')).toHaveCount(2);
    await a.locator('#rqCards .tent-card').first().locator('.tent-card-del').click();
    await remove(a).click();
    await expect(a.locator('#rqCards .tent-card')).toHaveCount(1);
    await expect(b.locator('#rqCards .tent-card')).toHaveCount(1);
    expect((await state(b)).rq).toEqual([questions.rq[1]]);

    await a
        .locator('#rqCards')
        .locator('..')
        .getByRole('button', { name: /^Remove all/ })
        .click();
    await expect(dialog(a)).toContainText('Remove all 1 radius questions?');
    await cancel(a).click();
    await expect(a.locator('#rqCards .tent-card')).toHaveCount(1);

    // ── Tentacles
    await openSection(a, 'sec_questions');
    await a.locator('#tentacleCards .tent-card-del').click();
    await expect(dialog(a)).toContainText('Remove tentacle question 1?');
    await cancel(a).click();
    await expect(a.locator('#tentacleCards .tent-card')).toHaveCount(1);
    await a.locator('#tentacleCards .tent-card-del').click();
    await remove(a).click();
    await expect(a.locator('#tentacleCards .tent-card')).toHaveCount(0);
    await expect(b.locator('#tentacleCards .tent-card')).toHaveCount(0);

    // Nothing was lost that was not confirmed
    await expect(a.locator('#gameSyncText')).toHaveText('saved');
    expect(await state(b)).toMatchObject({ r: [questions.r[1]], rq: [questions.rq[1]], tent: [] });
});

// ── Map controls ──────────────────────────────────────────────────────────────
test('the map tools fold into one menu button; the map has no +/- buttons', async ({ browser }) => {
    const page = await open(browser, { mode: 'maker' });
    await chooseCity(page, 'Berlin');
    await expect(page.locator('.leaflet-control-zoom')).toHaveCount(0);

    const tools = ['locateFab', 'layerFab', 'boundaryFab', 'styleFab', 'printFab'];
    const fab = page.locator('#mapMenuFab');
    await expect(fab).toBeVisible();
    await expect(fab).toHaveAttribute('aria-expanded', 'false');
    for (const id of tools) await expect(page.locator('#' + id)).toBeHidden();

    // Unfolded: every tool, with its name
    await fab.click();
    await expect(fab).toHaveAttribute('aria-expanded', 'true');
    for (const id of tools) await expect(page.locator('#' + id)).toBeVisible();
    await expect(page.locator('#styleFab')).toContainText('Choose map style');

    // Choosing a tool folds the menu away and opens the tool
    await page.click('#styleFab');
    await expect(page.locator('#stylePopover')).toBeVisible();
    await expect(page.locator('#styleFab')).toBeHidden();
    await page.locator('#stylePopover button[data-tile="dark"]').click();
    await expect(page.locator('#stylePopover')).toBeHidden();
    expect(await page.evaluate(() => localStorage.getItem('hs.style'))).toBe('dark');

    // The button opens the menu again; a click on the map or Escape folds it
    await fab.click();
    await expect(page.locator('#layerFab')).toBeVisible();
    await page.locator('#map').click({ position: { x: 300, y: 300 } });
    await expect(page.locator('#layerFab')).toBeHidden();
    await fab.click();
    await page.keyboard.press('Escape');
    await expect(page.locator('#layerFab')).toBeHidden();

    // A layer that is switched on shows on the folded button and in the menu
    await fab.click();
    await page.click('#layerFab');
    await expect(page.locator('#layerPanel')).toBeVisible();
    await page.locator('#lyr-hospitals').check();
    await expect(page.locator('#layerFab')).toHaveClass(/lp-active/);
    const borderColor = () => fab.evaluate((el) => getComputedStyle(el).borderTopColor);
    expect(await borderColor()).toBe('rgb(240, 136, 62)');
    await page.locator('#map').click({ position: { x: 300, y: 300 } });
    await expect(page.locator('#layerPanel')).toBeHidden();
    await fab.click();
    await expect(page.locator('#layerFabBadge')).toHaveText('1');
    await fab.click();

    // On a phone the corner holds this one button, and what it opens fits
    await page.setViewportSize({ width: 390, height: 844 });
    const inView = async (selector) => {
        const box = await page.locator(selector).boundingBox();
        return box.x >= 0 && box.y >= 0 && box.x + box.width <= 390 && box.y + box.height <= 844;
    };
    const corner = await fab.boundingBox();
    expect(corner.x + corner.width).toBeGreaterThan(390 - 20);
    expect(corner.width).toBeLessThanOrEqual(48);
    await fab.click();
    expect(await inView('#mapMenuItems')).toBe(true);
    await page.click('#boundaryFab');
    await expect(page.locator('#boundaryPopover')).toBeVisible();
    expect(await inView('#boundaryPopover')).toBe(true);
});

// ── Everything in the map state survives a round trip ─────────────────────────
test('every kind of map content is restored: the setup from a saved map, questions from the game', async ({
    browser,
}) => {
    const setup = {
        city: 'Berlin',
        layers: ['hospitals', 'plz'],
        bnd: ['admin2'],
        gz: [
            'o:R62422',
            'c:52.40000,13.10000,2,Dorf',
            'd:52.50000,13.30000;52.50000,13.40000;52.55000,13.35000',
        ],
        route: ['U2', 'U8'],
    };
    const questions = {
        r: ['52.50000,13.40000,2', '52.51000,13.41000,1,3,i'],
        rq: ['52.52000,13.42000,1.5,y', '52.53000,13.43000,2,n'],
        tent: ['museum,15,km,52.50000,13.40000,0'],
    };
    const none = { r: [], rq: [], tent: [] };
    await createMap('Voll', setup);

    // In the map maker
    const page = await open(browser, { mode: 'maker' });
    await pickMap(page, 'Voll');
    await expect(page.locator('#status')).toHaveText('Map “Voll” opened');
    expect(sorted(await state(page))).toEqual(sorted({ v: 1, ...setup, ...none }));
    await expect(page.locator('#gzList .radius-item')).toHaveCount(3);
    await expect(page.locator('#gzList')).toContainText('Berlin');
    await expect(page.locator('#lyr-hospitals')).toBeChecked();
    await expect(page.locator('#bnd-plz')).toHaveClass(/active/);
    await expect(page.locator('#bnd-admin2')).toHaveClass(/active/);
    await expect(page.locator('#mapStatus')).toHaveText('Saved on the server');

    // In a game, with questions on top
    await switchMode(page, 'play');
    await startGame(page, 'Alles', 'pw');
    expect(sorted(await state(page))).toEqual(sorted({ v: 1, ...setup, ...none }));
    await page.evaluate((q) => applyState({ ...serialiseState(), ...q }), questions);
    await ready(page);
    await expect(page.locator('#radiusList .radius-item')).toHaveCount(2);
    await expect(page.locator('#rqCards .tent-card')).toHaveCount(2);
    await expect(page.locator('#tentacleCards .tent-card')).toHaveCount(1);
    await expect(page.locator('#gameSyncText')).toHaveText('saved');

    // Reload: the same state comes back from the server
    await reload(page);
    expect(sorted(await state(page))).toEqual(sorted({ v: 1, ...setup, ...questions }));
    await expect(page.locator('#rqCards .tent-card')).toHaveCount(2);

    // "Remove all questions" asks first – and leaves the map alone
    await page.getByRole('button', { name: 'Remove all questions' }).click();
    await expect(dialog(page)).toContainText('Remove all 5 questions and answers');
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    expect(sorted(await state(page))).toEqual(sorted({ v: 1, ...setup, ...questions }));
    await page.getByRole('button', { name: 'Remove all questions' }).click();
    await dialog(page).getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(page.locator('#status')).toHaveText('All questions removed');
    expect(sorted(await state(page))).toEqual(sorted({ v: 1, ...setup, ...none }));

    // The map maker never shows a game's questions, and "Empty the map"
    // clears the setup but keeps the city
    await switchMode(page, 'maker');
    expect(sorted(await state(page))).toEqual(sorted({ v: 1, ...setup, ...none }));
    await page.getByRole('button', { name: 'Empty the map' }).click();
    expect(await state(page)).toEqual({
        v: 1,
        city: 'Berlin',
        layers: [],
        bnd: [],
        gz: [],
        route: [],
        ...none,
    });
    await expect(page.locator('#mapStatus')).toHaveText('Unsaved changes');
});
