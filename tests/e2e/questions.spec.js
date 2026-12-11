'use strict';

// Browser tests of what the seekers do all game long: choose a question, send
// it, note the answer – and see on the map and in the list of stations what
// that leaves. On a phone, as the game is played.
//
// The world of these tests (tests/e2e/harness.js): two lines that cross at
// Mitte – T1 from Westend in the west to Marzahn in the east, T2 from
// Nordbahnhof in the north to Lichtenrade in the south – with 0.1° (6.8 km)
// or 0.05° (5.6 km) between neighbouring stations, in a play area that holds
// all of Berlin.

const {
    test,
    expect,
    useStack,
    theStack,
    open,
    ready,
    reload,
    tab,
    dialog,
    state,
    status,
    records,
    createMap,
    NETWORK_MAP,
    STATIONS,
    ALL_STATIONS,
    startGame,
    startNetworkGame,
    synced,
    serverState,
    hud,
    expectCandidates,
    pin,
    compose,
    ask,
    answer,
    expectShaded,
    expectClear,
    expectPixel,
    pixel,
    screenPoint,
    showOnMap,
    popup,
} = require('./helpers');

useStack();
const stack = new Proxy({}, { get: (_, key) => theStack()[key] });

const chip = (page) => page.locator('#chipStations');
const clipboard = (page) => page.evaluate(() => navigator.clipboard.readText());
const without = (...names) => ALL_STATIONS.filter((name) => !names.includes(name));
const askButton = (page) => hud(page).getByRole('button', { name: 'Ask a question' });
const pickRow = (page, key) => page.locator(`#qPickList [data-key="${key}"]`);
const logRows = (page) => page.locator('#qLog .log-row');
// The whole of Berlin on a phone's screen
const overview = (page) => showOnMap(page, STATIONS.Mitte, 10);
// A tap of a finger on a place of the map
async function tapMap(page, place) {
    const at = await screenPoint(page, place);
    await page.touchscreen.tap(at.x, at.y);
}

// Places that are clear of the lines, the stations and every outline drawn
const NORTH_WEST = [52.53, 13.3];
const NORTH_EAST = [52.53, 13.5];
const SOUTH_EAST = [52.44, 13.45];
const NEAR_MITTE = [52.51, 13.42];

// ══ One question, from the choice to the answer ═══════════════════════════════
test('a question is chosen, sent and answered: the picker, the card on the map, the text for the hider, the answer', async ({
    browser,
}) => {
    const page = await startNetworkGame(browser);
    await pin(page, STATIONS.Mitte, 'Mitte');

    // The picker: where the seekers are and the categories of this game size
    await askButton(page).click();
    await expect(page.locator('body')).toHaveClass(/sheet-open/);
    await expect(page.locator('#qWhere')).toContainText('From the pin at Mitte');
    await expect(page.locator('#qCats [data-cat]')).toHaveText([
        /Matching/,
        /Measuring/,
        /Thermometer/,
        /Radar/,
        /Tentacles/,
        /Photos/,
    ]);
    await page.click('#qCats [data-cat="radar"]');
    await expect(page.locator('#qCatInfo')).toContainText('Are you within ___ of me?');
    await expect(page.locator('#qCatInfo')).toContainText(
        'Hider draws 2, keeps 1 · 5 min to answer',
    );
    await expect(page.locator('#qPickList [data-key]')).toHaveCount(10);
    // A row is the question and nothing else. Which one is worth asking is
    // for the seekers to work out, as with a paper map: 3 miles around Mitte
    // hold Mitte alone, 5 miles half of the stations, 25 miles all of them –
    // and the picker says none of that.
    await expect(pickRow(page, 'radar:3')).toHaveText('3 mi (4.83 km)');
    await expect(pickRow(page, 'radar:5')).toHaveText('5 mi (8.05 km)');
    await expect(pickRow(page, 'radar:25')).toHaveText('25 mi (40.2 km)');
    await expect(page.locator('#qPickList .badge')).toHaveCount(0);
    await expect(page.locator('#qPickList')).not.toContainText(
        /★|best|left|stations?\b|nothing new/i,
    );

    // The card of the question, on the map
    await pickRow(page, 'radar:3').click();
    await expect(page.locator('body')).not.toHaveClass(/sheet-open/);
    const card = hud(page).locator('.hud-card');
    await expect(card.locator('.hud-title')).toContainText('Radar: 3 mi (4.83 km)');
    await expect(card.locator('.hud-sentence')).toHaveText('Are you within 3 mi (4.83 km) of me?');
    await expect(card.locator('.where')).toContainText('From the pin at Mitte');
    await expect(card.locator('.hud-cost')).toHaveText('Hider draws 2, keeps 1 · 5 min to answer');
    // … and it does not say what an answer would leave either
    await expect(card).not.toContainText(/\d+ left|stations? left|nothing new/i);
    // … its circle is in view above the card
    const view = await page.evaluate(() => {
        const bounds = map.getBounds();
        return { south: bounds.getSouth(), north: bounds.getNorth(), zoom: map.getZoom() };
    });
    expect(view.north).toBeGreaterThan(52.5 + 0.044);
    expect(view.south).toBeLessThan(52.5 - 0.044);
    expect(view.zoom).toBeGreaterThanOrEqual(10);

    // "Ask": the sentence is on the clipboard for the chat with the hider,
    // and the card now waits for the answer with the clock running
    await card.locator('[data-act="q-ask"]').click();
    await expect(status(page)).toHaveText('Question copied – send it to the hider.');
    expect(await clipboard(page)).toBe('Are you within 3 mi (4.83 km) of me?');
    await expect(card.locator('.log-num')).toHaveText('1');
    await expect(card.locator('.timer')).toHaveText(/^4:5\d$/);
    await expect(card.locator('.timer')).not.toHaveClass(/over/);
    await expect(card.locator('.answers [data-a]')).toHaveText(['Yes', 'No']);
    await expect(page.locator('#tabBadgeQ')).toHaveText('●');
    await expect(askButton(page)).toHaveCount(0);
    // … "Copy" gives the sentence again
    await page.evaluate(() => navigator.clipboard.writeText(''));
    await card.getByRole('button', { name: 'Copy' }).click();
    await expect(status(page)).toHaveText('Copied');
    expect(await clipboard(page)).toBe('Are you within 3 mi (4.83 km) of me?');
    // nothing is ruled out before the answer
    await expect(chip(page)).toHaveText('🚉 9 / 9');

    // "No": Mitte is out, the circle is shaded
    await answer(page, 'no');
    await expect(status(page)).toHaveText('1 station ruled out · 8 left');
    await expect(chip(page)).toHaveText('🚉 8 / 9');
    await expectCandidates(page, without('Mitte'));
    await expect(askButton(page)).toBeVisible();
    await expect(page.locator('#tabBadgeQ')).toHaveText('');
    await overview(page);
    await expectShaded(page, NEAR_MITTE);
    await expectClear(page, NORTH_WEST);

    // The Questions page keeps what was asked
    await tab(page, 'questions');
    await expect(logRows(page)).toHaveCount(1);
    await expect(logRows(page)).toContainText('Radar: 3 mi (4.83 km)');
    await expect(logRows(page)).toContainText('No');
    await expect(logRows(page)).toContainText('ruled out 1');
    await synced(page);
    expect(records(await serverState(page), 'q')).toMatchObject([
        { k: 'radar:3', at: [52.5, 13.4], a: 'no' },
    ]);
});

