'use strict';

// ── Asking, answering and looking back at questions ───────────────────────────
// How a question goes:
//   1. "Ask a question" opens the picker: every question of the game by
//      category, each with what it would tell right now – how many of the
//      stations that are still possible remain for each answer.
//   2. A tap on one closes the panel and puts a card on the map: the sentence
//      to send, where the seekers are, what their own side of the comparison
//      is (their nearest museum, their distance to the coast) and the shape
//      of the question on the map.
//   3. "Ask" starts the hider's clock and copies the sentence. The card now
//      waits for the answer – one tap – and the map and the list of stations
//      follow from it.
// A thermometer takes two steps (start, travel, ask). Everything asked is in
// the log on the Questions page, where an answer can be corrected, hidden
// from the map or deleted.

// ── What is on this device only ───────────────────────────────────────────────
let qCat = Q_CATEGORY_KEYS[0]; // the category the picker shows
let qBanMode = false; // the picker marks questions a curse has blocked
// The question being put together: { k, m, mText, line, st, random }
let qDraft = null;
// Where the seekers are, set by hand: { lat, lng, label }. Goes before the
// phone's own position – also for trying out "what if we asked from there".
let qPin = null;
let qPinPicking = false; // the next tap on the map sets the pin
let qLogOpen = null; // id of the log entry that shows its buttons
let _qAnnounce = null; // { before } – say what the answer just given did

// ── Where the seekers are ─────────────────────────────────────────────────────
// → { lat, lng, src: 'pin' | 'gps', label, accuracy } or null
function qPosition() {
    if (qPin) return { lat: qPin.lat, lng: qPin.lng, src: 'pin', label: qPin.label };
    if (geoPosition) {
        return {
            lat: geoPosition.lat,
            lng: geoPosition.lng,
            src: 'gps',
            accuracy: geoPosition.accuracy,
            stale: geoStale(),
        };
    }
    return null;
}

const qPoint = (pos) => [+pos.lat.toFixed(6), +pos.lng.toFixed(6)];

function qSetPin(lat, lng, label = null) {
    qPin = { lat, lng, label };
    qPinPicking = false;
    qPositionChanged(true);
}

function qPinPick() {
    qPinPicking = true;
    closeSheetForMap();
    qRenderAll();
}

function qUseGps() {
    qPin = null;
    qPinPicking = false;
    if (geoWatchId === null) toggleGeolocate();
    qPositionChanged(true);
}

// A tap on the map (or on a station) while the pin is being set
addMapClickHook((e) => {
    if (!qPinPicking) return false;
    qSetPin(e.latlng.lat, e.latlng.lng, e.station ? stationName(e.station) : null);
    return true;
});

// The phone reports a new position about once a second; what is shown only
// follows when it has moved enough to matter
let _qShownPos = null;
function qPositionChanged(force = false) {
    const pos = qPosition();
    // the picker works out a whole category for every new position
    const step = sheetTab === 'ask' ? 75 : 10;
    const moved =
        !pos || !_qShownPos
            ? pos !== _qShownPos
            : pos.src !== _qShownPos.src ||
              geoDist(pos.lat, pos.lng, _qShownPos.lat, _qShownPos.lng) > step;
    if (!force && !moved) return;
    _qShownPos = pos;
    if (!inGame()) return;
    qRenderAll();
    topCanvas.redraw();
    baseCanvas.redraw();
}

// ── Names and sentences ───────────────────────────────────────────────────────
const qCatName = (cat) => t('qc_' + cat);

function qName(def, record = null) {
    switch (def.type) {
        case 'thermo':
            return fmtMiles(def.miles);
        case 'radar':
            if (def.miles !== null) return fmtMiles(def.miles);
            return record?.m > 0 ? fmtDist(record.m) : t('qn_choose');
        case 'photo':
            return t('qn_ph_' + def.name);
        default:
            return t('qn_' + def.name);
    }
}

// "Radar: 3 mi (4.83 km)"
function qTitle(record) {
    const def = qDef(record.k);
    return `${qCatName(def.cat)}: ${qName(def, record)}`;
}

// The sentence the seekers send
function qSentence(record) {
    const def = qDef(record.k);
    switch (def.type) {
        case 'thermo':
            return tf('qs_thermometer', fmtMiles(def.miles));
        case 'radar': {
            const metres = qMetres(record);
            const text = def.miles !== null ? fmtMiles(def.miles) : metres ? fmtDist(metres) : '…';
            return tf('qs_radar', text);
        }
        case 'tent':
        case 'tentline':
            return tf('qs_tentacles_' + def.name, fmtMiles(def.miles));
        case 'line':
            return tf('qs_matching_line', record.line ?? '…');
        case 'namelen':
            return tf('qs_matching_namelen', record.st ?? '…', record.len ?? '…');
        default:
            return t(`qs_${def.cat}_${def.name}`);
    }
}

// What an answer is called. record: for the name of a place or line.
function qAnswerLabel(answer, record = null, ref = null) {
    if (answer.startsWith('p:')) {
        const site = ref?.ok ? ref.sites?.find((s) => 'p:' + s.id === answer) : null;
        return site?.name ?? record?.an ?? t('qa_place');
    }
    if (answer.startsWith('l:')) return `${t('lbl_line')} ${answer.slice(2)}`;
    return t('qa_' + answer);
}

// ── The seekers' own side of a question ───────────────────────────────────────
// mine: worded for the hider ("I am …") instead of for the seekers ("You are …")
const Q_REF_TEXTS = {
    near: ['q_ref_near', 'q_mine_near'],
    distSite: ['q_ref_dist_site', 'q_mine_dist_site'],
    dist: ['q_ref_dist', 'q_mine_dist'],
    admin: ['q_ref_admin', 'q_mine_admin'],
};

