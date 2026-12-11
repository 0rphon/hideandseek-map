'use strict';

// ── The round: its clock, the results and the curses ──────────────────────────
// A round is one hider's run. Its clock is part of the saved game, so every
// seeker's phone shows the same time:
//   hiding period → seeking → found
// The seeking time is what counts in the end. It stands still while the hider
// is late with an answer (the rules pause the hider's clock for that) and
// while the game is paused by hand (the Move card, a break).
//
// qRoundRec (qgame.js): { id: 'round', u, hider, h0, s0, f, p0, pt, bonus }
//   h0     when the hiding period started (ms)
//   s0     when seeking starts – set together with h0, to its end
//   f      when the hider was found
//   p0     paused since;  pt: ms paused before that
//   bonus  minutes of time bonus in the hider's hand when found

function roundPut(changes) {
    const next = { id: 'round', ...(qRoundRec ?? {}), ...changes, u: Date.now() };
    for (const key of Object.keys(next)) {
        if (next[key] === null || next[key] === '') delete next[key];
    }
    qRoundRec = next;
    qChanged();
    roundRender();
}

// 'none' | 'hiding' | 'seeking' | 'paused' | 'found'
function roundPhase(now = Date.now()) {
    const rd = qRoundRec;
    if (!rd?.s0) return 'none';
    if (rd.f) return 'found';
    if (now < rd.s0) return 'hiding';
    return rd.p0 ? 'paused' : 'seeking';
}

// Time the hider took too long to answer, up to `end`
function roundLateMs(end) {
    const start = qRoundRec?.s0 ?? 0;
    let late = 0;
    for (const record of qRecords) {
        if (!record.t0 || record.t0 < start) continue;
        const due = record.t0 + qAnswerMinutes(qDef(record.k), gameSize) * 60000;
        late += Math.max(0, Math.min(record.t1 ?? end, end) - due);
    }
    return late;
}

// The hider's time so far, in ms
function roundSeekMs(now = Date.now()) {
    const rd = qRoundRec;
    if (!rd?.s0) return 0;
    const end = rd.f ?? now;
    const paused = (rd.pt ?? 0) + (rd.p0 ? Math.max(0, end - rd.p0) : 0);
    return Math.max(0, end - rd.s0 - paused - roundLateMs(end));
}

function roundClockText(now = Date.now()) {
    const phase = roundPhase(now);
    if (phase === 'none') return '';
    if (phase === 'hiding') return fmtClock((qRoundRec.s0 - now) / 1000);
    return fmtClock(roundSeekMs(now) / 1000);
}

const ROUND_ICONS = { none: '⏱', hiding: '🙈', seeking: '⏱', paused: '⏸', found: '🏁' };

// ── Curses that change what can be asked ──────────────────────────────────────
// Kept in the game's `ban` list next to the blocked questions:
//   'cat:photos'  a whole category is blocked
//   'spotty'      … by Spotty Memory: the seekers roll for it again after
//                 every question
//   'chalice:2'   Overflowing Chalice: one more card for the next 2 questions
function chaliceLeft() {
    for (const entry of qBan) {
        if (entry.startsWith('chalice:')) return Number(entry.slice(8)) || 0;
    }
    return 0;
}

function chaliceSet(n) {
    for (const entry of [...qBan]) {
        if (entry.startsWith('chalice:')) qBan.delete(entry);
    }
    if (n > 0) qBan.add('chalice:' + n);
}

function roundCategories() {
    return Q_CATEGORY_KEYS.filter((cat) => Q_CATEGORIES[cat].sizes.includes(gameSize));
}

// Spotty Memory: a die decides which category is blocked, and decides again
// after every question. The die is the players' own – nothing is rolled here;
// the seekers say what came up (in place of the category blocked before).
let _spottyChoosing = false; // the categories are on offer on the Game page

function spottySet(cat) {
    for (const entry of [...qBan]) {
        if (entry.startsWith('cat:')) qBan.delete(entry);
    }
    qBan.add('spotty');
    qBan.add('cat:' + cat);
}

