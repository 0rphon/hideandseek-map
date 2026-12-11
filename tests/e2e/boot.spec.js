'use strict';

// Browser tests of the start-up. The files of the app go out under addresses
// made from their content, so that no cache between the server and the screen
// can pair the page of one version with the scripts of another (which is what
// left a phone with an empty map once: server/src/static_files.rs). And if
// the app cannot start after all, it says so – the start-up watch at the top
// of index.html.

const {
    test,
    expect,
    useStack,
    theStack,
    newDevice,
    devicesOf,
    ready,
    mode,
    dialog,
} = require('./helpers');

useStack();

const card = (page) => page.locator('#bootFail');
const problem = (page) => page.locator('#bootProblem');
const spinner = (page) => page.locator('.boot-spinner');

// A device that has not opened the app yet
async function device(browser, options = {}) {
    const d = await newDevice(browser, theStack().url, options);
    devicesOf().push(d);
    return d;
}

test('the page names its files by their content: only those may be kept, the page never', async ({
    browser,
}) => {
    const { url } = theStack();
    const { page } = await device(browser);
    const seen = [];
    page.on('response', (r) => {
        if (r.url().startsWith(url)) {
            seen.push([new URL(r.url()).pathname, r.headers()['cache-control']]);
        }
    });
    await page.goto(url + '/');
    await ready(page);

    expect(seen.find(([path]) => path === '/')).toEqual(['/', 'no-store']);

    // Every script and style sheet of the app itself, as the page names it …
    const named = await page.evaluate(() =>
        [...document.querySelectorAll('script[src], link[rel="stylesheet"]')]
            .map((el) => el.getAttribute('src') ?? el.getAttribute('href'))
            .filter((address) => !address.startsWith('https://')),
    );
    expect(named.length).toBeGreaterThan(35);
    for (const address of named) {
        expect(address).toMatch(
            /^_v\/[0-9a-f]{12}\/(js\/[a-z0-9]+\.js|langs\/[a-z]+\.js|style\.css)$/,
        );
    }
    expect(named).toContain(named.find((address) => address.endsWith('/style.css')));
    expect(named.filter((address) => address.endsWith('/js/modes.js'))).toHaveLength(1);

    // … and as the server sends it: to keep. Nothing else of the app is.
    const files = seen.filter(([path]) => /\.(js|css)$/.test(path));
    expect(files.map(([path]) => path.slice(1)).sort()).toEqual([...named].sort());
    for (const [path, cache] of files) {
        expect(cache, path).toBe('public, max-age=31536000, immutable');
    }
    const api = seen.filter(([path]) => path.startsWith('/api/'));
    expect(api.length).toBeGreaterThan(1);
    for (const [path, cache] of api) expect(cache, path).toBe('no-store');

    // Started: the sign of life is gone, and nothing went wrong
    await expect(page.locator('#boot')).toBeHidden();
    expect(await page.evaluate(() => [bootOver, bootProblems.length])).toEqual([true, 0]);
});

test('while it starts there is a sign of life, not an empty map', async ({ browser }) => {
    const { url } = theStack();
    const { page, context } = await device(browser, { phone: true });
    let release;
    const held = new Promise((done) => (release = done));
    await context.route('**/api/status', async (route) => {
        await held;
        await route.continue();
    });
    await page.goto(url + '/');

    await expect(spinner(page)).toBeVisible();
    expect(await mode(page)).toBe('boot');
    await expect(card(page)).toBeHidden();
    // where the tab bar is about to be
    const [spot, bar] = await page.evaluate(() => [
        document.querySelector('.boot-spinner').getBoundingClientRect().toJSON(),
        document.getElementById('tabbar').getBoundingClientRect().toJSON(),
    ]);
    expect(spot.top).toBeGreaterThanOrEqual(bar.top);
    expect(spot.bottom).toBeLessThanOrEqual(bar.bottom);

    release();
    await ready(page);
    await expect(spinner(page)).toBeHidden();
    await expect(page.locator('#tabbar')).toBeVisible();
});

