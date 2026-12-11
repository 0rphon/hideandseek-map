'use strict';

// Browser tests of what goes on around the questions: the clock of a round,
// the results of the rounds played, and the curses that change what
// may be asked.

const {
    test,
    expect,
    useStack,
    open,
    ready,
    tab,
    dialog,
    state,
    status,
    records,
    STATIONS,
    joinGame,
    startNetworkGame,
    synced,
    serverState,
    hud,
    expectCandidates,
    pin,
    compose,
    ask,
    answer,
} = require('./helpers');

useStack();

const chip = (page) => page.locator('#chipStations');
const clock = (page) => page.locator('#chipClock');
const round = (page) => page.locator('#roundCard');
const cards = (page) => page.locator('#cardsCard');
const pickRow = (page, key) => page.locator(`#qPickList [data-key="${key}"]`);
const MIN = 60000;

// ══ The clock ═════════════════════════════════════════════════════════════════
test('the clock of a round: hiding period, seeking, late answers, a pause, found – and the result', async ({
    browser,
}) => {
    const page = await startNetworkGame(browser);
    await pin(page, STATIONS.Mitte, 'Mitte');
    await expect(clock(page)).toHaveText('⏱ Round');

    // The chip of the clock opens the Game page. Who hides, then the hiding
    // period of this game size.
    await clock(page).click();
    await expect(round(page).locator('h2')).toHaveText('Round');
    await page.fill('#roundHider', 'Ada');
    await page.locator('#roundHider').blur();
    await round(page).getByRole('button', { name: 'Start the hiding period (60 min)' }).click();
    await expect(round(page).locator('h2')).toHaveText('Hiding period · Ada');
    await expect(round(page).locator('.clock')).toHaveText(/^59:5\d$/);
    await expect(round(page)).toContainText('Seeking starts at');
    await expect(clock(page)).toHaveText(/^🙈 59:5\d$/);
    expect(records(await state(page), 'rd')).toMatchObject([{ id: 'round', hider: 'Ada' }]);

    // A second seeker has the same clock
    await synced(page);
    const other = await open(browser, { wait: 'gate', phone: true });
    await joinGame(other, 'pw');
    await ready(other);
    await expect(clock(other)).toHaveText(/^🙈 59:[45]\d$/);

    // The hiding period ran out twenty minutes ago
    await page.evaluate((min) => {
        roundPut({ h0: Date.now() - 80 * min, s0: Date.now() - 20 * min });
    }, MIN);
    await expect(round(page).locator('h2')).toHaveText('Seeking · Ada');
    await expect(round(page).locator('.clock')).toHaveText(/^20:0\d$/);
    await expect(round(page)).toContainText('Seeking since');
    await expect(clock(page)).toHaveText(/^⏱ 20:0\d$/);
    await expect(clock(other)).toHaveText(/^⏱ 20:[01]\d$/);

    // A question asked eight minutes ago has five to be answered: the three
    // minutes since do not count against the hider, and the clock stands
    // still until the answer is there
    await page.evaluate((min) => {
        qPut({ id: qNewId(), k: 'radar:5', at: [52.5, 13.4], t0: Date.now() - 8 * min });
    }, MIN);
    await tab(page, 'map');
    await expect(hud(page).locator('.timer')).toHaveText(/^\+3:0\d$/);
    await expect(hud(page).locator('.timer')).toHaveClass(/over/);
    await expect(clock(page)).toHaveText(/^⏱ 1[67]:\d\d$/);
    await answer(page, 'yes');
    await clock(page).click();
    await expect(round(page)).toContainText(
        /Stopped for 3:[01]\d in all while the hider's answers were late\./,
    );
    await expect(round(page).locator('.clock')).toHaveText(/^1[67]:\d\d$/);

    // A pause by hand – it began five minutes ago
    await round(page).getByRole('button', { name: 'Pause the clock' }).click();
    await expect(round(page).locator('h2')).toHaveText('Paused · Ada');
    await expect(clock(page)).toHaveText(/^⏸ 1[67]:\d\d$/);
    await page.evaluate((min) => roundPut({ p0: Date.now() - 5 * min }), MIN);
    await expect(round(page).locator('.clock')).toHaveText(/^1[12]:\d\d$/);
    await round(page).getByRole('button', { name: 'Resume' }).click();
    await expect(round(page).locator('h2')).toHaveText('Seeking · Ada');
    await expect(round(page).locator('.clock')).toHaveText(/^1[12]:\d\d$/);

    // Found! The clock stops; the time bonus of the hider's cards is added
    await round(page).getByRole('button', { name: 'Found!' }).click();
    await expect(round(page).locator('h2')).toHaveText('Found · Ada');
    await expect(clock(page)).toHaveText(/^🏁 1[12]:\d\d$/);
    const found = await round(page).locator('.clock').textContent();
    await page.waitForTimeout(1500);
    await expect(round(page).locator('.clock')).toHaveText(found);
    await page.fill('#roundBonus', '15');
    await page.locator('#roundBonus').blur();
    await expect(round(page)).toContainText(/Total: 2[67]:\d\d/);
    // … "Not found after all" lets it run on
    await round(page).getByRole('button', { name: 'Not found after all' }).click();
    await expect(round(page).locator('h2')).toHaveText('Seeking · Ada');
    await round(page).getByRole('button', { name: 'Found!' }).click();
    await expect(round(page)).toContainText(/Total: 2[67]:\d\d/);

    // The result is kept; the next round starts with nothing asked
    await expect(page.locator('#resultsCard')).toBeHidden();
    await round(page).getByRole('button', { name: 'Save the result, next round …' }).click();
    await expect(dialog(page)).toContainText('Start a new round?');
    await expect(dialog(page)).toContainText('The result is saved.');
    await dialog(page).getByRole('button', { name: 'New round' }).click();
    await expect(status(page)).toHaveText('New round');
    await expect(page.locator('#resultsCard')).toContainText(/🏆 Ada · 2[67]:\d\d/);
    await expect(page.locator('#resultsCard')).toContainText(
        /1[12]:\d\d \+ 15 min bonus · questions asked: 1/,
    );
    await expect(round(page).locator('h2')).toHaveText('Round');
    await expect(clock(page)).toHaveText('⏱ Round');
    await expect(chip(page)).toHaveText('🚉 9 / 9');
    expect(await state(page)).toMatchObject({ q: [], out: [], ban: [], rd: [] });
    await synced(page);
    const saved = await serverState(page);
    expect(saved.q).toEqual([]);
    expect(records(saved, 'res')).toMatchObject([{ hider: 'Ada', bonus: 15, n: 1 }]);
    await expect(clock(other)).toHaveText('⏱ Round');
    await expect(chip(other)).toHaveText('🚉 9 / 9');

    // A result can be deleted – that asks first
    await page.locator('#resultsCard [data-act="rd-result-del"]').click();
    await expect(dialog(page)).toContainText('Delete this result?');
    await dialog(page).getByRole('button', { name: 'Remove' }).click();
    await expect(page.locator('#resultsCard')).toBeHidden();
    expect((await state(page)).res).toEqual([]);
});