// A question was asked: what the curses do now. → text to tell the seekers
function cursesAfterAsk() {
    const left = chaliceLeft();
    if (left > 0) chaliceSet(left - 1);
    return qBan.has('spotty') ? t('status_spotty_again') : '';
}

function banLabel(entry) {
    if (entry.startsWith('cat:')) return tf('ban_cat', qCatName(entry.slice(4)));
    const def = qDef(entry);
    return def ? `${qCatName(def.cat)}: ${qName(def)}` : entry;
}

// ── Drawing ───────────────────────────────────────────────────────────────────
function roundCardHtml() {
    const rd = qRoundRec ?? {};
    const now = Date.now();
    const phase = roundPhase(now);
    const size = Q_SIZES[gameSize];
    const btn = (act, key, cls = 'ghost', arg = '') =>
        `<button type="button" class="${cls} wide" data-act="${act}">${esc(arg === '' ? t(key) : tf(key, arg))}</button>`;
    const clock = `<div class="clock" data-round-clock>${roundClockText(now)}</div>`;
    const hider = rd.hider ? ` · ${esc(rd.hider)}` : '';

    if (phase === 'none') {
        return `
            <h2>${esc(t('sec_round'))}</h2>
            <label class="field">
                <span>${esc(t('round_hider'))}</span>
                <input type="text" id="roundHider" maxlength="40" value="${esc(rd.hider ?? '')}" />
            </label>
            ${btn('rd-hide', 'btn_round_hide', 'primary', size.hidingMin)}
            ${btn('rd-seek', 'btn_round_seek')}`;
    }
    if (phase === 'hiding') {
        return `
            <h2>${esc(t('round_hiding'))}${hider}</h2>
            ${clock}
            <p class="hint">${esc(tf('round_hiding_until', fmtTime(rd.s0)))}</p>
            ${btn('rd-seek', 'btn_round_seek')}
            ${btn('rd-reset', 'btn_round_reset', 'ghost danger')}`;
    }
    const late = roundLateMs(rd.f ?? now);
    const lateNote =
        late >= 1000 ? `<p class="hint">${esc(tf('round_late', fmtClock(late / 1000)))}</p>` : '';
    if (phase === 'found') {
        const bonus = rd.bonus ?? 0;
        const total = roundSeekMs(now) / 1000 + bonus * 60;
        return `
            <h2>${esc(t('round_found'))}${hider}</h2>
            ${clock}
            ${lateNote}
            <label class="field">
                <span>${esc(t('round_bonus'))}</span>
                <input type="number" id="roundBonus" class="narrow" inputmode="numeric" min="0" value="${bonus || ''}" />
            </label>
            <p class="hint">${esc(tf('round_total', fmtClock(total)))}</p>
            ${btn('rd-next', 'btn_round_next', 'primary')}
            ${btn('rd-unfound', 'btn_round_unfound')}`;
    }
    return `
        <h2>${esc(t(phase === 'paused' ? 'round_paused' : 'round_seeking'))}${hider}</h2>
        ${clock}
        <p class="hint">${esc(tf('round_since', fmtTime(rd.s0)))}</p>
        ${lateNote}
        ${btn('rd-found', 'btn_round_found', 'primary')}
        ${phase === 'paused' ? btn('rd-resume', 'btn_round_resume') : btn('rd-pause', 'btn_round_pause')}
        ${btn('rd-new', 'btn_round_new', 'ghost danger')}`;
}

