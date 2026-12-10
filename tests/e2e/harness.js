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
function syntheticRoute(ref) {
    const stops = [
        { id: 9001, lat: 52.5, lon: 13.4, name: `${ref} Nord` },
        { id: 9002, lat: 52.49, lon: 13.41, name: `${ref} Mitte` },
        { id: 9003, lat: 52.48, lon: 13.42 },
    ];
    return {
        elements: [
            {
                type: 'relation',
                id: 8000,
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
                        ref: 7000,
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
// calls.overpass: every query received; calls.nominatim: every path?query.
// failRefs: line refs for which Overpass answers 502.
// flags.failCatalog: answer the "all rail lines" query with 502.
async function startMockUpstream() {
    const calls = { overpass: [], nominatim: [] };
    const failRefs = new Set();
    const flags = { failCatalog: false };

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://mock');
        const json = (status, body) => {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
        };

        if (url.pathname === '/api/interpreter') {
            const query = new URLSearchParams(await readBody(req)).get('data') ?? '';
            calls.overpass.push(query);
            if (isCatalogQuery(query)) {
                if (flags.failCatalog) return json(502, { error: 'bad gateway' });
                return json(200, RAIL_CATALOG);
            }
            const ref = /\["ref"="([^"]+)"\]/.exec(query)?.[1];
            if (ref && failRefs.has(ref)) return json(502, { error: 'bad gateway' });
            if (ref === 'U2') return json(200, U2_FIXTURE);
            if (ref === 'NOPE') return json(200, { elements: [] });
            if (ref) return json(200, syntheticRoute(ref));
            return json(200, { elements: [] });
        }

        if (['/search', '/lookup', '/reverse'].includes(url.pathname)) {
            calls.nominatim.push(url.pathname + url.search);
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
                boundingbox: BERLIN_BBOX,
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
        flags,
        routeCalls: (ref) => calls.overpass.filter((q) => q.includes(`["ref"="${ref}"]`)).length,
        catalogCalls: () => calls.overpass.filter(isCatalogQuery),
        close: () => new Promise((resolve) => server.close(resolve)),
    };
}

// The files the Docker image ships as /public, linked into one directory. The
// server refuses a DATA_DIR inside STATIC_DIR, so the repository root (which
// holds tests/.tmp) cannot be the static directory.
const SITE_FILES = ['index.html', 'style.css', 'og-preview.png', 'js', 'langs'];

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

// ── Plain static host without /api (GitHub Pages, runserver.py) ───────────────
async function startStaticHost() {
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
    const server = http.createServer((req, res) => {
        const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
        const file = path.join(ROOT, rel === '/' ? 'index.html' : rel);
        if (!file.startsWith(ROOT) || rel.startsWith('/api/') || !fs.existsSync(file)) {
            res.writeHead(404, { 'Content-Type': 'text/html' });
            return res.end('<h1>404</h1>');
        }
        res.writeHead(200, {
            'Content-Type': types[path.extname(file)] ?? 'application/octet-stream',
        });
        res.end(fs.readFileSync(file));
    });
    const port = await listen(server);
    return {
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((resolve) => server.close(resolve)),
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

// A fresh browser profile ("device") with English UI. Everything that is not
// the app itself is answered locally; unexpected hosts are recorded + blocked.
// directOverpass: answer the public Overpass/Nominatim hosts from the browser
// (static-host mode, where the page calls them directly).
async function newDevice(browser, baseUrl, { directOverpass = false } = {}) {
    const context = await browser.newContext();
    const blocked = [];
    const errors = [];
    const direct = { overpass: 0, nominatim: 0, catalog: 0 };

    await context.addInitScript(() => localStorage.setItem('hs.lang', 'en'));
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
            if (directOverpass && /overpass-api\.de\/api\/interpreter/.test(href)) {
                direct.overpass++;
                const query =
                    new URLSearchParams(route.request().postData() ?? '').get('data') ?? '';
                if (isCatalogQuery(query)) {
                    direct.catalog++;
                    return route.fulfill({
                        contentType: 'application/json',
                        body: JSON.stringify(RAIL_CATALOG),
                    });
                }
                const isU2 = query.includes('["ref"="U2"]');
                return route.fulfill({
                    contentType: 'application/json',
                    body: isU2 ? U2_FIXTURE : JSON.stringify({ elements: [] }),
                });
            }
            if (directOverpass && /nominatim\.openstreetmap\.org\/search/.test(href)) {
                direct.nominatim++;
                return route.fulfill({
                    contentType: 'application/json',
                    body: JSON.stringify([
                        {
                            osm_type: 'relation',
                            osm_id: 62422,
                            lat: '52.51',
                            lon: '13.39',
                            addresstype: 'city',
                            display_name: 'Berlin, Deutschland',
                            boundingbox: BERLIN_BBOX,
                        },
                    ]),
                });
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
    return { context, page, blocked, errors, direct };
}

module.exports = { startStack, startStaticHost, newDevice, ROOT };