test('an answer can be changed, hidden on the map and deleted – deleting asks first', async ({
    browser,
}) => {
    const page = await startNetworkGame(browser);
    await pin(page, STATIONS.Mitte, 'Mitte');
    await ask(page, 'radar:3');
    await answer(page, 'no');
    await expectCandidates(page, without('Mitte'));

    // The hider corrects the answer: the entry of the log has the buttons
    await tab(page, 'questions');
    await logRows(page).click();
    const detail = page.locator('#qLog .log-detail');
    await expect(detail.locator('.hud-sentence')).toHaveText(
        'Are you within 3 mi (4.83 km) of me?',
    );
    await expect(detail.locator('.answers .active')).toHaveText('No');
    await detail.locator('.answers [data-a="yes"]').click();
    await expect(detail.locator('.answers .active')).toHaveText('Yes');
    await expect(status(page)).toHaveText('7 stations ruled out · 1 left');
    await expectCandidates(page, ['Mitte']);
    await expect(logRows(page)).toContainText('ruled out 8');
    await tab(page, 'map');
    await overview(page);
    await expectShaded(page, NORTH_WEST);
    await expectClear(page, NEAR_MITTE);

    // "Hide on the map" takes the shading away, not the answer
    await tab(page, 'questions');
    await detail.getByRole('button', { name: 'Hide on the map' }).click();
    await expect(logRows(page)).toContainText('hidden');
    await expectCandidates(page, ['Mitte']);
    await tab(page, 'map');
    await expectClear(page, NORTH_WEST);
    await tab(page, 'questions');
    await detail.getByRole('button', { name: 'Show on the map' }).click();
    await expect(logRows(page)).not.toContainText('hidden');
    await tab(page, 'map');
    await expectShaded(page, NORTH_WEST);

    // "Go to it" shows the question on the map
    await showOnMap(page, [52.4, 13.2], 13);
    await tab(page, 'questions');
    await detail.getByRole('button', { name: 'Go to it' }).click();
    await expect(page.locator('body')).not.toHaveClass(/sheet-open/);
    expect(
        await page.evaluate(() => map.getBounds().pad(-0.2).contains([52.5, 13.4])),
        'the question is in view',
    ).toBe(true);

    // "Delete" asks first
    await tab(page, 'questions');
    await detail.getByRole('button', { name: 'Delete' }).click();
    await expect(dialog(page)).toContainText(
        'Delete “Radar: 3 mi (4.83 km)” and everything it ruled out?',
    );
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(logRows(page)).toHaveCount(1);
    await expectCandidates(page, ['Mitte']);

    await detail.getByRole('button', { name: 'Delete' }).click();
    await dialog(page).getByRole('button', { name: 'Remove' }).click();
    await expect(logRows(page)).toHaveCount(0);
    await expect(page.locator('#qLog')).toContainText('Nothing asked yet.');
    await expect(chip(page)).toHaveText('🚉 9 / 9');
    await synced(page);
    expect((await serverState(page)).q).toEqual([]);
    await tab(page, 'map');
    await expectClear(page, NORTH_WEST);
});

test('an answered question leaves the line it cut the map with, and nothing else – "Go to it" shows where it was asked from', async ({
    browser,
}) => {
    const RADAR = '#58a6ff';
    const page = await startNetworkGame(browser);
    // Asked from a place beside the lines, where nothing else is painted
    await pin(page, NEAR_MITTE);
    await ask(page, 'radar:3');
    await overview(page);
    // … which is marked while the question is open
    await expectPixel(page, 'topCanvas', NEAR_MITTE, RADAR);
    await answer(page, 'no');
    // The seekers move on (their own pin goes with them)
    await pin(page, SOUTH_EAST);
    await overview(page);

    // What the answer did to the map stays: the circle, shaded, with its line
    const edge = await page.evaluate(
        ([lat, lng]) => geoDest(lat, lng, 90, 3 * 1609.344),
        NEAR_MITTE,
    );
    const lineAt = async (place) => {
        const [r, g, b, a] = await pixel(page, 'baseCanvas', place);
        if (a < 100 || b < r + 60) return 'no line';
        return a >= 254 ? 'bold' : 'plain';
    };
    await expectShaded(page, NEAR_MITTE);
    await expectClear(page, NORTH_WEST);
    await expect.poll(() => lineAt(edge)).toBe('plain');
    // … and nothing marks the middle of it
    const marks = [{}, { dx: 7 }, { dx: -7 }, { dy: 7 }, { dy: -7 }];
    for (const offset of marks) await expectPixel(page, 'topCanvas', NEAR_MITTE, null, offset);

    // "Go to it" picks the question out: its number where it was asked from,
    // and its line stands out from the others
    await tab(page, 'questions');
    await logRows(page).click();
    const goTo = page.locator('#qLog .log-detail').getByRole('button', { name: 'Go to it' });
    await expect(goTo).not.toHaveClass(/active/);
    await goTo.click();
    await expect(page.locator('body')).not.toHaveClass(/sheet-open/);
    for (const offset of marks.slice(1)) {
        await expectPixel(page, 'topCanvas', NEAR_MITTE, RADAR, offset);
    }
    await expect.poll(() => lineAt(edge)).toBe('bold');
    await tab(page, 'questions');
    await expect(goTo).toHaveClass(/active/);
    await tab(page, 'map');
    await expectPixel(page, 'topCanvas', NEAR_MITTE, RADAR, { dx: 7 });

    // A tap on the map lets go of it
    await tapMap(page, [52.52, 13.44]);
    for (const offset of marks) await expectPixel(page, 'topCanvas', NEAR_MITTE, null, offset);
    await expect.poll(() => lineAt(edge)).toBe('plain');
    await expectShaded(page, NEAR_MITTE);
    await tab(page, 'questions');
    await expect(goTo).not.toHaveClass(/active/);

    // … and so does putting the next question together
    await goTo.click();
    await expectPixel(page, 'topCanvas', NEAR_MITTE, RADAR, { dx: 7 });
    await compose(page, 'radar:1');
    await hud(page).locator('[data-act="q-cancel"]').click();
    await overview(page);
    for (const offset of marks) await expectPixel(page, 'topCanvas', NEAR_MITTE, null, offset);
    expect(await page.evaluate(() => qMarked)).toBe(null);
});