function qRefHtml(record, def, ref, mine = false) {
    if (!ref.ok) return '';
    const dist = (d) => `<b>${esc(fmtDist(d))}</b>`;
    const name = (text) => `<b>${esc(text)}</b>`;
    const key = (what) => Q_REF_TEXTS[what][mine ? 1 : 0];
    switch (def.type) {
        case 'near':
            return tf(key('near'), name(ref.site.name), dist(ref.d));
        case 'dist':
            return ref.site
                ? tf(key('distSite'), dist(ref.d), name(ref.site.name))
                : tf(key('dist'), dist(ref.d));
        case 'border':
            return tf(key('dist'), dist(ref.d));
        case 'admin':
            return tf(key('admin'), name(ref.area.name));
        case 'tent': {
            const names = ref.sites.slice(0, 5).map((site) => esc(site.name));
            if (ref.sites.length > names.length) names.push('…');
            return tf('q_ref_tent', ref.sites.length, names.join(', '));
        }
        case 'tentline':
            return tf('q_ref_tentline', esc(ref.lines.map((i) => ref.transit.refs[i]).join(', ')));
        case 'namelen':
            return tf('q_ref_namelen', name(record.st), record.len);
        default:
            return '';
    }
}

// The same, in a few words for a row of the picker
function qRefShort(def, ref) {
    if (!ref.ok) return '';
    switch (def.type) {
        case 'near':
            return `${ref.site.name} · ${fmtDist(ref.d)}`;
        case 'dist':
        case 'border':
            return tf('q_short_dist', fmtDist(ref.d));
        case 'admin':
            return ref.area.name;
        case 'tent':
            return tf('q_short_tent', ref.sites.length);
        case 'tentline':
            return ref.lines.map((i) => ref.transit.refs[i]).join(', ');
        default:
            return '';
    }
}

// What is still missing before the tool can work a question out
function qMissing(record, def) {
    if (def.type === 'line' && !record.line) return 'line';
    if (def.type === 'namelen' && !(record.len > 0)) return 'station';
    if (def.type === 'radar' && !qMetres(record)) return 'distance';
    return 'position';
}

// Why the tool cannot work a question out (yet)
// → null or { text, kind: 'need' | 'loading' | 'failed' | 'info' }
function qProblem(record, def, ref) {
    if (ref.ok) return null;
    if (ref.why === 'input') {
        return { kind: 'need', text: t('q_need_' + qMissing(record, def)) };
    }
    if (ref.why === 'nodata') {
        if (def.type === 'tentline') return { kind: 'info', text: t('q_no_lines') };
        const state = qEnsureData(def);
        if (state === 'failed') return { kind: 'failed', text: t('q_data_failed') };
        return { kind: 'loading', text: t('q_data_loading') };
    }
    if (ref.why === 'nothing') {
        const reach = def.type === 'tent' || def.type === 'tentline';
        return { kind: 'info', text: t(reach ? 'q_nothing_reach' : 'q_nothing') };
    }
    return { kind: 'info', text: t(def.type === 'photo' ? 'q_manual_photo' : 'q_manual') };
}

// ── What a question costs ─────────────────────────────────────────────────────
function qCostText(def) {
    const cat = Q_CATEGORIES[def.cat];
    const times = qTimesAsked(qRecords, def.key) + 1;
    let text = tf('q_cost', cat.draw + (chaliceLeft() > 0 ? 1 : 0), cat.keep);
    if (times > 1) text += ' ' + tf('q_cost_times', times);
    return `${text} · ${tf('q_time', qAnswerMinutes(def, gameSize))}`;
}

// ── What a question would tell ────────────────────────────────────────────────
// Kept until the verdicts change (qStamp): the picker shows a whole category
const _qSplits = new Map();
let _qSplitStamp = -1;

function qSplitKey(record) {
    return JSON.stringify([
        record.k,
        record.at?.map((v) => +v.toFixed(4)),
        record.from,
        record.m,
        record.line,
        record.len,
    ]);
}

// → the split, null when there is none, undefined when not worked out yet
function qSplitKnown(record) {
    if (_qSplitStamp !== qStamp) {
        _qSplits.clear();
        _qSplitStamp = qStamp;
    }
    return _qSplits.get(qSplitKey(record));
}

function qSplitNow(record) {
    let split = qSplitKnown(record);
    if (split === undefined) {
        split = qeSplit(record, qWorld(), qCandidates());
        _qSplits.set(qSplitKey(record), split);
    }
    return split;
}

// A split tells nothing when every answer leaves all the stations
const qSplitDull = (split) => qeExpectedLeft(split) > split.total - 0.5;

function qSplitHtml(record, split, ref) {
    if (!split || !split.total) return '';
    if (qSplitDull(split)) return `<div class="split dull">${esc(t('q_split_nothing'))}</div>`;
    const answers = split.answers.filter((answer) => answer.n > 0);
    const bar = answers
        .map((answer, i) => `<span class="s${i % 4}" style="flex:${answer.n}"></span>`)
        .join('');
    let text;
    if (split.answers.length <= 3) {
        text = split.answers
            .map(
                (answer, i) =>
                    `<span class="k${i % 4}">${esc(qAnswerLabel(answer.a, record, ref))} <b>${answer.n}</b></span>`,
            )
            .join('');
    } else {
        const left = Math.round(qeExpectedLeft(split));
        text = `<span>${esc(tf('q_split_avg', left, split.total))}</span>`;
    }
    return `<div class="split"><div class="split-bar">${bar}</div><div class="split-text">${text}</div></div>`;
}