test('seeking can start right away; a round can be thrown away without a result', async ({
    browser,
}) => {
    const page = await startNetworkGame(browser);
    await pin(page, STATIONS.Mitte, 'Mitte');
    await ask(page, 'radar:3');
    await answer(page, 'yes');
    await expectCandidates(page, ['Mitte']);

    await tab(page, 'game');
    await round(page).getByRole('button', { name: 'Seeking starts now' }).click();
    await expect(round(page).locator('h2')).toHaveText('Seeking');
    await expect(clock(page)).toHaveText(/^⏱ 0:0\d$/);
    // … the clock ticks
    await expect(clock(page)).toHaveText(/^⏱ 0:0[2-9]$/);

    // "New round …" warns that nothing is kept
    await round(page).getByRole('button', { name: 'New round …' }).click();
    await expect(dialog(page)).toContainText('The result is not saved.');
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(round(page).locator('h2')).toHaveText('Seeking');
    await expect(chip(page)).toHaveText('🚉 1 / 9');

    await round(page).getByRole('button', { name: 'New round …' }).click();
    await dialog(page).getByRole('button', { name: 'New round' }).click();
    await expect(round(page).locator('h2')).toHaveText('Round');
    await expect(chip(page)).toHaveText('🚉 9 / 9');
    await expect(page.locator('#resultsCard')).toBeHidden();
    expect(await state(page)).toMatchObject({ q: [], rd: [], res: [] });

    // The hiding period can be stopped again, too
    await round(page)
        .getByRole('button', { name: /Start the hiding period/ })
        .click();
    await expect(round(page).locator('h2')).toHaveText('Hiding period');
    await round(page).getByRole('button', { name: 'Stop the clock' }).click();
    await expect(round(page).locator('h2')).toHaveText('Round');
    await expect(clock(page)).toHaveText('⏱ Round');
});