// ══ The kinds of questions ════════════════════════════════════════════════════
test('matching: the nearest place of a kind – and the players say what counts as one', async ({
    browser,
}) => {
    const page = await startNetworkGame(browser);
    await pin(page, STATIONS.Mitte, 'Mitte');

    // Museum West and Museum Ost share the city between them, but for the
    // north, which has the Currywurst-Museum. One far outside the play area
    // is not a museum of this game.
    await compose(page, 'matching:museum');
    const card = hud(page).locator('.hud-card');
    await expect(card.locator('.hud-title')).toContainText('Matching: Museum');
    await expect(card.locator('.hud-ref')).toHaveText(/^Your nearest: Museum Ost \(8\.\d+ km\)$/);
    await card.locator('[data-act="q-ask"]').click();
    await expect(card.locator('.timer')).toBeVisible();
    // the hider is told which museum is meant – in the seekers' words
    expect(await clipboard(page)).toMatch(
        /^Is your nearest museum the same as my nearest museum\?\nMy nearest: Museum Ost \(8\.\d+ km\)$/,
    );
    await answer(page, 'yes');
    const east = ['Lichtenrade', 'Marzahn', 'Mitte', 'Ostbahnhof', 'Tempelhof'];
    await expectCandidates(page, east);
    await overview(page);
    await expectShaded(page, NORTH_WEST);
    await expectClear(page, [52.48, 13.5]);

    // The places of the map, on the "More" page
    await tab(page, 'more');
    const museums = page.locator('.place-kind', {
        has: page.locator('[data-act="pl-open"][data-kind="museum"]'),
    });
    await expect(museums.locator('.item-sub')).toHaveText('3');
    await museums.locator('[data-act="pl-open"]').click();
    await expect(museums.locator('.place-row .item-text')).toHaveText([
        'Currywurst-Museum',
        'Museum Ost',
        'Museum West',
    ]);

    // "Doesn't count": the north now has Museum Ost as its nearest, too
    await museums.locator('.place-row', { hasText: 'Currywurst-Museum' }).click();
    await expect(page.locator('body')).not.toHaveClass(/sheet-open/);
    await expect(popup(page).locator('.popup-name')).toContainText('Currywurst-Museum');
    await expect(popup(page).locator('.popup-type')).toHaveText(/^Museum · 11\.\d km from you$/);
    await popup(page).getByRole('button', { name: "Doesn't count" }).click();
    await expect(popup(page).locator('.popup-verdict')).toHaveText('Does not count in this game');
    expect((await state(page)).px).toEqual(['museum:n5003']);
    await expectCandidates(page, [...east, 'Gesundbrunnen', 'Nordbahnhof']);
    await tab(page, 'more');
    await expect(museums.locator('.item-sub')).toHaveText('2 · 1 struck off');
    await expect(museums.locator('.place-row.off')).toHaveText(/Currywurst-Museum/);
    // … and "Counts again" takes it back
    await museums.locator('.place-row', { hasText: 'Currywurst-Museum' }).click();
    await popup(page).getByRole('button', { name: 'Counts again' }).click();
    await expect(popup(page).locator('.popup-verdict')).toHaveCount(0);
    expect((await state(page)).px).toEqual([]);
    await expectCandidates(page, east);

    // "Add a missing place": a museum at Tempelhof is now the seekers'
    // nearest – and that of the three stations around it
    await tab(page, 'more');
    await page.click('#placeAddBtn');
    await expect(dialog(page).locator('select[name="kind"]')).toHaveValue('museum');
    await dialog(page).getByRole('button', { name: 'Place it on the map' }).click();
    await expect(dialog(page).locator('.dlg-error')).toBeVisible();
    await dialog(page).locator('input[name="name"]').fill('Flughafenmuseum');
    await dialog(page).getByRole('button', { name: 'Place it on the map' }).click();
    await expect(page.locator('body')).not.toHaveClass(/sheet-open/);
    await expect(hud(page)).toContainText('Tap the map where the place is');
    await overview(page);
    await tapMap(page, [52.452, 13.41]);
    await expect(status(page)).toHaveText('“Flughafenmuseum” added');
    await expect(askButton(page)).toBeVisible();
    const added = records(await state(page), 'pa');
    expect(added).toMatchObject([{ kind: 'museum', name: 'Flughafenmuseum' }]);
    expect(added[0].at[0]).toBeCloseTo(52.452, 2);
    expect(added[0].at[1]).toBeCloseTo(13.41, 2);
    await expectCandidates(page, ['Lichtenrade', 'Mitte', 'Tempelhof']);

    // The corrections are part of the game, for every seeker
    await synced(page);
    expect(records(await serverState(page), 'pa')).toMatchObject([{ name: 'Flughafenmuseum' }]);

    // … and a place that was added can be removed again
    await tab(page, 'more');
    await expect(museums.locator('.place-row .item-text').first()).toHaveText('Currywurst-Museum');
    await museums.locator('.place-row', { hasText: 'Flughafenmuseum' }).click();
    await expect(popup(page).locator('.popup-name')).toContainText('Flughafenmuseum');
    await popup(page).getByRole('button', { name: 'Remove' }).click();
    await expect(page.locator('.leaflet-popup')).toHaveCount(0);
    expect((await state(page)).pa).toEqual([]);
    await expectCandidates(page, east);
});