test('a script that does not arrive: the app says so, and trying again starts it', async ({
    browser,
}) => {
    const { url } = theStack();
    const d = await device(browser, { phone: true });
    const { page, context } = d;
    await context.route('**/js/game.js', (route) => route.abort());
    await page.goto(url + '/');

    await expect(card(page)).toBeVisible();
    await expect(card(page).locator('h2')).toHaveText('The app is not starting');
    await expect(problem(page)).toContainText('not loaded: js/game.js');
    await expect(spinner(page)).toBeHidden();
    await expect(page.locator('#bootSlow')).toBeHidden();
    // It stays, whatever else still comes up – half an app is no app
    await page.waitForTimeout(500);
    await expect(card(page)).toBeVisible();

    // On a phone: the card and both of its buttons are on the screen, on top
    const retry = card(page).getByRole('button', { name: 'Try again', exact: true });
    const reset = card(page).getByRole('button', { name: 'Reset this device and try again' });
    for (const button of [retry, reset]) {
        await expect(button).toBeInViewport({ ratio: 1 });
        const box = await button.boundingBox();
        const top = await page.evaluate(
            ([x, y]) => document.elementFromPoint(x, y)?.closest('button')?.textContent.trim(),
            [box.x + box.width / 2, box.y + box.height / 2],
        );
        expect(top).toBe((await button.textContent()).trim());
    }

    await expect(problem(page)).toHaveText(/^not loaded: js\/game\.js(\n|$)/);
    await context.unroute('**/js/game.js');
    await Promise.all([page.waitForEvent('load'), retry.click()]);
    await ready(page);
    await expect(card(page)).toBeHidden();
    await expect(page.locator('#tabbar')).toBeVisible();
    expect(await mode(page)).toBe('maker');
    d.errors.length = 0; // whatever the half-loaded app tripped over
});

// Cloudflare adds its analytics beacon to every page it passes on (and scripts
// of its own under /cdn-cgi/); the tracking protection of Firefox blocks the
// beacon. None of that is the app's business.
test("a script that is not the app's may fail without the app caring", async ({ browser }) => {
    const { url } = theStack();
    const d = await device(browser, { phone: true });
    const { page, context } = d;
    const BEACON =
        'https://static.cloudflareinsights.com/beacon.min.js/vce701823e78c4301a35b7e0729';
    await page.route(url + '/', async (route) => {
        const reply = await route.fetch();
        const html = await reply.text();
        expect(html).toContain('</body>');
        await route.fulfill({
            response: reply,
            body: html
                .replace(
                    '</head>',
                    '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></head>',
                )
                .replace('</body>', `<script defer src="${BEACON}"></script></body>`),
        });
    });
    // Both have failed before the app is through with starting
    let release;
    const held = new Promise((done) => (release = done));
    await context.route('**/api/status', async (route) => {
        await held;
        await route.continue();
    });
    await page.goto(url + '/');
    await expect.poll(() => d.blocked).toEqual([BEACON]);
    await page.waitForFunction(() => document.readyState === 'complete');
    expect(await mode(page)).toBe('boot');
    await expect(card(page)).toBeHidden();
    await expect(spinner(page)).toBeVisible();

    release();
    await ready(page);
    await expect(page.locator('#boot')).toBeHidden();
    await expect(page.locator('#tabbar')).toBeVisible();
    expect(await page.evaluate(() => [bootOver, bootBroken, bootProblems])).toEqual([
        true,
        false,
        [],
    ]);
    // What the browser noted is those two scripts, and nothing of the app
    expect(d.errors).toHaveLength(1);
    expect(d.errors[0]).toContain('/cdn-cgi/challenge-platform/scripts/jsd/main.js');
    d.errors.length = 0;
    d.blocked.length = 0;
});

test("a library the page names is the app's: without it, it says so", async ({ browser }) => {
    const { url } = theStack();
    const d = await device(browser);
    const { page, context } = d;
    await context.route('https://cdn.jsdelivr.net/**/turf.min.js', (route) => route.abort());
    await page.goto(url + '/');
    await expect(card(page)).toBeVisible();
    await expect(problem(page)).toContainText(
        'not loaded: https://cdn.jsdelivr.net/npm/@turf/turf@6/turf.min.js',
    );
    // … and it stays, although most of the app starts without it
    await page.waitForFunction(() => appMode !== 'boot');
    await expect(card(page)).toBeVisible();
    d.errors.length = 0;
});