// ── A question that is not asked yet ──────────────────────────────────────────
// The record it would become, from where the seekers are now.
// extra: { m, line, st } what was entered for it
function qRecordFor(def, extra = {}) {
    const pos = qPosition();
    const record = { id: '~' + def.key, k: def.key };
    if (def.type === 'thermo') {
        if (pos) record.from = qPoint(pos);
        return record;
    }
    if (pos) record.at = qPoint(pos);
    if (def.type === 'radar' && def.miles === null && extra.m > 0) record.m = extra.m;
    if (def.type === 'line' && extra.line) record.line = extra.line;
    if (def.type === 'namelen') {
        const name = extra.st ?? qNearStationName();
        if (name) {
            record.st = name;
            record.len = qeNameLength(name);
        }
    }
    return record;
}

// The station the seekers are at, for the name-length question
function qNearStationName() {
    const pos = qPosition();
    const hit = pos ? stationNearest(pos.lat, pos.lng) : null;
    return hit && hit.d <= 500 ? stationName(hit.station) : null;
}

const qDraftRecord = () => (qDraft ? qRecordFor(qDef(qDraft.k), qDraft) : null);

// What the map shows of the question at hand (qpaint.js)
function qActiveRecord() {
    if (qDraft) return qDraftRecord();
    const asked = qAsked();
    if (asked) return asked;
    const travel = qTravel();
    if (!travel) return null;
    const pos = qPosition();
    return pos ? { ...travel, at: qPoint(pos) } : travel;
}

// ── Putting a question together ───────────────────────────────────────────────
function qAskOpen() {
    qBanMode = false;
    showTab('ask');
}

function qDraftOpen(key, { random = false } = {}) {
    const def = qDef(key);
    if (!def || !inGame()) return;
    qDraft = { k: key, random };
    qPinPicking = false;
    qEnsureData(def);
    closeSheetForMap();
    qRenderAll();
    baseCanvas.redraw();
    topCanvas.redraw();
    qFrame(qDraftRecord());
    if (!qPosition() && geoWatchId === null && window.isSecureContext) toggleGeolocate();
}

function qDraftCancel() {
    if (!qDraft && !qPinPicking) return;
    qDraft = null;
    qPinPicking = false;
    qRenderAll();
    baseCanvas.redraw();
    topCanvas.redraw();
}

// The game changed under the draft (another size, the game is gone)
function qDraftDropIfStale() {
    if (!qDraft) return;
    const def = qDef(qDraft.k);
    if (!inGame() || !def.sizes.includes(gameSize)) qDraft = null;
}

// Why the question cannot be asked right now, or null
function qAskBlock(record, def) {
    if (qBanned(def)) return t('q_block_banned');
    if (def.type === 'thermo') {
        // starting a journey is not asking yet
        if (qTravel()) return t('q_block_travel');
        return record.from ? null : t('q_need_position');
    }
    const asked = qAsked();
    if (asked) return tf('q_block_pending', qNumber(asked));
    const ref = qeSeekerRef(record, qWorld());
    if (!ref.ok && ref.why === 'input') return t('q_need_' + qMissing(record, def));
    if (!record.at && def.type !== 'photo' && def.type !== 'manual') return t('q_need_position');
    return null;
}

// What goes to the hider: the sentence, and what clears up what is meant
function qShareText(record) {
    const def = qDef(record.k);
    const ref = qeSeekerRef(record, qWorld());
    const lines = [qSentence(record)];
    const plain = (html) => html.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&');
    if (ref.ok && def.type === 'tent') {
        lines.push(ref.sites.map((site) => site.name).join(' · '));
    } else if (ref.ok && def.type === 'tentline') {
        lines.push(ref.lines.map((i) => ref.transit.refs[i]).join(' · '));
    } else if (ref.ok && ['near', 'dist', 'border', 'admin'].includes(def.type)) {
        lines.push(plain(qRefHtml(record, def, ref, true)));
    }
    if (def.type === 'thermo' && record.from && record.at) {
        lines.push(`${record.from.join(', ')} → ${record.at.join(', ')}`);
    }
    if (def.cat === 'photos') lines.push(t('qh_ph_' + def.name));
    return lines.filter(Boolean).join('\n');
}

function qAsk() {
    if (!qDraft) return;
    const def = qDef(qDraft.k);
    const draft = qDraftRecord();
    if (qAskBlock(draft, def)) return;

    const record = { ...draft, id: qNewId() };
    if (def.type === 'thermo') {
        // the journey starts; the question is asked on arrival
        qDraft = null;
        qPut(record);
        copyText(tf('q_thermo_start_text', fmtMiles(def.miles), record.from.join(', ')));
        setStatus(t('status_thermo_started'), 'ok');
        return;
    }
    record.t0 = Date.now();
    qDraft = null;
    const curse = cursesAfterAsk();
    qPut(record);
    copyText(qShareText(record));
    setStatus([t('status_q_asked'), curse].filter(Boolean).join(' '), 'ok');
}

// The thermometer's seekers have arrived: now it is asked
function qThermoAsk(id) {
    const record = qRecord(id);
    const pos = qPosition();
    if (!record || record.t0 || !pos || qAsked()) return;
    const at = qPoint(pos);
    if (geoDist(...record.from, ...at) < qMetres(record) - 1) return;
    const asked = { ...record, at, t0: Date.now() };
    const curse = cursesAfterAsk();
    qPut(asked);
    copyText(qShareText(asked));
    setStatus([t('status_q_asked'), curse].filter(Boolean).join(' '), 'ok');
}