// ══ Curses ════════════════════════════════════════════════════════════════════
test("curses block questions and categories (Drained Brain); the dice are the players' own", async ({
    browser,
}) => {
    const page = await startNetworkGame(browser);
    await pin(page, STATIONS.Mitte, 'Mitte');
    await tab(page, 'game');
    // Nothing here rolls a die: the players have real ones
    await expect(cards(page).locator('h2')).toHaveText('Curses');
    await expect(cards(page)).not.toContainText(/🎲|\bdie\b|dice/i);
    await expect(cards(page).locator('[data-act="rd-die"], .die')).toHaveCount(0);

    // Drained Brain: the picker turns into a list to tick off
    await cards(page)
        .getByRole('button', { name: /Drained Brain/ })
        .click();
    await expect(page.locator('#qCatInfo')).toContainText(
        'Tap the questions a curse has blocked (Drained Brain).',
    );
    await expect(page.locator('#qWhere')).toBeEmpty();
    await page.click('#qCats [data-cat="radar"]');
    await pickRow(page, 'radar:3').click();
    await pickRow(page, 'radar:5').click();
    await expect(pickRow(page, 'radar:3')).toHaveClass(/banned/);
    await expect(pickRow(page, 'radar:5')).toContainText('🚫');
    await expect(page.locator('#qPickList .banned')).toHaveCount(2);
    // … a second tap frees a question again
    await pickRow(page, 'radar:5').click();
    await expect(page.locator('#qPickList .banned')).toHaveCount(1);
    // … and a whole category can go
    await page.click('#qCats [data-cat="photos"]');
    await page.getByRole('button', { name: 'Block all of Photos' }).click();
    await expect(
        page.getByRole('button', { name: 'All of Photos is blocked – tap to free it' }),
    ).toBeVisible();
    await expect(page.locator('#qCats [data-cat="photos"]')).toContainText('🚫');
    await expect(page.locator('#qPickList .banned')).toHaveCount(14);
    expect((await state(page)).ban.sort()).toEqual(['cat:photos', 'radar:3']);
    // no card was opened by all the tapping
    await expect(hud(page).locator('.hud-card')).toHaveCount(0);

    // Back to asking: what is blocked says so and cannot be chosen
    await page.click('#qCats [data-act="q-banmode"]');
    await expect(page.locator('#qCatInfo')).toContainText('A curse blocks this category.');
    await pickRow(page, 'photos:tree').click();
    await expect(status(page)).toHaveText('A curse blocks this question.');
    await expect(page.locator('body')).toHaveClass(/sheet-open/);
    await page.click('#qCats [data-cat="radar"]');
    await pickRow(page, 'radar:3').click();
    await expect(status(page)).toHaveText('A curse blocks this question.');
    await expect(hud(page).locator('.hud-card')).toHaveCount(0);
    // … the others can
    await pickRow(page, 'radar:5').click();
    await expect(hud(page).locator('.hud-card')).toBeVisible();
    await hud(page).locator('[data-act="q-cancel"]').click();

    // The Game page lists the curses; ✕ lifts one – for every seeker
    await tab(page, 'game');
    await expect(cards(page).locator('.item')).toHaveText([
        /🚫 Radar: 3 mi \(4\.83 km\)/,
        /🚫 All of Photos/,
    ]);
    await synced(page);
    expect((await serverState(page)).ban.sort()).toEqual(['cat:photos', 'radar:3']);
    await cards(page).locator('.item', { hasText: 'Radar: 3 mi' }).locator('button').click();
    await cards(page).locator('.item', { hasText: 'All of Photos' }).locator('button').click();
    await expect(cards(page).locator('.item')).toHaveCount(0);
    expect((await state(page)).ban).toEqual([]);
    await compose(page, 'radar:3');
});