function resultsHtml() {
    if (!qResults.length) return '';
    const total = (r) => (r.secs ?? 0) + (r.bonus ?? 0) * 60;
    const sorted = [...qResults].sort((a, b) => total(b) - total(a));
    return `
        <h2>${esc(t('sec_results'))}</h2>
        <div class="items">
            ${sorted
                .map(
                    (r, i) => `
                <div class="item">
                    <div class="item-text">
                        <div>${i === 0 ? '🏆 ' : ''}${esc(r.hider ?? t('round_hider_unknown'))} · <b>${fmtClock(total(r))}</b></div>
                        <div class="item-sub">${esc(
                            tf('result_detail', fmtClock(r.secs ?? 0), r.bonus ?? 0, r.n ?? 0),
                        )}</div>
                    </div>
                    <button type="button" class="danger" data-act="rd-result-del" data-id="${esc(r.id)}" title="✕">✕</button>
                </div>`,
                )
                .join('')}
        </div>`;
}

function cursesHtml() {
    const chalice = chaliceLeft();
    const spotty = qBan.has('spotty');
    const bans = [...qBan].filter((entry) => entry !== 'spotty' && !entry.startsWith('chalice:'));
    const rows = bans.map(
        (entry) => `
        <div class="item">
            <div class="item-text">🚫 ${esc(banLabel(entry))}${
                spotty && entry.startsWith('cat:')
                    ? ` <span class="muted">${esc(t('ban_spotty'))}</span>`
                    : ''
            }</div>
            <button type="button" class="danger" data-act="rd-unban" data-ban="${esc(entry)}" title="✕">✕</button>
        </div>`,
    );
    if (chalice) {
        rows.push(`
        <div class="item">
            <div class="item-text">🍷 ${esc(tf('ban_chalice', chalice))}</div>
            <button type="button" class="danger" data-act="rd-chalice-off" title="✕">✕</button>
        </div>`);
    }
    return `
        <h2>${esc(t('sec_cards'))}</h2>
        <p class="hint">${esc(t('curses_hint'))}</p>
        <button type="button" class="ghost wide" data-act="rd-drained">${esc(t('btn_curse_drained'))}</button>
        <button type="button" class="ghost wide${_spottyChoosing ? ' active' : ''}" data-act="rd-spotty">${esc(t(spotty ? 'btn_curse_spotty_again' : 'btn_curse_spotty'))}</button>
        ${
            _spottyChoosing
                ? `<div class="spotty">
            <p class="hint">${esc(t('curses_spotty_choose'))}</p>
            <div class="spotty-cats">${roundCategories()
                .map(
                    (cat) =>
                        `<button type="button" class="ghost" data-act="rd-spotty-set" data-cat="${cat}">${Q_CATEGORIES[cat].icon} ${esc(qCatName(cat))}</button>`,
                )
                .join('')}</div>
        </div>`
                : ''
        }
        <button type="button" class="ghost wide" data-act="rd-chalice">${esc(t('btn_curse_chalice'))}</button>
        <div class="items">${rows.join('')}</div>`;
}

function roundRender() {
    const game = inGame();
    const phase = game ? roundPhase() : 'none';
    const chip = document.getElementById('chipClock');
    chip.dataset.phase = phase;
    chip.textContent = `${ROUND_ICONS[phase]} ${phase === 'none' ? t('chip_round') : roundClockText()}`;
    if (!game) return;
    domPatch(document.getElementById('roundCard'), roundCardHtml());
    const results = document.getElementById('resultsCard');
    domPatch(results, resultsHtml());
    results.hidden = !qResults.length;
    domPatch(document.getElementById('cardsCard'), cursesHtml());
}

// The clocks, once a second
let _roundPhaseShown = 'none';
setInterval(() => {
    if (!inGame()) return;
    const phase = roundPhase();
    if (phase !== _roundPhaseShown) {
        // the hiding period ran out
        if (_roundPhaseShown === 'hiding' && phase === 'seeking') {
            setStatus(t('status_seeking_started'), 'ok');
        }
        _roundPhaseShown = phase;
        roundRender();
        return;
    }
    if (phase === 'none') return;
    const text = roundClockText();
    document.getElementById('chipClock').textContent = `${ROUND_ICONS[phase]} ${text}`;
    document.querySelectorAll('[data-round-clock]').forEach((el) => (el.textContent = text));
}, 1000);