// ── Answers ───────────────────────────────────────────────────────────────────
function qAnswer(id, answer, name = null) {
    const record = qRecord(id);
    if (!record) return;
    const next = { ...record, a: answer, t1: record.t1 ?? Date.now() };
    delete next.an;
    if (name) next.an = name;
    if (answer !== 'rand') delete next.rnd;
    _qAnnounce = Q_SILENT_ANSWERS.has(answer) ? null : { before: qVerdict.count };
    qPut(next);
}

// The hider named a place the map does not have
async function qAnswerOther(id) {
    const values = await showDialog({
        title: t('q_other_title'),
        bodyHtml: `<p>${esc(t('q_other_body'))}</p>`,
        fields: [{ id: 'name', label: t('q_other_name') }],
    });
    const name = values?.name?.trim();
    if (name) qAnswer(id, 'p:?', name);
}

// The hider played Randomize: this question does not count, and another one
// of the category that has not been asked yet is asked instead
function qRandomize(id) {
    const record = qRecord(id);
    if (!record) return;
    const def = qDef(record.k);
    qPut({ ...record, a: 'rand', rnd: 1, t1: Date.now() });
    const pool = qAvailable(gameSize, def.cat).filter(
        (other) =>
            other.key !== def.key && !qBanned(other) && qTimesAsked(qRecords, other.key) === 0,
    );
    if (!pool.length) {
        setStatus(t('status_random_none'), 'error');
        return;
    }
    const pick = pool[Math.floor(Math.random() * pool.length)];
    qDraftOpen(pick.key, { random: true });
    setStatus(tf('status_random_pick', qName(pick)), 'ok');
}

async function qWithdraw(id) {
    const record = qRecord(id);
    if (!record) return;
    if (!(await confirmRemoval(tf('confirm_del_question', qTitle(record))))) return;
    if (qLogOpen === id) qLogOpen = null;
    qDelete(id);
}

// ── The cards ─────────────────────────────────────────────────────────────────
function qWhereHtml() {
    const pos = qPosition();
    let text;
    if (!pos) text = `<span class="warn">${esc(t('q_where_none'))}</span>`;
    else if (pos.src === 'pin') {
        text = '📌 ' + esc(pos.label ? tf('q_where_pin_at', pos.label) : t('q_where_pin'));
    } else if (pos.stale) {
        const minutes = Math.round((Date.now() - geoPosition.at) / 60000);
        text = `<span class="warn">📍 ${esc(tf('q_where_gps_old', minutes))}</span>`;
    } else text = '📍 ' + esc(tf('q_where_gps', Math.round(pos.accuracy)));

    const gps =
        pos?.src === 'pin' || geoWatchId === null
            ? `<button type="button" class="ghost small" data-act="q-gps">${esc(t('btn_use_gps'))}</button>`
            : '';
    return `
        <div class="where">
            <span class="grow">${text}</span>
            ${gps}
            <button type="button" class="ghost small" data-act="q-pin">${esc(
                t(pos?.src === 'pin' ? 'btn_move_pin' : 'btn_set_pin'),
            )}</button>
        </div>`;
}

function qProblemHtml(problem) {
    if (!problem) return '';
    const retry =
        problem.kind === 'failed'
            ? ` <button type="button" class="ghost small" data-act="q-retry">${esc(t('route_retry'))}</button>`
            : '';
    return `<div class="hud-note ${problem.kind}">${esc(problem.text)}${retry}</div>`;
}

// What has to be entered for some questions
function qInputsHtml(def) {
    if (def.type === 'radar' && def.miles === null) {
        return `
            <label class="hud-input">
                <span>${esc(t('q_in_distance'))}</span>
                <input type="text" inputmode="decimal" id="qInM" class="narrow" value="${esc(qDraft.mText ?? '')}" />
                <span>${units === 'imperial' ? 'mi' : 'km'}</span>
            </label>`;
    }
    if (def.type === 'line') {
        const pos = qPosition();
        const here = pos ? stationNearest(pos.lat, pos.lng) : null;
        const near = here && here.d <= 500 ? here.station.lines : [];
        const refs = (qTransit()?.refs ?? []).slice().sort((a, b) => {
            return (
                near.includes(b) - near.includes(a) ||
                a.localeCompare(b, undefined, { numeric: true })
            );
        });
        return `
            <label class="hud-input">
                <span>${esc(t('q_in_line'))}</span>
                <select id="qInLine" class="grow">
                    <option value="">${esc(t('q_in_line_choose'))}</option>
                    ${refs
                        .map(
                            (ref) =>
                                `<option value="${esc(ref)}"${ref === qDraft.line ? ' selected' : ''}>${esc(ref)}</option>`,
                        )
                        .join('')}
                </select>
            </label>`;
    }
    if (def.type === 'namelen') {
        return `
            <label class="hud-input">
                <span>${esc(t('q_in_station'))}</span>
                <input type="text" id="qInSt" class="grow" value="${esc(qDraft.st ?? qNearStationName() ?? '')}" />
            </label>`;
    }
    return '';
}