test('Overflowing Chalice makes the next three questions dearer; Spotty Memory blocks a category at random after every question', async ({
    browser,
}) => {
    const page = await startNetworkGame(browser);
    await pin(page, STATIONS.Mitte, 'Mitte');
    const card = hud(page).locator('.hud-card');

    // Overflowing Chalice
    await tab(page, 'game');
    await cards(page)
        .getByRole('button', { name: /Overflowing Chalice/ })
        .click();
    await expect(cards(page).locator('.item')).toHaveText([
        /Overflowing Chalice: one more card for 3 more question\(s\)/,
    ]);
    await compose(page, 'radar:5');
    await expect(card.locator('.hud-cost')).toHaveText('Hider draws 3, keeps 1 · 5 min to answer');
    await card.locator('[data-act="q-ask"]').click();
    await answer(page, 'yes');
    expect((await state(page)).ban).toEqual(['chalice:2']);
    await tab(page, 'game');
    await expect(cards(page).locator('.item')).toContainText('2 more question(s)');
    await cards(page).locator('.item button').click();
    await expect(cards(page).locator('.item')).toHaveCount(0);
    await compose(page, 'radar:3');
    await expect(card.locator('.hud-cost')).toHaveText('Hider draws 2, keeps 1 · 5 min to answer');
    await card.locator('[data-act="q-cancel"]').click();

    // Spotty Memory: a die blocks one category, and is rolled again after
    // every question. It is the seekers' die: they say what came up, the app
    // keeps note of it and rolls nothing itself.
    const blocked = async () => {
        const ban = (await state(page)).ban;
        expect(ban).toContain('spotty');
        const cats = ban.filter((entry) => entry.startsWith('cat:'));
        expect(cats).toHaveLength(1);
        expect(ban).toHaveLength(2);
        return cats[0].slice(4);
    };
    const choice = cards(page).locator('.spotty');
    await tab(page, 'game');
    await cards(page)
        .getByRole('button', { name: 'Spotty Memory: block the category you rolled …' })
        .click();
    await expect(choice).toContainText('Roll your die. Which category did it pick?');
    await expect(choice.locator('button')).toHaveText([
        /Matching/,
        /Measuring/,
        /Thermometer/,
        /Radar/,
        /Tentacles/,
        /Photos/,
    ]);
    // (asking which one blocks nothing yet)
    expect((await state(page)).ban).toEqual([]);
    await choice.locator('[data-cat="thermometer"]').click();
    await expect(status(page)).toHaveText('Spotty Memory now blocks Thermometer.');
    expect(await blocked()).toBe('thermometer');
    await expect(choice).toHaveCount(0);
    await expect(cards(page).locator('.item')).toHaveCount(1);
    await expect(cards(page).locator('.item')).toContainText(
        'All of Thermometer (Spotty Memory – roll again after every question)',
    );
    // the picker shows it
    await page.evaluate(() => qAskOpen());
    await expect(page.locator('#qCats [data-cat="thermometer"]')).toContainText('🚫');

    // After a question the seekers are reminded to roll again. What is
    // blocked stays as it is until they say what the die shows now.
    await compose(page, 'radar:1');
    await card.locator('[data-act="q-ask"]').click();
    await expect(status(page)).toHaveText(
        'Question copied – send it to the hider. Spotty Memory: roll again for the blocked category.',
    );
    expect(await blocked()).toBe('thermometer');
    await answer(page, 'yes');
    await tab(page, 'game');
    const again = cards(page).getByRole('button', {
        name: 'Spotty Memory: rolled again – change the category …',
    });
    await again.click();
    await expect(choice).toBeVisible();
    // … the button puts the choice away again, too
    await again.click();
    await expect(choice).toHaveCount(0);
    expect(await blocked()).toBe('thermometer');
    await again.click();
    await choice.locator('[data-cat="photos"]').click();
    await expect(status(page)).toHaveText('Spotty Memory now blocks Photos.');
    expect(await blocked()).toBe('photos');
    await expect(cards(page).locator('.item')).toHaveCount(1);
    // the same category may come up again
    await again.click();
    await choice.locator('[data-cat="photos"]').click();
    expect(await blocked()).toBe('photos');

    // Lifting the blocked category ends the curse
    await tab(page, 'game');
    await cards(page).locator('.item button').click();
    await expect(cards(page).locator('.item')).toHaveCount(0);
    expect((await state(page)).ban).toEqual([]);
    await expect(
        cards(page).getByRole('button', { name: 'Spotty Memory: block the category you rolled …' }),
    ).toBeVisible();
    await synced(page);
    expect((await serverState(page)).ban).toEqual([]);
});
