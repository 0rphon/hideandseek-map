'use strict';

// ── Overpass API query ────────────────────────────────────────────────────────
// Every query goes through the server's disk cache, which also does the
// retrying and the fallback between public Overpass servers.
async function overpassFetch(query) {
    if (_overpassRunning < OVERPASS_SERVER_PARALLEL) _overpassRunning++;
    else await new Promise((go) => _overpassWaiting.push(go));
    try {
        return await overpassAskServer(query);
    } finally {
        // Hand the slot straight to the next in line, if any
        const next = _overpassWaiting.shift();
        if (next) next();
        else _overpassRunning--;
    }
}

// At most this many Overpass requests wait on the server at a time. A browser
// opens six HTTP/1.1 connections per host; a batch of lines that are not in
// the cache yet must leave some for the game's own requests (sync, saving).
const OVERPASS_SERVER_PARALLEL = 4;
let _overpassRunning = 0;
const _overpassWaiting = [];

// The server answers 202 while a slow upstream fetch is still running (so no
// single request outlives a reverse proxy's time limit); re-sending the same
// query joins that fetch instead of starting a new one.
async function overpassAskServer(query) {
    const body = 'data=' + encodeURIComponent(query);
    const deadline = Date.now() + 8 * 60 * 1000;

    for (;;) {
        const res = await fetch(`${API_BASE}/overpass`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
        });
        if (res.ok && res.status !== 202) return res.json();

        // 202 = still fetching; 503 = the server's fetch queue is full;
        // 504/522/524 = a proxy in front of the server gave up waiting while
        // the server keeps going in the background.
        const retryable = [202, 503, 504, 522, 524].includes(res.status);
        if (retryable && Date.now() < deadline) {
            await sleep(2000);
            continue;
        }

        let msg = `HTTP ${res.status}`;
        try {
            msg = (await res.json()).message ?? msg;
        } catch (_) {
            /* keep the status text */
        }
        throw new Error(msg);
    }
}
