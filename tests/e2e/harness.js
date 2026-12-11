'use strict';

// Test stack: mock Overpass + Nominatim  →  real server binary  →  browser.
// The browser's CDN and map-tile requests are answered locally as well, so the
// tests are hermetic and never touch the public OSM infrastructure.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '../..');
const TMP = path.join(ROOT, 'tests/.tmp');
const SERVER_BIN =
    process.env.HS_SERVER_BIN ?? path.join(ROOT, 'server/target/debug/hideandseek-server');

const U2_FIXTURE = fs.readFileSync(path.join(ROOT, 'tests/fixtures/overpass-u2.json'));

// Bounding box Nominatim reports for Berlin: [south, north, west, east]
const BERLIN_BBOX = ['52.3382448', '52.6755087', '13.0883450', '13.7611609'];
const BERLIN_POLYGON = {
    type: 'Polygon',
    coordinates: [
        [
            [13.09, 52.34],
            [13.76, 52.34],
            [13.76, 52.67],
            [13.09, 52.67],
            [13.09, 52.34],
        ],
    ],
};

// A tiny made-up line: one track way, three stops, one of them unnamed.
const DEFAULT_STOPS = [
    { lat: 52.5, lon: 13.4, name: '{ref} Nord' },
    { lat: 52.49, lon: 13.41, name: '{ref} Mitte' },
    { lat: 52.48, lon: 13.42 },
];
// A small network for the questions: T1 runs west–east, T2 north–south, they
// meet at Mitte. Nine stations, 5–7 km apart.
const NETWORK = {
    T1: [
        { lat: 52.5, lon: 13.2, name: 'Westend' },
        { lat: 52.5, lon: 13.3, name: 'Zoo' },
        { lat: 52.5, lon: 13.4, name: 'Mitte' },
        { lat: 52.5, lon: 13.5, name: 'Ostbahnhof' },
        { lat: 52.5, lon: 13.6, name: 'Marzahn' },
    ],
    T2: [
        { lat: 52.6, lon: 13.4, name: 'Nordbahnhof' },
        { lat: 52.55, lon: 13.4, name: 'Gesundbrunnen' },
        { lat: 52.5, lon: 13.4, name: 'Mitte' },
        { lat: 52.45, lon: 13.4, name: 'Tempelhof' },
        { lat: 52.4, lon: 13.4, name: 'Lichtenrade' },
    ],
};

function syntheticRoute(ref) {
    const base = [...ref].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) * 100;
    const stops = (NETWORK[ref] ?? DEFAULT_STOPS).map((s, i) => ({
        ...s,
        id: 900000 + base + i,
        name: s.name?.replace('{ref}', ref),
    }));
    return {
        elements: [
            {
                type: 'relation',
                id: 800000 + base,
                tags: { type: 'route', route: 'subway', ref, name: `${ref}: Nord => Süd` },
                members: [
                    ...stops.map((s) => ({
                        type: 'node',
                        ref: s.id,
                        role: 'stop',
                        lat: s.lat,
                        lon: s.lon,
                    })),
                    {
                        type: 'way',
                        ref: 700000 + base,
                        role: '',
                        geometry: stops.map((s) => ({ lat: s.lat, lon: s.lon })),
                    },
                ],
            },
            ...stops.map((s) => ({
                type: 'node',
                id: s.id,
                lat: s.lat,
                lon: s.lon,
                tags: s.name ? { name: s.name } : {},
            })),
        ],
    };
}