function qComposerHtml() {
    const def = qDef(qDraft.k);
    const record = qDraftRecord();
    const world = qWorld();
    const ref = qeSeekerRef(record, world);
    const cat = Q_CATEGORIES[def.cat];
    const thermo = def.type === 'thermo';
    const block = qAskBlock(record, def);
    const hint = LANG['qh_' + (def.cat === 'photos' ? 'ph_' : '') + def.name];

    let body;
    if (thermo) {
        body = `<div class="hud-note info">${esc(tf('q_thermo_how', fmtMiles(def.miles)))}</div>`;
    } else {
        const refHtml = qRefHtml(record, def, ref);
        body = `
            ${refHtml ? `<div class="hud-ref">${refHtml}</div>` : ''}
            ${qProblemHtml(qProblem(record, def, ref))}
            ${qSplitHtml(record, ref.ok ? qSplitNow(record) : null, ref)}`;
    }
    return `
        <div class="hud-card" style="--cat:${Q_COLORS[def.cat]}">
            <div class="hud-head">
                <span class="hud-title">${cat.icon} ${esc(qTitle(record))}</span>
                <button type="button" class="ghost small" data-act="q-cancel" title="${esc(t('dlg_cancel'))}">✕</button>
            </div>
            ${qDraft.random ? `<div class="hud-note info">🎲 ${esc(t('q_random_note'))}</div>` : ''}
            <div class="hud-sentence">${esc(qSentence(record))}</div>
            ${hint ? `<div class="hud-hint">${esc(hint)}</div>` : ''}
            ${qInputsHtml(def)}
            ${qWhereHtml()}
            ${body}
            ${block ? `<div class="hud-note need">${esc(block)}</div>` : ''}
            <div class="hud-foot">
                <span class="hud-cost">${esc(qCostText(def))}</span>
                <button type="button" class="primary" data-act="q-ask"${block ? ' disabled' : ''}>${esc(
                    t(thermo ? 'btn_thermo_start' : 'btn_ask_now'),
                )}</button>
            </div>
        </div>`;
}

// "4:12" left to answer, "+1:30" over time
function qTimerText(record) {
    const limit = qAnswerMinutes(qDef(record.k), gameSize) * 60000;
    const left = record.t0 + limit - Date.now();
    return left >= 0 ? fmtClock(left / 1000) : '+' + fmtClock(-left / 1000);
}
const qTimerOver = (record) =>
    Date.now() > record.t0 + qAnswerMinutes(qDef(record.k), gameSize) * 60000;

// The answers a question can get, as buttons. current: the one that is set.
function qAnswerButtons(record, { current = null, counts = true } = {}) {
    const world = qWorld();
    const ref = qeSeekerRef(record, world);
    const split = counts && ref.ok ? qSplitNow(record) : null;
    const buttons = qeAnswers(record, world, ref).map((answer) => {
        const n = split?.answers.find((entry) => entry.a === answer.a)?.n;
        return `
            <button type="button" class="answer${answer.a === current ? ' active' : ''}" data-act="q-answer"
                data-id="${esc(record.id)}" data-a="${esc(answer.a)}" data-name="${esc(answer.name ?? '')}">
                <span>${esc(qAnswerLabel(answer.a, record, ref))}</span>
                ${n === undefined ? '' : `<small>${esc(tf('q_leaves', n))}</small>`}
            </button>`;
    });
    if (qDef(record.k).type === 'tent') {
        buttons.push(`
            <button type="button" class="answer${current === 'p:?' ? ' active' : ''}" data-act="q-other" data-id="${esc(record.id)}">
                <span>${esc(current === 'p:?' && record.an ? record.an : t('qa_other'))}</span>
            </button>`);
    }
    return `<div class="answers${buttons.length > 3 ? ' many' : ''}">${buttons.join('')}</div>`;
}

function qPendingHtml(record) {
    const def = qDef(record.k);
    const ref = qeSeekerRef(record, qWorld());
    const id = esc(record.id);
    const act = (name, key) =>
        `<button type="button" class="ghost small" data-act="${name}" data-id="${id}">${esc(t(key))}</button>`;
    const refHtml = qRefHtml(record, def, ref);
    return `
        <div class="hud-card" style="--cat:${Q_COLORS[def.cat]}">
            <div class="hud-head">
                <span class="hud-title"><span class="log-num">${qNumber(record)}</span> ${Q_CATEGORIES[def.cat].icon} ${esc(qTitle(record))}</span>
                <span class="timer${qTimerOver(record) ? ' over' : ''}" data-timer="${id}">${qTimerText(record)}</span>
            </div>
            <div class="hud-sentence">${esc(qSentence(record))}</div>
            ${refHtml ? `<div class="hud-ref">${refHtml}</div>` : ''}
            ${qProblemHtml(qProblem(record, def, ref))}
            <div class="hud-label">${esc(t('q_answer_label'))}</div>
            ${qAnswerButtons(record)}
            <div class="hud-more">
                ${act('q-veto', 'btn_q_veto')}
                ${act('q-random', 'btn_q_random')}
                ${def.cat === 'photos' ? '' : act('q-cannot', 'btn_q_cannot')}
            </div>
            <div class="hud-foot">
                <button type="button" class="ghost small" data-copy="${esc(qShareText(record))}">${esc(t('btn_q_copy'))}</button>
                <span class="grow"></span>
                ${act('q-withdraw', 'btn_q_withdraw')}
            </div>
        </div>`;
}

// A thermometer on its way
function qTravelHtml(record) {
    const def = qDef(record.k);
    const pos = qPosition();
    const need = qMetres(record);
    const gone = pos ? geoDist(...record.from, pos.lat, pos.lng) : 0;
    const there = pos && gone >= need - 1;
    const live = pos ? { ...record, at: qPoint(pos) } : null;
    const ref = live ? qeSeekerRef(live, qWorld()) : null;
    const asked = qAsked();
    const id = esc(record.id);
    let note = '';
    if (!pos) note = t('q_need_position');
    else if (!there) note = tf('q_thermo_more', fmtDist(need - gone));
    else if (asked) note = tf('q_block_pending', qNumber(asked));
    return `
        <div class="hud-card" style="--cat:${Q_COLORS[def.cat]}">
            <div class="hud-head">
                <span class="hud-title">${Q_CATEGORIES[def.cat].icon} ${esc(qTitle(record))}</span>
                <button type="button" class="ghost small" data-act="q-withdraw" data-id="${id}" title="${esc(t('btn_q_withdraw'))}">✕</button>
            </div>
            <div class="hud-ref">${tf('q_thermo_gone', `<b>${esc(fmtDist(gone))}</b>`, esc(fmtDist(need)))}</div>
            <div class="progress"><span style="width:${Math.min(100, Math.round((gone / need) * 100))}%"></span></div>
            ${qWhereHtml()}
            ${ref?.ok && there ? qSplitHtml(live, qSplitNow(live), ref) : ''}
            ${note ? `<div class="hud-note need">${esc(note)}</div>` : ''}
            <div class="hud-foot">
                <span class="hud-cost">${esc(qCostText(def))}</span>
                <button type="button" class="primary" data-act="q-arrive" data-id="${id}"${
                    there && !asked ? '' : ' disabled'
                }>${esc(t('btn_ask_now'))}</button>
            </div>
        </div>`;
}