test('an error on the way: what it was and where, and a way to reset the device', async ({
    browser,
}) => {
    const { url } = theStack();
    const d = await device(browser, { phone: true });
    const { page, context } = d;
    await context.route('**/js/changelog.js', (route) =>
        route.fulfill({
            contentType: 'text/javascript',
            body: "function renderChangelog() {\n    throw new TypeError('left-over data of another version');\n}\n",
        }),
    );
    await page.goto(url + '/');

    await expect(card(page)).toBeVisible();
    await expect(problem(page)).toContainText('TypeError: left-over data of another version');
    // where: the file and line, without the server's address or the stamp
    await expect(problem(page)).toContainText(/renderChangelog.*js\/changelog\.js:2/);
    await expect(problem(page)).not.toContainText('_v/');
    await expect(problem(page)).not.toContainText('127.0.0.1');
    expect(await mode(page)).toBe('boot');
    await expect(card(page)).toContainText('The game and the saved maps on the server stay');
    await page.evaluate(() => {
        localStorage.setItem('hs.gameToken', 'left-over');
        localStorage.setItem('hs.units', 'imperial');
        localStorage.setItem('colorMode', 'colorblind');
        localStorage.setItem('other.app', 'not ours');
        sessionStorage.setItem('hs.mode', 'play');
    });

    // Trying again does not help here …
    await Promise.all([
        page.waitForEvent('load'),
        card(page).getByRole('button', { name: 'Try again', exact: true }).click(),
    ]);
    await expect(problem(page)).toContainText('left-over data');

    // … resetting the device forgets what it remembered of the app, and only that
    await context.unroute('**/js/changelog.js');
    await Promise.all([
        page.waitForEvent('load'),
        card(page).getByRole('button', { name: 'Reset this device and try again' }).click(),
    ]);
    await ready(page);
    await expect(card(page)).toBeHidden();
    expect(
        await page.evaluate(() =>
            ['hs.gameToken', 'hs.units', 'colorMode', 'other.app'].map((key) =>
                localStorage.getItem(key),
            ),
        ),
    ).toEqual([null, null, null, 'not ours']);
    expect(await page.evaluate(() => [units, colorMode])).toEqual(['metric', 'default']);
    expect(await mode(page)).toBe('maker');
});

test('the card speaks German to a German device, and English when even the texts are missing', async ({
    browser,
}) => {
    const { url } = theStack();
    const d = await device(browser);
    const { page, context } = d;
    await context.addInitScript(() => localStorage.setItem('hs.lang', 'de'));
    await context.route('**/js/modes.js', (route) => route.abort());
    await page.goto(url + '/');
    await expect(card(page).locator('h2')).toHaveText('Die App startet nicht');
    await expect(
        card(page).getByRole('button', { name: 'Erneut versuchen', exact: true }),
    ).toBeVisible();
    await expect(card(page)).toContainText('Dieses Gerät zurücksetzen');
    await expect(problem(page)).toContainText('not loaded: js/modes.js');
    // bootApp() lives in that file
    await expect(problem(page)).toContainText(/bootApp/);
    d.errors.length = 0;

    await context.route('**/langs/*.js', (route) => route.abort());
    await page.reload();
    await expect(card(page).locator('h2')).toHaveText('The app is not starting');
    await expect(problem(page)).toContainText('not loaded: langs/de.js');
    await expect(problem(page)).toContainText('not loaded: langs/en.js');
    d.errors.length = 0;
});

test('half a minute without getting anywhere: the app says that too', async ({ browser }) => {
    const { url } = theStack();
    const d = await device(browser, { phone: true });
    const { page, context } = d;
    await page.clock.install();
    // one script never arrives – and never fails either
    await context.route('**/js/changelog.js', () => {});
    await page.goto(url + '/', { waitUntil: 'commit' });
    await expect(spinner(page)).toBeVisible();

    await page.clock.fastForward(29000);
    await expect(card(page)).toBeHidden();
    await page.clock.fastForward(2000);
    await expect(card(page)).toBeVisible();
    await expect(page.locator('#bootSlow')).toContainText('more than half a minute');
    await expect(problem(page)).toBeHidden();
    await expect(card(page).getByRole('button', { name: 'Try again', exact: true })).toBeVisible();
    await context.unroute('**/js/changelog.js');
});

test('a server that does not answer is the dialog, not the card', async ({ browser }) => {
    const { url } = theStack();
    const { page, context } = await device(browser);
    await page.clock.install();
    await context.route('**/api/status', (route) => route.abort());
    await page.goto(url + '/');
    await expect(dialog(page)).toContainText('Server not reachable');
    await page.clock.fastForward(40000);
    await expect(dialog(page)).toContainText('Server not reachable');
    await expect(card(page)).toBeHidden();

    await context.unroute('**/api/status');
    await page.clock.resume();
    await dialog(page).getByRole('button', { name: 'Try again' }).click();
    await ready(page);
    await expect(page.locator('#boot')).toBeHidden();
});