// What Overpass answers to "all rail lines of this city" (js/routecatalog.js):
// tags only. U2 has two directions and must still be listed once.
const railRoute = (id, route, ref, extra = {}) => ({
    type: 'relation',
    id,
    tags: { type: 'route', route, ref, ...extra },
});
const RAIL_CATALOG = {
    elements: [
        railRoute(101, 'subway', 'U2', { from: 'S+U Pankow', to: 'U Ruhleben' }),
        railRoute(102, 'subway', 'U2', { from: 'U Ruhleben', to: 'S+U Pankow' }),
        railRoute(103, 'subway', 'U8', { name: 'U8: Wittenau => Hermannstraße' }),
        railRoute(104, 'light_rail', 'S1'),
        railRoute(105, 'tram', 'M10'),
        railRoute(106, 'train', 'RE1', { service: 'regional' }),
        railRoute(107, 'train', 'ICE 28', { service: 'high_speed' }),
    ],
};
const isCatalogQuery = (query) =>
    /^rel\["type"="route"\]/m.test(query) && /out tags;\s*$/.test(query);

// ── The places the questions ask about (js/questions.js: Q_PLACES) ────────────
// By the tag filter that asks for them. The two museums split the network
// west / east (the line between them runs at 13.385° E), the hospitals north /
// south; both cinemas are within a mile of Mitte.
const node = (id, lat, lon, tags) => ({ type: 'node', id, lat, lon, tags });
const PLACES = [
    ['"tourism"="museum"', node(5001, 52.51, 13.25, { tourism: 'museum', name: 'Museum West' })],
    ['"tourism"="museum"', node(5002, 52.51, 13.52, { tourism: 'museum', name: 'Museum Ost' })],
    // not a museum anybody would count – for the players to strike off
    [
        '"tourism"="museum"',
        node(5003, 52.6, 13.41, { tourism: 'museum', name: 'Currywurst-Museum' }),
    ],
    [
        '"tourism"="museum"',
        node(5004, 52.9, 13.4, { tourism: 'museum', name: 'Museum Oranienburg' }),
    ],
    ['"amenity"="hospital"', node(5011, 52.58, 13.4, { amenity: 'hospital', name: 'Klinik Nord' })],
    ['"amenity"="hospital"', node(5012, 52.42, 13.4, { amenity: 'hospital', name: 'Klinik Süd' })],
    ['"amenity"="cinema"', node(5021, 52.505, 13.395, { amenity: 'cinema', name: 'Kino Nord' })],
    ['"amenity"="cinema"', node(5022, 52.495, 13.405, { amenity: 'cinema', name: 'Kino Süd' })],
    ['"amenity"="cinema"', node(5023, 52.5, 13.6, { amenity: 'cinema', name: 'Kino Marzahn' })],
    [
        '"amenity"="library"',
        node(5031, 52.5, 13.31, { amenity: 'library', name: 'Bibliothek Zoo' }),
    ],
    ['"leisure"="park"', node(5041, 52.5145, 13.3501, { leisure: 'park', name: 'Tiergarten' })],
    [
        '"railway"~"^(station|halt)$"',
        node(5051, 52.5251, 13.3694, { railway: 'station', name: 'Hauptbahnhof' }),
    ],
    [
        '"aeroway"="aerodrome"',
        node(5061, 52.3667, 13.5033, { aeroway: 'aerodrome', iata: 'BER', name: 'Flughafen BER' }),
    ],
];
const isPlaceQuery = (query) => /out center tags;\s*$/.test(query) && !/"ref"=/.test(query);
const placeAnswer = (query) => ({
    elements: PLACES.filter(([filter]) => query.includes(filter)).map(([, element]) => element),
});

