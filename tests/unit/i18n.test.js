'use strict';

// The two languages have to say the same things, and everything the app asks
// for has to be there – a missing text shows up as its bare key on a phone in
// the middle of a game.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Q_LIST, Q_CATEGORY_KEYS, Q_PLACE_KEYS } = require('../../js/questions.js');

const root = path.join(__dirname, '..', '..');
function loadLang(file, name) {
    const context = {};
    vm.runInNewContext(
        fs.readFileSync(path.join(root, 'langs', file), 'utf8') + `;this.out = ${name};`,
        context,
    );
    return context.out;
}
const EN = loadLang('en.js', 'LANG_EN');
const DE = loadLang('de.js', 'LANG_DE');

const jsFiles = fs.readdirSync(path.join(root, 'js')).filter((f) => f.endsWith('.js'));
const js = jsFiles
    .map((f) => fs.readFileSync(path.join(root, 'js', f), 'utf8'))
    .join('\n')
    .replace(/^\s*\/\/.*$/gm, ''); // comments talk about t('key')
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

// Keys that are put together while the app runs
function familyKeys() {
    const keys = [];
    for (const cat of Q_CATEGORY_KEYS) keys.push('qc_' + cat, `qc_${cat}_how`);
    for (const def of Q_LIST) {
        if (def.type === 'photo') {
            keys.push('qn_ph_' + def.name, 'qh_ph_' + def.name, `qs_photos_${def.name}`);
        } else if (def.type === 'thermo') {
            keys.push('qs_thermometer');
        } else if (def.type === 'radar') {
            keys.push('qs_radar', 'qn_choose');
        } else if (def.type === 'tent' || def.type === 'tentline') {
            keys.push('qn_' + def.name, 'qs_tentacles_' + def.name);
        } else {
            keys.push('qn_' + def.name, `qs_${def.cat}_${def.name}`);
        }
    }
    for (const kind of Q_PLACE_KEYS) keys.push('qn_' + kind);
    for (const a of [
        'yes',
        'no',
        'closer',
        'further',
        'hotter',
        'colder',
        'none',
        'sent',
        'cannot',
        'veto',
        'rand',
    ]) {
        keys.push('qa_' + a);
    }
    for (const what of ['position', 'line', 'station', 'distance']) keys.push('q_need_' + what);
    for (const size of ['S', 'M', 'L']) keys.push('size_' + size);
    for (const state of ['ok', 'saving', 'offline']) keys.push('game_sync_' + state);
    for (const problem of ['notfound', 'nogeom', 'error']) keys.push('route_' + problem);
    for (const kind of ['subway', 'light_rail', 'tram', 'monorail', 'train', 'train_long']) {
        keys.push('rc_kind_' + kind);
    }
    for (const n of [1, 2, 3, 4]) keys.push('qn_adm' + n);
    return keys;
}

// Keys written out in the code: t('key'), tf('key', …), data-i18n="key", and
// any quoted word that looks like one (keys are handed around as arguments)
function literalKeys() {
    const keys = new Set();
    for (const m of html.matchAll(/data-i18n(?:-title|-placeholder)?="([a-z0-9_]+)"/gi)) {
        keys.add(m[1]);
    }
    // (a key that is added to – 'qn_adm' + n – is the start of a family)
    for (const m of js.matchAll(/\btf?\(\s*'([A-Za-z0-9_]+)'(?!\s*\+)/g)) keys.add(m[1]);
    return keys;
}

const quotedWords = new Set([...js.matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1]));

test('English and German have exactly the same texts', () => {
    const en = Object.keys(EN).sort();
    const de = Object.keys(DE).sort();
    assert.deepEqual(
        en.filter((key) => !(key in DE)),
        [],
        'missing in German',
    );
    assert.deepEqual(
        de.filter((key) => !(key in EN)),
        [],
        'missing in English',
    );
    for (const key of en) {
        assert.equal(typeof EN[key], 'string', key);
        assert.ok(EN[key].length && DE[key].length, key);
        // the same placeholders in both
        const holes = (text) => [...new Set(text.match(/\{\d\}/g) ?? [])].sort().join();
        assert.equal(holes(DE[key]), holes(EN[key]), `placeholders of ${key}`);
    }
});

test('every text the app asks for exists', () => {
    const missing = [];
    for (const key of literalKeys()) {
        // 'qn_' + name and the like: a family, checked below
        if (key.endsWith('_')) continue;
        if (!(key in EN)) missing.push(key);
    }
    for (const key of familyKeys()) {
        if (!(key in EN)) missing.push(key);
    }
    // keys handed around as plain words: 'btn_round_hide'
    const prefixes = new Set(Object.keys(EN).map((key) => key.split('_')[0]));
    for (const word of quotedWords) {
        const prefix = word.split('_')[0];
        if (!word.includes('_') || word.endsWith('_') || !prefixes.has(prefix)) continue;
        if (
            !/^(btn|status|err|round|q|qa|st|sec|places?|adm|ban|facts|game|map|gz|rc)_/.test(word)
        ) {
            continue;
        }
        if (!(word in EN) && !NOT_TEXTS.has(word)) missing.push(word);
    }
    assert.deepEqual([...new Set(missing)].sort(), []);
});

// Quoted words of the code that look like text keys and are not
const NOT_TEXTS = new Set([
    'st_out', // (this one is a key; the others are ids and classes)
    'map_status',
    'game_status',
    'q_row',
    'adm_auto',
]);

test('no text is left over from something that is gone', () => {
    const families = new Set(familyKeys());
    const literal = literalKeys();
    const unused = Object.keys(EN).filter(
        (key) =>
            !literal.has(key) &&
            !families.has(key) &&
            !quotedWords.has(key) &&
            // reminders of what counts are looked up by the question's name
            !/^qh_/.test(key),
    );
    assert.deepEqual(unused, []);
    // … and every reminder belongs to a question
    const names = new Set(Q_LIST.map((def) => (def.type === 'photo' ? 'ph_' : '') + def.name));
    assert.deepEqual(
        Object.keys(EN).filter((key) => key.startsWith('qh_') && !names.has(key.slice(3))),
        [],
    );
});