// ── The card on the map ───────────────────────────────────────────────────────
function qHudHtml() {
    if (!inGame()) return '';
    if (qPinPicking) {
        return `
            <div class="hud-card slim">
                <span class="grow">📌 ${esc(t('q_pin_pick'))}</span>
                <button type="button" class="ghost small" data-act="q-pin-cancel">${esc(t('dlg_cancel'))}</button>
            </div>`;
    }
    if (placeAdding()) {
        return `
            <div class="hud-card slim">
                <span class="grow">➕ ${esc(t('place_add_pick'))}</span>
                <button type="button" class="ghost small" data-act="q-place-cancel">${esc(t('dlg_cancel'))}</button>
            </div>`;
    }
    if (qDraft) return qComposerHtml();
    const asked = qAsked();
    if (asked) return qPendingHtml(asked);
    const travel = qTravel();
    return `
        ${travel ? qTravelHtml(travel) : ''}
        <button type="button" class="primary big hud-ask" data-act="q-open">${esc(t('btn_ask'))}</button>`;
}

// ── The Questions page ────────────────────────────────────────────────────────
function qEffectText(record, def, ref) {
    if (Q_SILENT_ANSWERS.has(record.a)) return '';
    if (!ref.ok) return t('q_effect_none');
    const n = qRuledOutBy(record.id);
    return n ? tf('q_effect_out', n) : t('q_effect_zero');
}

function qLogItemHtml(record) {
    const def = qDef(record.k);
    const ref = qeSeekerRef(record, qWorld());
    const id = esc(record.id);
    const open = qLogOpen === record.id;
    const effect = qEffectText(record, def, ref);
    const sub = [
        fmtTime(record.t0 ?? record.u),
        `<b>${esc(qAnswerLabel(record.a, record, ref))}</b>`,
        effect ? esc(effect) : '',
        record.off ? esc(t('q_hidden')) : '',
    ].filter(Boolean);

    let detail = '';
    if (open) {
        const refHtml = qRefHtml(record, def, ref);
        const silent = (answer, key) =>
            `<button type="button" class="ghost small${record.a === answer ? ' active' : ''}" data-act="q-answer" data-id="${id}" data-a="${answer}">${esc(t(key))}</button>`;
        detail = `
            <div class="log-detail">
                <div class="hud-sentence">${esc(qSentence(record))}</div>
                ${refHtml ? `<div class="hud-ref">${refHtml}</div>` : ''}
                ${qProblemHtml(qProblem(record, def, ref))}
                <div class="hud-label">${esc(t('q_change_label'))}</div>
                ${qAnswerButtons(record, { current: record.a, counts: false })}
                <div class="hud-more">
                    ${silent('veto', 'btn_q_veto')}
                    ${def.cat === 'photos' ? '' : silent('cannot', 'btn_q_cannot')}
                </div>
                <div class="hud-more">
                    ${record.at ? `<button type="button" class="ghost small" data-act="q-show" data-id="${id}">${esc(t('btn_q_show'))}</button>` : ''}
                    <button type="button" class="ghost small" data-act="q-toggle" data-id="${id}">${esc(
                        t(record.off ? 'btn_q_unhide' : 'btn_q_hide'),
                    )}</button>
                    <span class="grow"></span>
                    <button type="button" class="ghost small danger" data-act="q-withdraw" data-id="${id}">${esc(t('btn_q_delete'))}</button>
                </div>
            </div>`;
    }
    return `
        <div class="log-item${open ? ' open' : ''}${record.off ? ' off' : ''}">
            <button type="button" class="item log-row" data-act="q-log" data-id="${id}">
                <span class="log-num" style="background:${Q_COLORS[def.cat]}">${qNumber(record)}</span>
                <div class="item-text">
                    <div>${Q_CATEGORIES[def.cat].icon} ${esc(qTitle(record))}</div>
                    <div class="item-sub">${sub.join(' · ')}</div>
                </div>
                <span class="chev">${open ? '⌄' : '›'}</span>
            </button>
            ${detail}
        </div>`;
}

function qPageRender() {
    const asked = qAsked();
    const travel = qTravel();
    let pending = '';
    if (qDraft) {
        pending = `
            <button type="button" class="item" data-act="q-back">
                <div class="item-text">
                    <div>${esc(tf('q_composing', qTitle(qDraftRecord())))}</div>
                    <div class="item-sub">${esc(t('q_composing_sub'))}</div>
                </div>
                <span class="chev">›</span>
            </button>`;
    }
    if (asked) pending += qPendingHtml(asked);
    if (travel) pending += qTravelHtml(travel);
    domPatch(document.getElementById('qPending'), pending);

    const answered = qRecords.filter((record) => record.a).reverse();
    const head = answered.length
        ? `<h2>${esc(t('q_log_title'))} <span class="muted">${answered.length}</span></h2>`
        : `<p class="hint">${esc(t('q_log_empty'))}</p>`;
    domPatch(document.getElementById('qLog'), head + answered.map(qLogItemHtml).join(''));
}