// Rivers, coasts, high-speed lines: `out geom`. One river crosses the city.
const isLineQuery = (query) => /^\s*way\(/m.test(query) && /out geom;\s*$/.test(query);
const RIVER = {
    elements: [
        {
            type: 'way',
            id: 6001,
            tags: { waterway: 'river', name: 'Spree' },
            geometry: [
                { lat: 52.52, lon: 13.1 },
                { lat: 52.52, lon: 13.4 },
                { lat: 52.52, lon: 13.75 },
            ],
        },
    ],
};

// Administrative divisions: Berlin (level 4) is two districts (level 9) of two
// quarters each (level 10). The borders run at 13.35° E and 52.47° N – no
// station of the network sits on one.
const box = (south, west, north, east) => [
    { lat: south, lon: west },
    { lat: south, lon: east },
    { lat: north, lon: east },
    { lat: north, lon: west },
    { lat: south, lon: west },
];
const division = (id, level, name, south, west, north, east) => ({
    type: 'relation',
    id,
    tags: { type: 'boundary', boundary: 'administrative', admin_level: String(level), name },
    bounds: { minlat: south, minlon: west, maxlat: north, maxlon: east },
    members: [
        { type: 'way', ref: id * 10, role: 'outer', geometry: box(south, west, north, east) },
    ],
});
const DIVISIONS = [
    division(4001, 2, 'Deutschland', 47.2, 5.8, 55.1, 15.1),
    division(4002, 4, 'Berlin', 52.33, 13.08, 52.68, 13.77),
    division(4003, 4, 'Brandenburg', 51.3, 11.2, 53.6, 14.8),
    division(4011, 9, 'Bezirk West', 52.33, 13.08, 52.68, 13.35),
    division(4012, 9, 'Bezirk Ost', 52.33, 13.35, 52.68, 13.77),
    division(4021, 10, 'Nordwest', 52.47, 13.08, 52.68, 13.35),
    division(4022, 10, 'Südwest', 52.33, 13.08, 52.47, 13.35),
    division(4023, 10, 'Nordost', 52.47, 13.35, 52.68, 13.77),
    division(4024, 10, 'Südost', 52.33, 13.35, 52.47, 13.77),
];
const isOverviewQuery = (query) => /out tags bb;\s*$/.test(query);
const overviewAnswer = () => ({
    elements: DIVISIONS.map(({ members, ...rest }) => rest),
});
const isBorderQuery = (query) => /way\(r\)/.test(query);
const adminLevelOf = (query) =>
    /out geom;\s*$/.test(query) ? /\["admin_level"="(\d+)"\]/.exec(query)?.[1] : undefined;
const adminAnswer = (level) => ({
    // Brandenburg surrounds the city: its outline is of no use to the tests
    elements: DIVISIONS.filter((d) => d.tags.admin_level === level && d.id !== 4003),
});

// Japan, for "a city far too big to fetch whole": [south, north, west, east]
const JAPAN_BBOX = ['20.2145811', '45.7112046', '122.7141754', '154.2055410'];

function readBody(req) {
    return new Promise((resolve) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
}

function listen(server) {
    return new Promise((resolve) =>
        server.listen(0, '127.0.0.1', () => resolve(server.address().port)),
    );
}

function freePort() {
    return new Promise((resolve) => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
    });
}

// ── Mock Overpass + Nominatim ─────────────────────────────────────────────────
// calls.overpass: every query received; calls.nominatim: every path?query,
//   calls.languages: the Accept-Language of each Nominatim request.
// failRefs: line refs for which Overpass answers 502.
// failTimes: line ref → how many more requests for it are answered 502.
// flags.failCatalog: answer the "all rail lines" query with 502.
// flags.failPlaces: answer every query for places with 502.
// flags.delayMs: every Overpass answer takes this long.
async function startMockUpstream() {
    const calls = { overpass: [], nominatim: [], languages: [] };
    const failRefs = new Set();
    const failTimes = new Map();
    const flags = { failCatalog: false, failPlaces: false, delayMs: 0 };

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://mock');
        const json = (status, body) => {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
        };

        if (url.pathname === '/api/interpreter') {
            const query = new URLSearchParams(await readBody(req)).get('data') ?? '';
            calls.overpass.push(query);
            if (flags.delayMs) await new Promise((r) => setTimeout(r, flags.delayMs));
            if (isCatalogQuery(query)) {
                if (flags.failCatalog) return json(502, { error: 'bad gateway' });
                return json(200, RAIL_CATALOG);
            }
            if (isPlaceQuery(query)) {
                if (flags.failPlaces) return json(502, { error: 'bad gateway' });
                return json(200, placeAnswer(query));
            }
            if (isOverviewQuery(query)) return json(200, overviewAnswer());
            if (isBorderQuery(query)) return json(200, { elements: [] });
            if (adminLevelOf(query)) return json(200, adminAnswer(adminLevelOf(query)));
            if (isLineQuery(query)) {
                return json(200, query.includes('"waterway"') ? RIVER : { elements: [] });
            }
            const ref = /\["ref"="([^"]+)"\]/.exec(query)?.[1];
            if (ref && failRefs.has(ref)) return json(502, { error: 'bad gateway' });
            if (ref && failTimes.get(ref) > 0) {
                failTimes.set(ref, failTimes.get(ref) - 1);
                return json(502, { error: 'bad gateway' });
            }
            if (ref === 'U2') return json(200, U2_FIXTURE);
            if (ref === 'NOPE') return json(200, { elements: [] });
            if (ref) return json(200, syntheticRoute(ref));
            return json(200, { elements: [] });
        }

        if (['/search', '/lookup', '/reverse'].includes(url.pathname)) {
            calls.nominatim.push(url.pathname + url.search);
            calls.languages.push(req.headers['accept-language'] ?? '');
            const q = url.searchParams.get('q') ?? 'Berlin';
            const hit = {
                place_id: 1,
                osm_type: 'relation',
                // Berlin's real relation; any other place gets its own id
                osm_id: q === 'Berlin' ? 62422 : 70000 + q.length,
                lat: '52.5108850',
                lon: '13.3989367',
                type: 'administrative',
                addresstype: 'city',
                display_name: `${q}, Deutschland`,
                boundingbox: q === 'Japan' ? JAPAN_BBOX : BERLIN_BBOX,
                address: { city: q, state: q, country: 'Deutschland' },
            };
            if (url.searchParams.get('polygon_geojson') === '1') hit.geojson = BERLIN_POLYGON;
            return json(200, url.pathname === '/reverse' ? hit : [hit]);
        }

        json(404, { error: 'not found' });
    });

    const port = await listen(server);
    return {
        port,
        calls,
        failRefs,
        failTimes,
        flags,
        routeCalls: (ref) => calls.overpass.filter((q) => q.includes(`["ref"="${ref}"]`)).length,
        catalogCalls: () => calls.overpass.filter(isCatalogQuery),
        placeCalls: () => calls.overpass.filter(isPlaceQuery),
        adminCalls: () =>
            calls.overpass.filter((q) => isOverviewQuery(q) || isBorderQuery(q) || adminLevelOf(q)),
        close: () => new Promise((resolve) => server.close(resolve)),
    };
}

