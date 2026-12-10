'use strict';

// ── Self-hosted server integration ────────────────────────────────────────────
// When the page is served by the bundled server (see server/), /api/* provides
//   – a disk cache in front of Overpass and Nominatim,
//   – one shared, password-protected game whose map state lives on the server,
//   – named preset maps.
// On a plain static host (GitHub Pages, runserver.py) none of that exists:
// serverAvailable stays false, the public APIs are called directly and the
// map state is only kept in this browser's localStorage.
const API_BASE = 'api';
const TOKEN_KEY = 'hs.gameToken';

let serverAvailable = false;

function apiToken() {
    return localStorage.getItem(TOKEN_KEY);
}

function apiSetToken(token) {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// JSON request against the server. Never throws on HTTP errors – the caller
// gets { status, ok, data } and decides; only network failures throw.
async function apiFetch(path, { method = 'GET', body, timeoutMs = 0, keepalive = false } = {}) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const token = apiToken();
    if (token) headers.Authorization = 'Bearer ' + token;

    const ctrl = timeoutMs ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
        const res = await fetch(`${API_BASE}/${path}`, {
            method,
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined,
            cache: 'no-store',
            keepalive,
            signal: ctrl?.signal,
        });
        let data = null;
        if (res.status !== 204) {
            try {
                data = await res.json();
            } catch (_) {
                /* non-JSON body (e.g. a proxy error page) */
            }
        }
        return { status: res.status, ok: res.ok, data };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

// Probe for the server. Returns its status object or null on a static host.
async function apiDetect() {
    try {
        const r = await apiFetch('status', { timeoutMs: 8000 });
        if (r.ok && r.data?.ok === true) {
            serverAvailable = true;
            return r.data;
        }
    } catch (_) {
        /* no server */
    }
    serverAvailable = false;
    return null;
}

// ── Nominatim (through the server cache when available) ──────────────────────
// endpoint: 'search' | 'reverse' | 'lookup'
async function nominatimFetch(endpoint, params) {
    const qs = new URLSearchParams(params).toString();
    const url = serverAvailable
        ? `${API_BASE}/nominatim/${endpoint}?${qs}`
        : `https://nominatim.openstreetmap.org/${endpoint}?${qs}`;
    const res = await fetch(url);
    if (!res.ok) {
        let msg = `Nominatim: HTTP ${res.status}`;
        try {
            msg = (await res.json()).message ?? msg;
        } catch (_) {
            /* keep the status text */
        }
        throw new Error(msg);
    }
    return res.json();
}