test('measuring and administrative divisions; what the map cannot work out is noted and left to the seekers', async ({
    browser,
}) => {
    const page = await startNetworkGame(browser);
    await pin(page, STATIONS.Mitte, 'Mitte');
    const card = hud(page).locator('.hud-card');

    // Berlin as a whole tells nothing (and the card leaves that to the
    // seekers); its quarters do (level 10: the 3rd division of this map).
    // Mitte lies in "Nordost".
    await compose(page, 'matching:adm1');
    await expect(card.locator('.hud-ref')).toHaveText('You are in Berlin.');
    await expect(card).not.toContainText(/nothing new|left/i);
    await card.locator('[data-act="q-cancel"]').click();
    await expect(card).toHaveCount(0);

    await compose(page, 'matching:adm3');
    await expect(card.locator('.hud-sentence')).toHaveText(
        'Is your 3rd administrative division the same as mine?',
    );
    await expect(card.locator('.hud-ref')).toHaveText('You are in Nordost.');
    await card.locator('[data-act="q-ask"]').click();
    await expect(card.locator('.timer')).toBeVisible();
    expect(await clipboard(page)).toBe(
        'Is your 3rd administrative division the same as mine?\nI am in Nordost.',
    );
    await answer(page, 'yes');
    const northEast = ['Gesundbrunnen', 'Marzahn', 'Mitte', 'Nordbahnhof', 'Ostbahnhof'];
    await expectCandidates(page, northEast);
    await overview(page);
    await expectShaded(page, NORTH_WEST);
    await expectShaded(page, SOUTH_EAST);
    await expectClear(page, NORTH_EAST);

    // Hospitals in the north and in the south, both 8.9 km from Mitte: the
    // stations of T2 are closer to one, those of T1 further – and Mitte itself
    // could be either
    await compose(page, 'measuring:hospital');
    await expect(card.locator('.hud-ref')).toHaveText(
        /^You are 8\.9 km from the nearest one \(Klinik (Nord|Süd)\)\.$/,
    );
    await card.locator('[data-act="q-ask"]').click();
    await expect(card.locator('.timer')).toBeVisible();
    expect(await clipboard(page)).toMatch(
        /^Compared to me, are you closer to or further from a hospital\?\nI am 8\.9 km from the nearest one \(Klinik (Nord|Süd)\)\.$/,
    );
    await answer(page, 'further');
    await expect(status(page)).toHaveText('2 stations ruled out · 3 left');
    await expectCandidates(page, ['Marzahn', 'Mitte', 'Ostbahnhof']);

    // The river runs 2.2 km north of all three; the seekers are told how
    // far they are from it themselves
    await pin(page, STATIONS.Gesundbrunnen, 'Gesundbrunnen');
    await compose(page, 'measuring:water');
    await expect(card.locator('.hud-ref')).toHaveText('You are 3.34 km away from it.');
    await card.locator('[data-act="q-cancel"]').click();

    // A question about streets is beyond the map: it is asked and noted all
    // the same, and rules out nothing by itself
    await compose(page, 'matching:street');
    await expect(card.locator('.hud-note.info')).toContainText('The map cannot work this one out.');
    await card.locator('[data-act="q-ask"]').click();
    await answer(page, 'no');
    await expect(status(page)).toHaveText('No station ruled out · 3 left');
    await tab(page, 'questions');
    await expect(logRows(page)).toHaveCount(3);
    await expect(logRows(page).first()).toContainText('Matching: Street or path');
    await expect(logRows(page).first()).toContainText('not on the map');
    // … the seekers rule out by hand what the answer tells them
    await tab(page, 'stations');
    await page.locator('#stList .item', { hasText: 'Marzahn' }).first().click();
    await popup(page).getByRole('button', { name: 'Rule out' }).click();
    await expectCandidates(page, ['Mitte', 'Ostbahnhof']);
    await expect(chip(page)).toHaveText('🚉 2 / 9');
});

test('thermometer: the seekers start, travel, and ask on arrival', async ({ browser }) => {
    // This phone knows where it is
    const page = await startNetworkGame(browser, { at: STATIONS.Mitte });
    const moveTo = (lat, lng) =>
        page.context().setGeolocation({ latitude: lat, longitude: lng, accuracy: 8 });

    // Choosing a question switches the location on
    await compose(page, 'thermometer:0.5');
    const card = hud(page).locator('.hud-card');
    await expect(card.locator('.where')).toContainText('From my location (±8 m)');
    await expect(card.locator('.hud-sentence')).toHaveText(
        "I've just travelled at least ½ mi (805 m). Am I hotter or colder?",
    );
    await expect(card.locator('.hud-note.info')).toContainText(
        'Tell the hider where you start, then travel at least ½ mi (805 m) as the crow flies.',
    );
    await card.getByRole('button', { name: 'Start here' }).click();
    await expect(status(page)).toHaveText(
        'Thermometer started – your starting point is copied for the hider.',
    );
    expect(await clipboard(page)).toBe('Thermometer, ½ mi (805 m): we start at 52.5, 13.4');

    // On the way: how far it still is. Nothing is asked yet, so other
    // questions can be – but not a second thermometer.
    await expect(card.locator('.hud-title')).toContainText('Thermometer: ½ mi (805 m)');
    await expect(card.locator('.hud-ref')).toHaveText('0 m of 805 m travelled');
    await expect(card.locator('.hud-note.need')).toHaveText(
        '805 m to go, in a straight line from the start.',
    );
    await expect(card.locator('[data-act="q-arrive"]')).toBeDisabled();
    await expect(page.locator('#tabBadgeQ')).toHaveText('');
    await expect(askButton(page)).toBeVisible();
    await compose(page, 'thermometer:3');
    await expect(card.locator('.hud-note.need')).toHaveText('A thermometer is already on its way.');
    await expect(card.locator('[data-act="q-ask"]')).toBeDisabled();
    await card.locator('[data-act="q-cancel"]').click();

    // (the phone losing its position for a moment – as it does when it is
    // told a new one here – does not switch the location off)
    await moveTo(52.5, 13.405);
    await expect(card.locator('.hud-ref')).toHaveText(/^33\d m of 805 m travelled$/);
    await expect(page.locator('#locateBtn')).toHaveClass(/geo-active/);
    await expect(card.locator('.hud-note.need')).toHaveText(
        /^46\d m to go, in a straight line from the start\.$/,
    );
    await expect(card.locator('[data-act="q-arrive"]')).toBeDisabled();

    // Arrived, 1.35 km to the east: everything east of the middle is hotter
    await moveTo(52.5, 13.42);
    await expect(card.locator('.hud-ref')).toHaveText('1.35 km of 805 m travelled');
    await expect(card).not.toContainText(/\d+ left|Hotter|Colder/);
    await expect(card.locator('[data-act="q-arrive"]')).toBeEnabled();
    await card.locator('[data-act="q-arrive"]').click();
    await expect(status(page)).toHaveText('Question copied – send it to the hider.');
    expect(await clipboard(page)).toBe(
        "I've just travelled at least ½ mi (805 m). Am I hotter or colder?\n52.5, 13.4 → 52.5, 13.42",
    );
    await expect(card.locator('.timer')).toHaveText(/^4:5\d$/);
    await expect(card.locator('.answers [data-a]')).toHaveText(['Hotter', 'Colder']);
    await answer(page, 'hotter');
    await expectCandidates(page, ['Marzahn', 'Ostbahnhof']);
    await overview(page);
    await expectShaded(page, NORTH_WEST);
    await expectClear(page, NORTH_EAST);
    await tab(page, 'questions');
    await expect(logRows(page)).toContainText('Thermometer: ½ mi (805 m)');
    await expect(logRows(page)).toContainText('Hotter');
    await expect(logRows(page)).toContainText('ruled out 7');

    // The journey is not left lying on the map – the line between hotter and
    // colder is. "Go to it" brings the way back: start, end and the line
    // between them.
    const THERMO = '#f85149';
    const HALFWAY = [52.5, 13.41];
    const END = [52.5, 13.42];
    const closeUp = () => showOnMap(page, HALFWAY, 14);
    await tab(page, 'map');
    await closeUp();
    await expectPixel(page, 'topCanvas', HALFWAY, null);
    await expectPixel(page, 'topCanvas', END, null, { dx: 7 });
    await tab(page, 'questions');
    await logRows(page).click();
    await page.locator('#qLog .log-detail').getByRole('button', { name: 'Go to it' }).click();
    await closeUp();
    await expectPixel(page, 'topCanvas', HALFWAY, THERMO);
    await expectPixel(page, 'topCanvas', END, THERMO, { dx: 7 });
    await tapMap(page, [52.506, 13.41]);
    await expectPixel(page, 'topCanvas', HALFWAY, null);
    await expectPixel(page, 'topCanvas', END, null, { dx: 7 });

    // Underground: a position that is minutes old is called that
    await page.evaluate(() => {
        geoPosition.at = Date.now() - 3 * 60000;
        qAskOpen();
    });
    await expect(page.locator('#qWhere')).toContainText('From my last known location (3 min ago)');
});