// The files the Docker image ships as /public, linked into one directory. The
// server refuses a DATA_DIR inside STATIC_DIR, so the repository root (which
// holds tests/.tmp) cannot be the static directory.
const SITE_FILES = ['index.html', 'style.css', 'js', 'langs'];

function stageSite() {
    const siteDir = path.join(TMP, 'site');
    fs.mkdirSync(siteDir, { recursive: true });
    for (const name of SITE_FILES) {
        try {
            fs.symlinkSync(path.join(ROOT, name), path.join(siteDir, name));
        } catch (err) {
            if (err.code !== 'EEXIST') throw err; // another worker was faster
        }
    }
    return siteDir;
}

// ── Real server binary on a fresh data directory ──────────────────────────────
async function startStack() {
    if (!fs.existsSync(SERVER_BIN)) {
        throw new Error(
            `server binary missing: ${SERVER_BIN} – run "cargo build" in server/ first`,
        );
    }
    const mock = await startMockUpstream();
    const siteDir = stageSite();
    const dataDir = fs.mkdtempSync(path.join(TMP, 'data-'));
    const port = await freePort();

    const proc = spawn(SERVER_BIN, [], {
        env: {
            ...process.env,
            BIND: `127.0.0.1:${port}`,
            DATA_DIR: dataDir,
            STATIC_DIR: siteDir,
            OVERPASS_ENDPOINTS: `http://127.0.0.1:${mock.port}/api/interpreter`,
            NOMINATIM_URL: `http://127.0.0.1:${mock.port}`,
            NOMINATIM_MIN_INTERVAL_MS: '0',
            OVERPASS_RETRY_BASE_MS: '10',
        },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let log = '';
    proc.stderr.on('data', (d) => (log += d));

    const url = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 15000;
    for (;;) {
        try {
            const r = await fetch(`${url}/healthz`);
            if (r.ok) break;
        } catch (_) {
            /* not up yet */
        }
        if (proc.exitCode !== null || Date.now() > deadline) {
            throw new Error(`server did not start:\n${log}`);
        }
        await new Promise((r) => setTimeout(r, 50));
    }

    return {
        url,
        mock,
        dataDir,
        log: () => log,
        api: async (p, init) => {
            const r = await fetch(`${url}/api/${p}`, init);
            return {
                status: r.status,
                data: r.status === 204 ? null : await r.json().catch(() => null),
            };
        },
        close: async () => {
            proc.kill('SIGTERM');
            await new Promise((resolve) => proc.once('exit', resolve));
            await mock.close();
            fs.rmSync(dataDir, { recursive: true, force: true });
        },
    };
}

// ── Browser side ──────────────────────────────────────────────────────────────
const PNG_1X1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
);
const CDN_FILES = [
    [
        /unpkg\.com\/leaflet@[^/]+\/dist\/leaflet\.js/,
        'node_modules/leaflet/dist/leaflet.js',
        'text/javascript',
    ],
    [
        /unpkg\.com\/leaflet@[^/]+\/dist\/leaflet\.css/,
        'node_modules/leaflet/dist/leaflet.css',
        'text/css',
    ],
    [
        /cdn\.jsdelivr\.net\/npm\/osmtogeojson/,
        'node_modules/osmtogeojson/osmtogeojson.js',
        'text/javascript',
    ],
    [
        /cdn\.jsdelivr\.net\/npm\/@turf\/turf/,
        'node_modules/@turf/turf/turf.min.js',
        'text/javascript',
    ],
];

// The game is played on phones: most tests run on one
const PHONE = {
    viewport: { width: 390, height: 780 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
};

// A fresh browser profile ("device") with English UI. Everything that is not
// the app itself is answered locally; unexpected hosts are recorded + blocked.
// options.phone: a phone instead of a desktop window
// options.at:    [lat, lng] – where the device says it is (else it has no GPS)
async function newDevice(browser, baseUrl, options = {}) {
    const context = await browser.newContext({
        ...(options.phone ? PHONE : {}),
        ...(options.at
            ? { geolocation: { latitude: options.at[0], longitude: options.at[1], accuracy: 8 } }
            : {}),
        permissions: ['clipboard-read', 'clipboard-write', ...(options.at ? ['geolocation'] : [])],
    });
    const blocked = [];
    const errors = [];

    // English unless the test itself switches the language
    await context.addInitScript(() => {
        if (!localStorage.getItem('hs.lang')) localStorage.setItem('hs.lang', 'en');
    });
    await context.route(
        (url) => !url.href.startsWith(baseUrl),
        async (route) => {
            const href = route.request().url();
            for (const [re, file, contentType] of CDN_FILES) {
                if (re.test(href)) {
                    return route.fulfill({
                        contentType,
                        body: fs.readFileSync(path.join(ROOT, file)),
                    });
                }
            }
            if (/\.(png|jpg)(\?|$)/.test(href) || /tile|basemaps|arcgisonline/.test(href)) {
                return route.fulfill({ contentType: 'image/png', body: PNG_1X1 });
            }
            blocked.push(href);
            return route.abort();
        },
    );

    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
        if (m.type() === 'error' && !/Failed to load resource|net::ERR/.test(m.text())) {
            errors.push(m.text());
        }
    });
    return { context, page, blocked, errors };
}

module.exports = { startStack, newDevice, ROOT };