// ── The picker ────────────────────────────────────────────────────────────────
let _qSplitQueue = [];
let _qSplitTimer = null;

// Work out the previews of the picker a few at a time, so that the page
// stays responsive while (say) twenty kinds of places are gone through
function qSplitWork() {
    _qSplitTimer = null;
    const start = performance.now();
    while (_qSplitQueue.length && performance.now() - start < 12) {
        qSplitNow(_qSplitQueue.shift());
    }
    if (sheetTab === 'ask') qPickerRender();
}

function qPickRowHtml(def, best) {
    const world = qWorld();
    const record = qRecordFor(def);
    const ref = qeSeekerRef(record, world);
    const banned = qBanned(def);
    const times = qTimesAsked(qRecords, def.key);

    let sub = '';
    let split = null;
    if (ref.ok) {
        sub = qRefShort(def, ref);
        split = qSplitKnown(record);
    } else if (def.type !== 'thermo') {
        const problem = qProblem(record, def, ref);
        // where the seekers are is asked for once, at the top of the page
        if (problem && !(problem.kind === 'need' && qMissing(record, def) === 'position')) {
            sub = problem.text;
        }
    }
    if (def.type === 'tent' || def.type === 'tentline' || def.type === 'thermo') {
        sub = [def.type === 'thermo' ? '' : fmtMiles(def.miles), sub].filter(Boolean).join(' · ');
    }

    const badges = [
        banned ? '<span class="badge ban">🚫</span>' : '',
        times ? `<span class="badge">${esc(tf('q_asked_times', times))}</span>` : '',
        best === def.key ? `<span class="badge best">★ ${esc(t('q_best'))}</span>` : '',
    ].join('');
    return `
        <button type="button" class="q-row${banned ? ' banned' : ''}" data-act="q-pick" data-key="${esc(def.key)}">
            <div class="q-row-main">
                <span class="q-name">${esc(qName(def))}</span>
                ${badges}
            </div>
            ${sub ? `<div class="q-row-sub">${esc(sub)}</div>` : ''}
            ${split ? qSplitHtml(record, split, ref) : ''}
        </button>`;
}

function qPickerRender() {
    if (sheetTab !== 'ask' || !inGame()) return;
    const available = qAvailable(gameSize);
    const cats = Q_CATEGORY_KEYS.filter((cat) => available.some((def) => def.cat === cat));
    if (!cats.includes(qCat)) qCat = cats[0];

    domPatch(document.getElementById('qWhere'), qBanMode ? '' : qWhereHtml());
    domPatch(
        document.getElementById('qCats'),
        cats
            .map(
                (cat) => `
            <button type="button" class="cat${cat === qCat ? ' active' : ''}" style="--cat:${Q_COLORS[cat]}" data-act="q-cat" data-cat="${cat}">
                <span class="cat-icon">${Q_CATEGORIES[cat].icon}</span>
                <span>${esc(qCatName(cat))}${qBan.has('cat:' + cat) ? ' 🚫' : ''}</span>
            </button>`,
            )
            .join('') +
            `<button type="button" class="cat ban${qBanMode ? ' active' : ''}" data-act="q-banmode">
                <span class="cat-icon">🚫</span><span>${esc(t('q_ban_mode'))}</span>
            </button>`,
    );

    const cat = Q_CATEGORIES[qCat];
    const catBanned = qBan.has('cat:' + qCat);
    let info;
    if (qBanMode) {
        info = `
            <p>${esc(t('q_ban_how'))}</p>
            <button type="button" class="ghost wide${catBanned ? ' active' : ''}" data-act="q-bancat">${esc(
                tf(catBanned ? 'q_ban_cat_on' : 'q_ban_cat', qCatName(qCat)),
            )}</button>`;
    } else {
        const photoMin = Q_SIZES[gameSize].photoMin;
        info = `
            <p><i>${esc(t('qc_' + qCat + '_how'))}</i></p>
            <p>${esc(tf('q_cost', cat.draw, cat.keep))} · ${esc(tf('q_time', qCat === 'photos' ? photoMin : Q_ANSWER_MIN))}</p>
            ${catBanned ? `<p class="warn">🚫 ${esc(t('q_cat_banned'))}</p>` : ''}`;
    }
    domPatch(document.getElementById('qCatInfo'), info);

    const defs = available.filter((def) => def.cat === qCat);
    // start loading what the category needs, and queue what is not worked out
    let best = null;
    let bestLeft = Infinity;
    const world = qWorld();
    const queue = [];
    for (const def of defs) {
        qEnsureData(def);
        if (qBanMode) continue;
        const record = qRecordFor(def);
        if (!qeSeekerRef(record, world).ok) continue;
        const split = qSplitKnown(record);
        if (split === undefined) queue.push(record);
        else if (split && split.total && !qSplitDull(split) && !qBanned(def)) {
            const left = qeExpectedLeft(split);
            if (left < bestLeft - 1e-9) {
                bestLeft = left;
                best = def.key;
            }
        }
    }
    _qSplitQueue = queue;
    if (queue.length) _qSplitTimer ??= setTimeout(qSplitWork, 0);
    if (queue.length || defs.length < 2) best = null; // not all known yet

    domPatch(
        document.getElementById('qPickList'),
        defs.map((def) => qPickRowHtml(def, best)).join(''),
    );
}