test('tentacles: the places within reach are the answers', async ({ browser }) => {
    const page = await startNetworkGame(browser);
    await pin(page, STATIONS.Mitte, 'Mitte');
    const card = hud(page).locator('.hud-card');

    // No museum within a mile of Mitte …
    await compose(page, 'tentacles:museum');
    await expect(card.locator('.hud-note.info')).toHaveText(
        'There is nothing within reach of you. The hider would still draw.',
    );
    await card.locator('[data-act="q-cancel"]').click();

    // … but two of the three cinemas
    await page.evaluate(() => qAskOpen());
    await page.click('#qCats [data-cat="tentacles"]');
    await expect(page.locator('#qCatInfo')).toContainText('Hider draws 4, keeps 2');
    await expect(page.locator('#qPickList [data-key]')).toHaveCount(4);
    await expect(pickRow(page, 'tentacles:cinema')).toContainText(
        '1 mi (1.61 km) · 2 within reach',
    );
    await pickRow(page, 'tentacles:cinema').click();
    await expect(card.locator('.hud-title')).toContainText('Tentacles: Movie theater');
    await expect(card.locator('.hud-ref')).toHaveText('2 within reach: Kino Nord, Kino Süd');
    await expect(card.locator('.hud-cost')).toContainText('Hider draws 4, keeps 2');
    await card.locator('[data-act="q-ask"]').click();
    await expect(card.locator('.timer')).toBeVisible();
    // the hider gets the list to choose from
    const sent = await clipboard(page);
    expect(sent.split('\n')).toHaveLength(2);
    expect(sent).toContain('1 mi (1.61 km)');
    expect(sent.split('\n')[1]).toBe('Kino Nord · Kino Süd');
    await expect(card.locator('.answers .answer')).toHaveText([
        /Kino Nord/,
        /Kino Süd/,
        /Not within reach/,
        /Another place …/,
    ]);

    // "Not within reach": the hider is more than a mile away
    await answer(page, 'none');
    await expectCandidates(page, without('Mitte'));
    await overview(page);
    await expectShaded(page, [52.505, 13.41]);
    await expectClear(page, NORTH_WEST);

    // A cinema: the hider is within the mile, and nearest to that one
    await tab(page, 'questions');
    await logRows(page).click();
    const detail = page.locator('#qLog .log-detail');
    await detail.locator('[data-a="p:n5021"]').click();
    await expect(logRows(page)).toContainText('Kino Nord');
    await expectCandidates(page, ['Mitte']);

    // A place the map does not know still says "within reach"
    await detail.locator('[data-act="q-other"]').click();
    await dialog(page).locator('input[name="name"]').fill('Kino International');
    await dialog(page).getByRole('button', { name: 'OK' }).click();
    await expect(logRows(page)).toContainText('Kino International');
    await expect(detail.locator('.answers .active')).toHaveText('Kino International');
    await expectCandidates(page, ['Mitte']);
    expect(records(await state(page), 'q')).toMatchObject([
        { k: 'tentacles:cinema', a: 'p:?', an: 'Kino International' },
    ]);
});

test('questions about the transit line, the name of the station and a distance of choice take what the seekers enter', async ({
    browser,
}) => {
    const page = await startNetworkGame(browser);
    await pin(page, STATIONS.Mitte, 'Mitte');
    const card = hud(page).locator('.hud-card');

    // The line: both lines stop at Mitte, the seekers say which they ride
    await compose(page, 'matching:line');
    await expect(card.locator('#qInLine option')).toHaveText(['— choose —', 'T1', 'T2']);
    await expect(card.locator('.hud-note.need').last()).toHaveText(
        'Choose the line you are riding.',
    );
    await expect(card.locator('[data-act="q-ask"]')).toBeDisabled();
    await card.locator('#qInLine').selectOption('T1');
    await expect(card.locator('.hud-sentence')).toHaveText(
        'Would my train stop at your station? I am riding line T1.',
    );
    await card.locator('[data-act="q-ask"]').click();
    await expect(card.locator('.timer')).toBeVisible();
    expect(await clipboard(page)).toBe('Would my train stop at your station? I am riding line T1.');
    await answer(page, 'no');
    await expectCandidates(page, ['Gesundbrunnen', 'Lichtenrade', 'Nordbahnhof', 'Tempelhof']);

    // The length of the name: of the station the seekers are at – or of the
    // one they type
    await pin(page, STATIONS.Nordbahnhof, 'Nordbahnhof');
    await compose(page, 'matching:namelen');
    await expect(card.locator('#qInSt')).toHaveValue('Nordbahnhof');
    await expect(card.locator('.hud-ref')).toHaveText('Nordbahnhof has 11 characters.');
    await card.locator('#qInSt').fill('Tempelhof');
    await expect(card.locator('.hud-ref')).toHaveText('Tempelhof has 9 characters.');
    // typing does not throw the cursor out of the field
    await expect(card.locator('#qInSt')).toBeFocused();
    await card.locator('[data-act="q-ask"]').click();
    await expect(card.locator('.timer')).toBeVisible();
    expect(await clipboard(page)).toContain('Tempelhof');
    expect(await clipboard(page)).toContain('9');
    await answer(page, 'yes');
    await expectCandidates(page, ['Tempelhof']);

    // A radar of any size
    await compose(page, 'radar:choose');
    await expect(card.locator('.hud-note.need').last()).toHaveText('Enter a distance.');
    await expect(card.locator('[data-act="q-ask"]')).toBeDisabled();
    await card.locator('#qInM').fill('6,5');
    await expect(card.locator('.hud-sentence')).toHaveText('Are you within 6.5 km of me?');
    await expect(card.locator('#qInM')).toBeFocused();
    await expect(card.locator('[data-act="q-ask"]')).toBeEnabled();
    await card.locator('[data-act="q-ask"]').click();
    await expect(card.locator('.timer')).toBeVisible();
    expect(records(await state(page), 'q').at(-1)).toMatchObject({ k: 'radar:choose', m: 6500 });
});

