'use strict';

// ── Prefetch: fetch what a game on this map may ask for, before the game ──────
// Saving a map in the map maker hands the server the complete list of lookups
// a game on it can make, so that during a game everything is answered from
// the server's cache instead of from a public Overpass server that may take a
// minute or fail:
//   – the list of the city's rail lines and every drawn line
//   – the places of every kind the questions compare distances to, the
//     waters, coasts and high-speed lines (qdata.js)
//   – the administrative divisions: which levels exist, the outlines of the
//     levels the game uses, and the national borders
//   – the city and the boundaries of the play area, in both languages of the
//     app
// The server fetches in the background (POST /api/overpass/prefetch); this
// file only polls for progress, so closing the page does not stop a fetch
// that has started.
//
// Not covered: map tiles.

const PREFETCH_LANGS = ['de', 'en'];
// Tries per data set. One try is already several attempts on the server
// (every public Overpass server, in several rounds).
const PREFETCH_ATTEMPTS = 3;
const PREFETCH_BATCH = 200; // queries per request (the server takes 256)
let PREFETCH_POLL_MS = 3000;
let PREFETCH_RETRY_PAUSE_MS = 10000;
const PREFETCH_MAX_OFFLINE_POLLS = 10;

// The run whose progress is shown: { plan, total, done, failed, state }
// state: 'running' | 'ready' | 'failed'
let prefetchJob = null;

// ── What to fetch for the map on screen ───────────────────────────────────────
// → { full, areaKm2, overpass: [query, …], nominatim: [{ endpoint, params, lang }, …] }
//   full: false when the map is too big for the data of its questions to be
//         fetched whole (Q_DATA_MAX_KM2) – then only the lines and boundaries
//         are prepared.
// Null without a city.
async function prefetchPlan() {
    const city = currentCity;
    if (!city) return null;
    const area = qDataArea();
    const full = !!area && qDataFits(area);

    const overpass = new Set([routeCatalogQuery(city)]);
    busRouteSerialise().forEach((ref) => overpass.add(busRouteQuery(ref)));
    if (full) {
        for (const kind of Q_PLACE_KEYS) overpass.add(qDataQuery(kind, area));
        overpass.add(qDataQuery('adm:overview', area));
        overpass.add(qDataQuery('adm:0', area));
        // The levels the game uses: as set in the map, else as they will be
        // guessed from the overview
        let levels = adminExplicit;
        if (!Object.keys(levels).length) {
            levels = divisionsGuess((await qDataLoad('adm:overview')) ?? []);
        }
        for (const level of new Set(Object.values(levels))) {
            overpass.add(qDataQuery('adm:' + level, area));
        }
    }

    const lookups = [{ endpoint: 'search', params: citySearchParams(cityQuery) }];
    for (const spec of gzSerialise()) {
        if (spec.startsWith('o:')) {
            lookups.push({ endpoint: 'lookup', params: gzLookupParams(spec) });
        }
    }
    const nominatim = PREFETCH_LANGS.flatMap((lang) =>
        lookups.map((lookup) => ({ ...lookup, lang })),
    );

    return {
        full,
        areaKm2: area ? qBboxAreaKm2(area) : 0,
        overpass: [...overpass],
        nominatim,
    };
}

// ── Run ───────────────────────────────────────────────────────────────────────
// Starts over for the map on screen; a run in progress is abandoned (what the
// server has already started still finishes and is cached).
let _prefetchRun = 0;
async function prefetchStart() {
    const run = ++_prefetchRun;
    const plan = await prefetchPlan();
    if (run !== _prefetchRun) return null; // started again, or stopped, meanwhile
    if (!plan) {
        prefetchStop();
        return null;
    }
    const job = {
        plan,
        total: plan.overpass.length + plan.nominatim.length,
        done: 0,
        failed: [], // [{ what, error }]
        state: 'running',
    };
    prefetchJob = job;
    prefetchRender();

    await Promise.all([prefetchOverpass(job), prefetchNominatim(job)]);
    if (prefetchJob !== job) return job; // superseded meanwhile

    job.state = job.failed.length ? 'failed' : 'ready';
    prefetchRender();
    return job;
}

function prefetchStop() {
    _prefetchRun++;
    prefetchJob = null;
    prefetchRender();
}

