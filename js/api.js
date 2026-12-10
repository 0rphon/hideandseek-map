'use strict';

// ── The server (see server/) ──────────────────────────────────────────────────
// The page is served by the bundled server; /api/* provides
//   – a disk cache in front of Overpass and Nominatim,
//   – one shared, password-protected game whose map state lives on the server,
//   – the saved maps a game is started from.
const API_BASE = 'api';
const TOKEN_KEY = 'hs.gameToken';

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

// The server's status: { ok, game: { id, name } | null, authed }.
// Null when it cannot be reached.
async function apiStatus() {
    try {
        const r = await apiFetch('status', { timeoutMs: 8000 });
        if (r.ok && r.data?.ok === true) return r.data;
    } catch (_) {
        /* unreachable */
    }
    return null;
}

// ── Nominatim (through the server's cache) ────────────────────────────────────
// endpoint: 'search' | 'reverse' | 'lookup'
// lang: Nominatim localises names with it and the server caches per language.
//       Sent explicitly (the app language, not the browser's list of preferred
//       languages) so that all devices of a game share one cache entry.
async function nominatimFetch(endpoint, params, lang = _activeLang) {
    const qs = new URLSearchParams(params).toString();
    const res = await fetch(`${API_BASE}/nominatim/${endpoint}?${qs}`, {
        headers: { 'Accept-Language': lang },
    });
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