// ══ What the hider can do instead of answering ════════════════════════════════
test('veto, randomize and "can\'t answer" are noted; asking the same again costs more', async ({
    browser,
}) => {
    const page = await startNetworkGame(browser);
    await pin(page, STATIONS.Mitte, 'Mitte');
    const card = hud(page).locator('.hud-card');

    // Veto: asked and paid for, but nothing learnt
    await ask(page, 'radar:5');
    await card.getByRole('button', { name: 'Veto' }).click();
    await expect(card).toHaveCount(0);
    await expect(chip(page)).toHaveText('🚉 9 / 9');
    await tab(page, 'questions');
    await expect(logRows(page)).toContainText('Vetoed');
    await expect(logRows(page)).not.toContainText('ruled out');

    // The picker remembers; asking it again doubles the hider's cards
    await page.evaluate(() => qAskOpen());
    await page.click('#qCats [data-cat="radar"]');
    await expect(pickRow(page, 'radar:5')).toContainText('asked 1×');
    await expect(page.locator('#qPickList .badge', { hasText: 'asked' })).toHaveCount(1);
    await pickRow(page, 'radar:5').click();
    await expect(card.locator('.hud-cost')).toHaveText(
        'Hider draws 2, keeps 1 – 2 times over, it was asked before · 5 min to answer',
    );
    await card.locator('[data-act="q-ask"]').click();
    await expect(card.locator('.timer')).toBeVisible();

    // Randomize: this one does not count; another radar that was not asked
    // yet is drawn in its place and ready to be asked
    await card.getByRole('button', { name: 'Randomize' }).click();
    await expect(status(page)).toHaveText(/^Randomized: /);
    await expect(card.locator('.hud-note.info').first()).toContainText(
        'Picked at random for the Randomize card.',
    );
    await expect(card.locator('.hud-title')).toContainText('Radar: ');
    await expect(card.locator('.hud-title')).not.toContainText('Radar: 5 mi');
    await expect(card.locator('[data-act="q-ask"]')).toBeVisible();
    await card.locator('[data-act="q-cancel"]').click();
    await tab(page, 'questions');
    await expect(logRows(page)).toHaveCount(2);
    await expect(logRows(page).first()).toContainText('Randomized');
    await page.evaluate(() => qAskOpen());
    await page.click('#qCats [data-cat="radar"]');
    await expect(pickRow(page, 'radar:5')).toContainText('asked 1×');

    // A photo has its own answers and more time; what it must show is said
    await page.click('#qCats [data-cat="photos"]');
    await expect(page.locator('#qCatInfo')).toContainText(
        'Hider draws 1, keeps 1 · 10 min to answer',
    );
    await expect(page.locator('#qPickList [data-key]')).toHaveCount(14);
    await pickRow(page, 'photos:tree').click();
    await expect(card.locator('.hud-hint')).toHaveText('The whole tree has to be in the picture.');
    await card.locator('[data-act="q-ask"]').click();
    expect(await clipboard(page)).toBe(
        'Send a photo of a tree.\nThe whole tree has to be in the picture.',
    );
    await expect(card.locator('.timer')).toHaveText(/^9:5\d$/);
    await expect(card.locator('.answers [data-a]')).toHaveText([/Photo received/, /Can't answer/]);
    await expect(card.locator('.hud-more button')).toHaveText(['Veto', 'Randomize']);
    // (a photo rules out nothing by itself: no word about stations)
    await answer(page, 'sent');
    await expect(card).toHaveCount(0);
    await expect(status(page)).not.toContainText('ruled out');

    // "Can't answer"
    await ask(page, 'matching:museum');
    await card.getByRole('button', { name: "Can't answer" }).click();
    await expect(card).toHaveCount(0);
    await tab(page, 'questions');
    await expect(logRows(page)).toHaveCount(4);
    await expect(logRows(page).first()).toContainText("Can't answer");
    expect(records(await state(page), 'q').map((r) => r.a)).toEqual([
        'veto',
        'rand',
        'sent',
        'cannot',
    ]);
    await expect(chip(page)).toHaveText('🚉 9 / 9');
});

test('a question that waits for its answer can be withdrawn; only one is asked at a time', async ({
    browser,
}) => {
    const page = await startNetworkGame(browser);
    await pin(page, STATIONS.Mitte, 'Mitte');
    const card = hud(page).locator('.hud-card');
    await ask(page, 'radar:3');

    // The Questions page shows the same card; a second question has to wait
    await tab(page, 'questions');
    await expect(page.locator('#qPending .hud-title')).toContainText('Radar: 3 mi');
    await page.evaluate(() => qDraftOpen('radar:5'));
    await expect(card.locator('.hud-note.need')).toHaveText(
        'Wait for the answer to question 1 first.',
    );
    await expect(card.locator('[data-act="q-ask"]')).toBeDisabled();
    await card.locator('[data-act="q-cancel"]').click();

    // Withdraw: asked by mistake
    await card.getByRole('button', { name: 'Withdraw' }).click();
    await expect(dialog(page)).toContainText('Delete “Radar: 3 mi (4.83 km)”');
    await dialog(page).getByRole('button', { name: 'Remove' }).click();
    await expect(askButton(page)).toBeVisible();
    expect((await state(page)).q).toEqual([]);
    await page.evaluate(() => qAskOpen());
    await page.click('#qCats [data-cat="radar"]');
    await expect(pickRow(page, 'radar:3')).not.toContainText('asked');
});

test('answers that cannot all be true are called out', async ({ browser }) => {
    const page = await startNetworkGame(browser);
    await pin(page, STATIONS.Mitte, 'Mitte');
    await ask(page, 'radar:3');
    await answer(page, 'yes');
    await expectCandidates(page, ['Mitte']);
    await expect(chip(page)).not.toHaveClass(/alarm/);

    // "Within 3 miles of Marzahn" as well? No station is both.
    await pin(page, STATIONS.Marzahn, 'Marzahn');
    await ask(page, 'radar:3');
    await answer(page, 'yes');
    await expect(status(page)).toHaveText(
        'No station fits all the answers – one of them must be wrong.',
    );
    await expect(status(page)).toHaveClass(/error/);
    await expect(chip(page)).toHaveText('🚉 0 / 9');
    await expect(chip(page)).toHaveClass(/alarm/);
    await chip(page).click();
    await expect(page.locator('#stSummary')).toContainText(
        'No station fits all the answers – one of them must be wrong.',
    );
    await expect(page.locator('#stList')).not.toContainText('Nothing found');

    // Correcting the answer clears it up
    await tab(page, 'questions');
    await logRows(page).first().click();
    await page.locator('#qLog .log-detail .answers [data-a="no"]').click();
    await expectCandidates(page, ['Mitte']);
    await expect(chip(page)).toHaveText('🚉 1 / 9');
    await expect(chip(page)).not.toHaveClass(/alarm/);
});

// ══ Where the seekers are ═════════════════════════════════════════════════════
test('the seekers are where the phone is, or where they put the pin: on the map or on a station', async ({
    browser,
}) => {
    const page = await startNetworkGame(browser, { at: STATIONS.Zoo });
    const where = page.locator('#qWhere');

    // Nothing yet: the picker asks for it
    await askButton(page).click();
    await expect(where).toContainText('Where are you? Switch on your location or set a pin.');
    await page.click('#qCats [data-cat="radar"]');
    await expect(pickRow(page, 'radar:3')).toBeVisible();

    // A pin on a station takes the station's name and place
    await where.getByRole('button', { name: 'Set a pin' }).click();
    await expect(page.locator('body')).not.toHaveClass(/sheet-open/);
    await expect(hud(page)).toContainText('Tap the map – or a station – where the seekers are');
    await overview(page);
    await tapMap(page, STATIONS.Mitte);
    expect(await page.evaluate(() => qPosition())).toEqual({
        lat: 52.5,
        lng: 13.4,
        src: 'pin',
        label: 'Mitte',
    });
    await expect(page.locator('.leaflet-popup')).toHaveCount(0);
    await expect(askButton(page)).toBeVisible();
    await askButton(page).click();
    await expect(where).toContainText('From the pin at Mitte');

    // "Move pin", anywhere else – and changing one's mind
    await where.getByRole('button', { name: 'Move pin' }).click();
    await hud(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(askButton(page)).toBeVisible();
    expect((await page.evaluate(() => qPosition())).label).toBe('Mitte');
    await askButton(page).click();
    await where.getByRole('button', { name: 'Move pin' }).click();
    await tapMap(page, NORTH_WEST);
    const moved = await page.evaluate(() => qPosition());
    expect(moved.src).toBe('pin');
    expect(moved.label).toBeNull();
    expect(moved.lat).toBeCloseTo(52.53, 2);
    expect(moved.lng).toBeCloseTo(13.3, 2);
    await askButton(page).click();
    await expect(where).toContainText('From the pin');
    await expect(where).not.toContainText('Mitte');

    // "Use GPS": the phone's own position, at the Zoo
    await where.getByRole('button', { name: 'Use GPS' }).click();
    await expect(where).toContainText('From my location (±8 m)');
    await expect(where.getByRole('button', { name: 'Use GPS' })).toHaveCount(0);
    expect(await page.evaluate(() => qPosition())).toMatchObject({
        lat: 52.5,
        lng: 13.3,
        src: 'gps',
    });
    // from the Zoo, 3 miles hold the Zoo alone
    await pickRow(page, 'radar:3').click();
    await hud(page).locator('[data-act="q-ask"]').click();
    await answer(page, 'yes');
    await expectCandidates(page, ['Zoo']);

    // The location button on the map switches it off again
    await page.click('#locateBtn');
    await expect(status(page)).toHaveText('Location switched off');
    expect(await page.evaluate(() => qPosition())).toBeNull();
});

// ══ When the map data is missing ══════════════════════════════════════════════
test('a question whose map data cannot be loaded says so and can be retried', async ({
    browser,
}) => {
    const page = await startNetworkGame(browser);
    await pin(page, STATIONS.Mitte, 'Mitte');
    stack.mock.flags.failPlaces = true;
    await compose(page, 'matching:museum');
    const card = hud(page).locator('.hud-card');
    await expect(card.locator('.hud-note.failed')).toContainText(
        'The map data for this could not be loaded.',
        { timeout: 30_000 },
    );
    await expect(card.locator('.hud-ref')).toHaveCount(0);

    stack.mock.flags.failPlaces = false;
    await card.locator('[data-act="q-retry"]').click();
    await expect(card.locator('.hud-ref')).toContainText('Your nearest: Museum Ost');
    await expect(card.locator('.hud-note.failed')).toHaveCount(0);
});

// ══ The size of the game ══════════════════════════════════════════════════════
async function startSizedGame(browser, size) {
    await createMap('Netz ' + size, { ...NETWORK_MAP, size });
    const page = await open(browser, { phone: true });
    await startGame(page, 'Runde', 'pw');
    await expect.poll(() => page.evaluate(() => stationList.length)).toBe(9);
    return page;
}
async function countQuestions(page) {
    const counts = {};
    await page.evaluate(() => qAskOpen());
    for (const cat of await page
        .locator('#qCats [data-cat]')
        .evaluateAll((chips) => chips.map((c) => c.dataset.cat))) {
        await page.click(`#qCats [data-cat="${cat}"]`);
        counts[cat] = await page.locator('#qPickList [data-key]').count();
    }
    return counts;
}

test('a small game has no tentacles and fewer photos', async ({ browser }) => {
    const page = await startSizedGame(browser, 'S');
    expect(await countQuestions(page)).toEqual({
        matching: 20,
        measuring: 20,
        thermometer: 2,
        radar: 10,
        photos: 6,
    });
    await tab(page, 'game');
    await expect(page.locator('#roundCard')).toContainText('Start the hiding period (30 min)');
    await expect(page.locator('#mapFacts')).toContainText('58 questions');
});

test('a large game has every question, longer photo times, and the tentacle of the transit lines', async ({
    browser,
}) => {
    const page = await startSizedGame(browser, 'L');
    expect(await countQuestions(page)).toEqual({
        matching: 20,
        measuring: 20,
        thermometer: 4,
        radar: 10,
        tentacles: 8,
        photos: 18,
    });
    await expect(page.locator('#qCatInfo')).toContainText('20 min to answer');
    await tab(page, 'game');
    await expect(page.locator('#roundCard')).toContainText('Start the hiding period (180 min)');
    await expect(page.locator('#mapFacts')).toContainText('80 questions');

    // "Which metro line within 15 miles are you closest to?" – the stations
    // of T2 alone are nearest to T2
    await pin(page, STATIONS.Mitte, 'Mitte');
    await compose(page, 'tentacles:metro');
    const card = hud(page).locator('.hud-card');
    await expect(card.locator('.hud-title')).toContainText('Tentacles: Metro lines');
    await expect(card.locator('.hud-ref')).toHaveText('Within reach: T1, T2');
    await card.locator('[data-act="q-ask"]').click();
    await expect(card.locator('.timer')).toBeVisible();
    expect((await clipboard(page)).split('\n')[1]).toBe('T1 · T2');
    await expect(card.locator('.answers [data-a]')).toHaveText([
        /Line T1/,
        /Line T2/,
        /Not within reach/,
    ]);
    await answer(page, 'l:T1');
    await expectCandidates(page, ['Marzahn', 'Mitte', 'Ostbahnhof', 'Westend', 'Zoo']);
    await tab(page, 'questions');
    await expect(logRows(page)).toContainText('Line T1');
});

// ══ The screen ════════════════════════════════════════════════════════════════
const overflow = (page) =>
    page.evaluate(() => ({
        page: document.documentElement.scrollWidth - window.innerWidth,
        sheet:
            document.getElementById('sheetBody').scrollWidth -
            document.getElementById('sheetBody').clientWidth,
    }));
const box = (page, selector) =>
    page.evaluate((s) => {
        const r = document.querySelector(s).getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width };
    }, selector);

test('on a phone the map fills the screen and the pages are a sheet over it; nothing is wider than the screen', async ({
    browser,
}) => {
    const page = await startNetworkGame(browser);
    await pin(page, STATIONS.Mitte, 'Mitte');

    // The map, the chips, the card and the tab bar – no sheet
    await expect(page.locator('#sheet')).not.toBeInViewport();
    expect((await box(page, '#map')).width).toBe(390);
    await expect(page.locator('#tabbar')).toBeInViewport();
    await expect(page.locator('#tabbar button:visible')).toHaveText([
        /Map/,
        /Questions/,
        /Stations/,
        /Game/,
        /More/,
    ]);
    const bar = await box(page, '#tabbar');
    expect((await box(page, '#hud')).bottom).toBeLessThanOrEqual(bar.top + 1);

    // Every page is a sheet over the lower part of the map, never wider than
    // the screen; the card on the map makes way for it
    for (const name of ['questions', 'stations', 'game', 'more']) {
        await tab(page, name);
        await expect(page.locator('body')).toHaveClass(/sheet-open/);
        await expect(page.locator(`#tabbar [data-tab="${name}"]`)).toHaveClass(/active/);
        await expect(hud(page)).toBeHidden();
        expect(await overflow(page), name).toEqual({ page: 0, sheet: 0 });
        const sheet = await box(page, '#sheet');
        expect(sheet.width).toBe(390);
        expect(sheet.top).toBeGreaterThan(100);
        // … and the map is the part that is left
        expect((await box(page, '#map')).bottom).toBeLessThanOrEqual(sheet.top + 1);
    }

    // The picker takes the whole screen: four categories to a row, every
    // question a row to tap
    await page.evaluate(() => qAskOpen());
    await expect(page.locator('body')).toHaveClass(/sheet-full/);
    expect(await overflow(page)).toEqual({ page: 0, sheet: 0 });
    const chips = await page
        .locator('#qCats .cat')
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top));
    expect(chips).toHaveLength(7);
    expect(new Set(chips.slice(0, 4)).size).toBe(1);
    expect(chips[4]).toBeGreaterThan(chips[0]);
    // … and every name fits its chip, on one line
    const names = await page.locator('#qCats .cat').evaluateAll((els) =>
        els.map((el) => ({
            name: el.textContent.trim(),
            fits: el.scrollWidth <= el.clientWidth,
            lines: Math.round(
                el.lastElementChild.getBoundingClientRect().height /
                    parseFloat(getComputedStyle(el.lastElementChild).lineHeight),
            ),
        })),
    );
    for (const chip of names) expect(chip, chip.name).toMatchObject({ fits: true, lines: 1 });
    for (const cat of ['matching', 'measuring', 'photos']) {
        await page.click(`#qCats [data-cat="${cat}"]`);
        expect(await overflow(page), cat).toEqual({ page: 0, sheet: 0 });
    }
    const row = await box(page, '#qPickList [data-key]');
    expect(row.bottom - row.top).toBeGreaterThanOrEqual(44);

    // A question that waits: the card stays inside the screen, its buttons
    // are big enough for a thumb
    await page.click('#qCats [data-cat="tentacles"]');
    await pickRow(page, 'tentacles:cinema').click();
    await hud(page).locator('[data-act="q-ask"]').click();
    await expect(hud(page).locator('.timer')).toBeVisible();
    const card = await box(page, '#hud .hud-card');
    expect(card.left).toBeGreaterThanOrEqual(0);
    expect(card.right).toBeLessThanOrEqual(390);
    expect(card.top).toBeGreaterThanOrEqual(0);
    expect(card.bottom).toBeLessThanOrEqual(bar.top + 1);
    for (const height of await hud(page)
        .locator('.answers .answer')
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))) {
        expect(height).toBeGreaterThanOrEqual(44);
    }
    expect((await overflow(page)).page).toBe(0);

    // "Map" puts the sheet away
    await tab(page, 'questions');
    await page.click('#tabbar [data-tab="map"]');
    await expect(page.locator('body')).not.toHaveClass(/sheet-open/);
    await expect(hud(page)).toBeVisible();
});