// ── Everything that shows questions ───────────────────────────────────────────
function qRenderAll() {
    const hud = document.getElementById('hud');
    domPatch(hud, qHudHtml());
    // a card that is being typed into keeps the map in view
    document.body.classList.toggle('hud-card-open', !!hud.querySelector('.hud-card'));

    const asked = inGame() ? qAsked() : null;
    document.getElementById('tabBadgeQ').textContent = asked ? '●' : '';
    if (!inGame()) return;

    if (_qAnnounce) {
        const out = _qAnnounce.before - qVerdict.count;
        _qAnnounce = null;
        if (stationList.length && !qVerdict.count) setStatus(t('st_none_left'), 'error');
        else {
            const key =
                out === 1
                    ? 'status_q_effect_one'
                    : out > 0
                      ? 'status_q_effect'
                      : 'status_q_no_effect';
            setStatus(tf(key, out, qVerdict.count), 'ok');
        }
    }
    if (sheetTab === 'questions') qPageRender();
    if (sheetTab === 'ask') qPickerRender();
}

// The clocks of the cards, once a second
setInterval(() => {
    if (!inGame()) return;
    document.querySelectorAll('[data-timer]').forEach((el) => {
        const record = qRecord(el.dataset.timer);
        if (!record?.t0) return;
        el.textContent = qTimerText(record);
        el.classList.toggle('over', qTimerOver(record));
    });
}, 1000);

// ── Taps ──────────────────────────────────────────────────────────────────────
// Put what a question is about in view – above the card on the map, below the
// chips. A distance is shown as its circle; everything else can rule out
// stations anywhere, so the whole play area is shown.
function qFrame(record) {
    const centre = record.at ?? record.from;
    const metres = qMetres(record);
    let bounds = null;
    if (centre && metres) {
        const corner = (bearing) => geoDest(centre[0], centre[1], bearing, metres * 1.1);
        bounds = L.latLngBounds([corner(0), corner(90), corner(180), corner(270)]);
        if (record.from) bounds.extend(record.from);
    } else {
        const zone = gzBounds();
        if (zone) {
            bounds = L.latLngBounds([zone[0], zone[1]], [zone[2], zone[3]]);
        } else if (stationList.length) {
            bounds = L.latLngBounds(stationList.map((s) => [s.lat, s.lng]));
        }
        if (bounds && centre) bounds.extend(centre);
    }
    if (!bounds) {
        if (centre) map.setView(centre, Math.max(map.getZoom(), 14), { animate: false });
        return;
    }
    const card = document.getElementById('hud').offsetHeight;
    map.fitBounds(bounds, {
        animate: false,
        maxZoom: 16,
        paddingTopLeft: [16, 64],
        paddingBottomRight: [16, Math.min(card, map.getSize().y / 2) + 16],
    });
}

function qShowOnMap(record) {
    closeSheetForMap();
    qFrame(record);
}

document.addEventListener('click', (e) => {
    const button = e.target.closest?.('[data-act^="q-"]');
    if (!button || button.disabled || !inGame()) return;
    const { act, id } = button.dataset;
    switch (act) {
        case 'q-open':
            return qAskOpen();
        case 'q-back':
            return showTab('map');
        case 'q-cat':
            qCat = button.dataset.cat;
            return qPickerRender();
        case 'q-banmode':
            qBanMode = !qBanMode;
            return qPickerRender();
        case 'q-bancat':
            return qSetBan('cat:' + qCat, !qBan.has('cat:' + qCat));
        case 'q-pick': {
            const def = qDef(button.dataset.key);
            if (qBanMode) return qSetBan(def.key, !qBan.has(def.key));
            if (qBanned(def)) return setStatus(t('q_block_banned'), 'error');
            return qDraftOpen(def.key);
        }
        case 'q-cancel':
            return qDraftCancel();
        case 'q-pin':
            return qPinPick();
        case 'q-pin-cancel':
            qPinPicking = false;
            return qRenderAll();
        case 'q-place-cancel':
            return placeAddCancel();
        case 'q-gps':
            return qUseGps();
        case 'q-retry': {
            const record = qActiveRecord() ?? qRecord(qLogOpen);
            if (record) qNeeds(qDef(record.k)).forEach(qDataLoad);
            return qRenderAll();
        }
        case 'q-ask':
            return qAsk();
        case 'q-arrive':
            return qThermoAsk(id);
        case 'q-answer':
            return qAnswer(id, button.dataset.a, button.dataset.name || null);
        case 'q-other':
            return qAnswerOther(id);
        case 'q-veto':
            return qAnswer(id, 'veto');
        case 'q-cannot':
            return qAnswer(id, 'cannot');
        case 'q-random':
            return qRandomize(id);
        case 'q-withdraw':
            return qWithdraw(id);
        case 'q-log':
            qLogOpen = qLogOpen === id ? null : id;
            return qPageRender();
        case 'q-show':
            return qShowOnMap(qRecord(id));
        case 'q-toggle': {
            const record = qRecord(id);
            const next = { ...record };
            if (record.off) delete next.off;
            else next.off = 1;
            return qPut(next);
        }
    }
});

// What is typed into the card on the map
document.getElementById('hud').addEventListener('input', (e) => {
    if (!qDraft) return;
    if (e.target.id === 'qInM') {
        qDraft.mText = e.target.value;
        const value = parseFloat(e.target.value.replace(',', '.'));
        qDraft.m = value > 0 ? value * (units === 'imperial' ? M_PER_MILE : 1000) : null;
    } else if (e.target.id === 'qInLine') {
        qDraft.line = e.target.value || null;
    } else if (e.target.id === 'qInSt') {
        qDraft.st = e.target.value.trim();
    } else {
        return;
    }
    qRenderAll();
    baseCanvas.redraw();
    topCanvas.redraw();
});