// ── A new round ───────────────────────────────────────────────────────────────
// Nothing asked, nothing ruled out; the places the players corrected and the
// results stay.
function roundClear() {
    qRecords = [];
    qOut = new Set();
    qBan = new Set();
    qRoundRec = null;
    qDraft = null;
    qLogOpen = null;
    qChanged();
    roundRender();
}

async function roundNew({ save }) {
    const rd = qRoundRec ?? {};
    const ok = await confirmDialog({
        title: t('round_new_title'),
        bodyHtml: `<p>${esc(t(save ? 'round_next_body' : 'round_new_body'))}</p>`,
        okLabel: t('btn_round_new_confirm'),
        danger: !save,
    });
    if (!ok || !inGame()) return;
    if (save) {
        qResults.push({
            id: qNewId(),
            u: Date.now(),
            hider: rd.hider ?? '',
            secs: Math.round(roundSeekMs() / 1000),
            bonus: rd.bonus ?? 0,
            n: qRecords.filter((record) => record.t0 && !record.rnd).length,
            end: rd.f ?? Date.now(),
        });
    }
    roundClear();
    setStatus(t('status_round_new'), 'ok');
}

// ── Taps ──────────────────────────────────────────────────────────────────────
document.addEventListener('click', async (e) => {
    const button = e.target.closest?.('[data-act^="rd-"]');
    if (!button || !inGame()) return;
    const now = Date.now();
    const rd = qRoundRec ?? {};
    switch (button.dataset.act) {
        case 'rd-hide':
            return roundPut({ h0: now, s0: now + Q_SIZES[gameSize].hidingMin * 60000 });
        case 'rd-seek':
            return roundPut({ h0: rd.h0 ?? now, s0: now });
        case 'rd-reset':
            return roundPut({ h0: null, s0: null, f: null, p0: null, pt: null });
        case 'rd-found':
            // a pause ends with the round
            return roundPut({
                f: now,
                p0: null,
                pt: (rd.pt ?? 0) + (rd.p0 ? now - rd.p0 : 0) || null,
            });
        case 'rd-unfound':
            return roundPut({ f: null });
        case 'rd-pause':
            return roundPut({ p0: now });
        case 'rd-resume':
            return roundPut({ p0: null, pt: (rd.pt ?? 0) + (rd.p0 ? now - rd.p0 : 0) });
        case 'rd-next':
            return roundNew({ save: true });
        case 'rd-new':
            return roundNew({ save: false });
        case 'rd-result-del': {
            const result = qResults.find((r) => r.id === button.dataset.id);
            if (!result || !(await confirmRemoval(t('confirm_del_result')))) return;
            qResults = qResults.filter((r) => r !== result);
            qChanged();
            return roundRender();
        }
        case 'rd-drained':
            qBanMode = true;
            return showTab('ask');
        case 'rd-spotty':
            _spottyChoosing = !_spottyChoosing;
            return roundRender();
        case 'rd-spotty-set': {
            const cat = button.dataset.cat;
            if (!roundCategories().includes(cat)) return;
            _spottyChoosing = false;
            spottySet(cat);
            qChanged();
            return setStatus(tf('status_spotty', qCatName(cat)), 'ok');
        }
        case 'rd-chalice':
            chaliceSet(3);
            return qChanged();
        case 'rd-chalice-off':
            chaliceSet(0);
            return qChanged();
        case 'rd-unban': {
            const entry = button.dataset.ban;
            qBan.delete(entry);
            // the category Spotty Memory blocked goes with the curse
            if (entry.startsWith('cat:')) qBan.delete('spotty');
            return qChanged();
        }
    }
});

document.addEventListener('change', (e) => {
    if (!inGame()) return;
    if (e.target.id === 'roundHider') roundPut({ hider: e.target.value.trim().slice(0, 40) });
    if (e.target.id === 'roundBonus') {
        const minutes = Math.max(0, Math.round(Number(e.target.value) || 0));
        roundPut({ bonus: minutes || null });
    }
});