test('on a wide screen the pages are a column beside the map', async ({ browser }) => {
    const page = await startNetworkGame(browser, { phone: false });
    await pin(page, STATIONS.Mitte, 'Mitte');

    const sheet = await box(page, '#sheet');
    expect(sheet.left).toBe(0);
    expect(sheet.width).toBe(400);
    expect((await box(page, '#map')).left).toBe(400);
    await expect(page.locator('#tabbar [data-tab="map"]')).toBeHidden();

    // The card of a question and a page are on the screen together
    await ask(page, 'radar:3');
    await tab(page, 'stations');
    await expect(hud(page).locator('.timer')).toBeVisible();
    await expect(page.locator('#stList')).toBeVisible();
    expect((await box(page, '#hud .hud-card')).left).toBeGreaterThanOrEqual(400);
    await answer(page, 'yes');
    await expect(page.locator('#stSummary')).toHaveText(/^\s*1\s*of 9 stations still possible\s*$/);
    expect(await overflow(page)).toEqual({ page: 0, sheet: 0 });
});

test('the game speaks German, too', async ({ browser }) => {
    const page = await startNetworkGame(browser);
    await pin(page, STATIONS.Mitte, 'Mitte');
    await tab(page, 'more');
    // (the page starts over in the other language)
    await Promise.all([page.waitForEvent('load'), page.click('#langPicker [data-lang="de"]')]);
    await ready(page);
    await expect.poll(() => page.evaluate(() => stationList.length)).toBe(9);
    await pin(page, STATIONS.Mitte, 'Mitte');
    await expect(hud(page).getByRole('button', { name: 'Frage stellen' })).toBeVisible();

    await compose(page, 'radar:3');
    const card = hud(page).locator('.hud-card');
    await expect(card.locator('.hud-sentence')).toHaveText(
        'Bist du innerhalb von 3 mi (4.83 km) um mich?',
    );
    await card.getByRole('button', { name: 'Fragen', exact: true }).click();
    await expect(card.locator('.answers [data-a]')).toHaveText([/Ja/, /Nein/]);
    await answer(page, 'yes');
    await expect(status(page)).toHaveText('8 Stationen ausgeschlossen · 1 übrig');

    await ask(page, 'matching:museum');
    expect(await clipboard(page)).toContain('Mein nächster Ort: Museum Ost');
    // … and stays German after a reload
    await reload(page);
    await expect(hud(page).locator('.hud-title')).toContainText('Museum');
    await expect(hud(page).locator('.hud-label')).toHaveText('Die Antwort:');
});