async function prefetchOverpass(job) {
    const active = () => prefetchJob === job;
    const tries = new Map(); // query → failed tries
    let waiting = [...job.plan.overpass]; // not known to be cached yet
    let deferred = []; // failed – tried again when everything else is through
    let offlinePolls = 0;

    while (active() && (waiting.length || deferred.length)) {
        if (!waiting.length) {
            await sleep(PREFETCH_RETRY_PAUSE_MS);
            waiting = deferred;
            deferred = [];
            continue;
        }

        const still = [];
        for (let i = 0; i < waiting.length; i += PREFETCH_BATCH) {
            const batch = waiting.slice(i, i + PREFETCH_BATCH);
            let results = null;
            let problem = '';
            try {
                const r = await apiFetch('overpass/prefetch', {
                    method: 'POST',
                    body: { queries: batch },
                    timeoutMs: 30000,
                });
                if (r.ok && Array.isArray(r.data?.results)) results = r.data.results;
                else problem = apiErrorText(r);
            } catch (e) {
                problem = e.message;
            }
            if (!active()) return;

            if (results?.length !== batch.length) {
                // The server did not answer properly. Give up after a while
                // instead of polling for ever.
                if (++offlinePolls >= PREFETCH_MAX_OFFLINE_POLLS) {
                    const lost = [...still, ...waiting.slice(i), ...deferred];
                    lost.forEach((query) => job.failed.push({ what: query, error: problem }));
                    return;
                }
                still.push(...batch);
                continue;
            }
            offlinePolls = 0;

            batch.forEach((query, n) => {
                const { status, error } = results[n];
                if (status === 'cached') {
                    job.done++;
                } else if (status === 'failed') {
                    const failedTries = (tries.get(query) ?? 0) + 1;
                    tries.set(query, failedTries);
                    if (failedTries >= PREFETCH_ATTEMPTS) job.failed.push({ what: query, error });
                    else deferred.push(query);
                } else {
                    still.push(query);
                }
            });
        }
        waiting = still;
        prefetchRender();
        if (waiting.length) await sleep(PREFETCH_POLL_MS);
    }
}

// One after the other: the server spaces its Nominatim requests anyway.
async function prefetchNominatim(job) {
    const ask = async ({ endpoint, params, lang }) => {
        await nominatimFetch(endpoint, params, lang);
    };
    const failed = [];
    for (const lookup of job.plan.nominatim) {
        if (prefetchJob !== job) return;
        try {
            await ask(lookup);
            job.done++;
        } catch (_) {
            failed.push(lookup);
        }
        prefetchRender();
    }
    // … and those that failed once more at the end
    for (const lookup of failed) {
        if (prefetchJob !== job) return;
        try {
            await ask(lookup);
            job.done++;
        } catch (e) {
            job.failed.push({
                what: `nominatim ${lookup.endpoint} (${lookup.lang})`,
                error: e.message,
            });
        }
        prefetchRender();
    }
}

// ── Progress display (map maker panel) ────────────────────────────────────────
function prefetchRender() {
    const box = document.getElementById('prefetchBox');
    const job = prefetchJob;
    if (!job) {
        box.innerHTML = '';
        return;
    }

    let html;
    if (job.state === 'running') {
        const settled = job.done + job.failed.length;
        const percent = job.total ? Math.round((settled / job.total) * 100) : 100;
        html = `
            <div class="pf pf-running">
                <div class="pf-text">${esc(tf('prefetch_running', settled, job.total))}</div>
                <div class="pf-bar"><span style="width:${percent}%"></span></div>
            </div>`;
    } else if (job.state === 'ready') {
        html = `<div class="pf pf-ready">${esc(tf('prefetch_ready', job.total))}</div>`;
    } else {
        const details = job.failed
            .map((f) => `${f.what.replace(/\s+/g, ' ').slice(0, 160)}\n  → ${f.error ?? '?'}`)
            .join('\n');
        html = `
            <div class="pf pf-failed" title="${esc(details)}">
                <span>${esc(tf('prefetch_failed', job.failed.length, job.total))}</span>
                <button class="ghost" data-act="retry">${esc(t('prefetch_retry'))}</button>
            </div>`;
    }
    if (!job.plan.full) {
        const km2 = Math.round(job.plan.areaKm2).toLocaleString(_activeLang);
        html += `<div class="pf-note">${esc(tf('prefetch_too_big', km2))}</div>`;
    }
    box.innerHTML = html;
}

document.getElementById('prefetchBox').addEventListener('click', (e) => {
    if (e.target.closest('[data-act="retry"]')) prefetchStart();
});
