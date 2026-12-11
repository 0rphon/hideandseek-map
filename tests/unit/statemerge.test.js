'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    STATE_LISTS,
    normaliseState,
    setupOnly,
    withSetupOf,
    withNewRound,
    stateIsEmpty,
    statesEqual,
    listDiff,
    mergeStates,
    stateRecords,
    recordText,
    cleanRecord,
} = require('../../js/statemerge.js');

const S = (o = {}) => normaliseState(o);
// A question record as it is stored: JSON text
const q = (id, u, extra = {}) =>
    JSON.stringify({ id, u, k: 'radar:3', at: [52.5, 13.4], t0: 1, ...extra });
const ids = (state, key = 'q') =>
    stateRecords(state, key)
        .map((r) => r.id)
        .sort();

test('normaliseState fills every list, drops junk and duplicates', () => {
    const s = S({ city: '  Berlin ', route: ['U2', 'U2', '', 7, null, 'M10'], bogus: [1] });
    assert.equal(s.city, 'Berlin');
    assert.equal(s.size, 'M');
    assert.deepEqual(s.route, ['U2', 'M10']);
    for (const key of STATE_LISTS) assert.ok(Array.isArray(s[key]), key);
    assert.equal(s.bogus, undefined);
    assert.deepEqual(S(null), S({}));
    assert.deepEqual(S('nope').q, []);
    assert.equal(S({ size: 'L' }).size, 'L');
    assert.equal(S({ size: 'XL' }).size, 'M');
});

test('what the old question tools saved is not carried over', () => {
    const s = S({
        city: 'Berlin',
        r: ['52.5,13.4,1'],
        rq: ['1,2,3,y'],
        tent: ['x'],
        layers: ['zoo'],
    });
    assert.deepEqual(Object.keys(s).sort(), ['city', 'size', 'v', ...STATE_LISTS].sort());
});

test('records: broken ones are dropped, the newest version of each is kept', () => {
    const s = S({
        q: [
            q('a', 1),
            q('a', 5, { a: 'yes' }),
            q('a', 3, { a: 'no' }),
            q('b', 2),
            'not json',
            JSON.stringify({ id: 'c', u: 1, k: 'no:such' }),
            JSON.stringify({ u: 1, k: 'radar:3' }),
            JSON.stringify([1, 2]),
        ],
    });
    assert.deepEqual(ids(s), ['a', 'b']);
    assert.equal(stateRecords(s, 'q').find((r) => r.id === 'a').a, 'yes');
    // written the same way whatever order the keys came in
    const one = S({ q: ['{"k":"radar:3","id":"z","u":4,"t0":9}'] });
    const two = S({ q: ['{"t0":9,"u":4,"id":"z","k":"radar:3"}'] });
    assert.deepEqual(one.q, two.q);
    // the same change time: every device keeps the same one
    const tie = [q('t', 7, { a: 'yes' }), q('t', 7, { a: 'no' })];
    assert.deepEqual(S({ q: tie }).q, S({ q: [...tie].reverse() }).q);
});

test('other records keep texts, numbers and points, and need an id', () => {
    assert.deepEqual(
        cleanRecord({ id: 'round', hider: 'Ada', t0: 5, at: [1, 2], x: { no: 1 }, y: null }),
        {
            at: [1, 2],
            hider: 'Ada',
            id: 'round',
            t0: 5,
            u: 0,
        },
    );
    assert.equal(cleanRecord({ hider: 'Ada' }), null);
    assert.equal(cleanRecord('x'), null);
    assert.equal(recordText({ b: 1, a: 2 }), '{"a":2,"b":1}');
    const s = S({ rd: ['{"id":"round","u":2,"t0":100}', '{"id":"round","u":1,"t0":50}'] });
    assert.deepEqual(stateRecords(s, 'rd'), [{ id: 'round', t0: 100, u: 2 }]);
});

test('statesEqual ignores list order but not content', () => {
    assert.ok(statesEqual(S({ route: ['U2', 'M10'] }), S({ route: ['M10', 'U2'] })));
    assert.ok(!statesEqual(S({ route: ['U2'] }), S({ route: ['U2', 'M10'] })));
    assert.ok(!statesEqual(S({ city: 'Berlin' }), S({ city: 'Bremen' })));
    assert.ok(!statesEqual(S({ size: 'S' }), S({ size: 'M' })));
    assert.ok(!statesEqual(S({ out: ['1,2'] }), S({ ban: ['1,2'] })));
    assert.ok(statesEqual(S({ q: [q('a', 1), q('b', 1)] }), S({ q: [q('b', 1), q('a', 1)] })));
    assert.ok(!statesEqual(S({ q: [q('a', 1)] }), S({ q: [q('a', 2, { a: 'yes' })] })));
});

test('listDiff', () => {
    assert.deepEqual(listDiff(['a', 'b'], ['b', 'c']), { remove: ['a'], add: ['c'] });
    assert.deepEqual(listDiff([], []), { remove: [], add: [] });
});

test('merge: no local edits → exactly the remote state', () => {
    const base = S({ city: 'Berlin', route: ['U2'] });
    const remote = S({ city: 'Berlin', route: ['U2', 'U8'], q: [q('a', 1)] });
    assert.ok(statesEqual(mergeStates(base, base, remote), remote));
});

test('merge: no remote edits → exactly the local state', () => {
    const base = S({ city: 'Berlin', route: ['U2'], out: ['1,1'] });
    const local = S({ city: 'Berlin', route: ['U8'], out: ['1,1', '2,2'], size: 'L' });
    assert.ok(statesEqual(mergeStates(base, local, base), local));
});

test('merge: additions on both sides are kept', () => {
    const base = S({ route: ['U2'] });
    const local = S({ route: ['U2', 'U8'], q: [q('a', 1)] });
    const remote = S({ route: ['U2', 'M10'], q: [q('b', 1)] });
    const m = mergeStates(base, local, remote);
    assert.deepEqual(m.route.sort(), ['M10', 'U2', 'U8']);
    assert.deepEqual(ids(m), ['a', 'b']);
});

test('merge: a removal on either side wins over the other side keeping it', () => {
    const base = S({ route: ['U2', 'U8', 'M10'], q: [q('a', 1), q('b', 1)] });
    const local = S({ route: ['U2', 'M10'], q: [q('a', 1), q('b', 1)] });
    const remote = S({ route: ['U2', 'U8'], q: [q('b', 1)] });
    const m = mergeStates(base, local, remote);
    assert.deepEqual(m.route, ['U2']);
    assert.deepEqual(ids(m), ['b']);
});

test('merge: a question answered here and one asked there both arrive', () => {
    const base = S({ q: [q('a', 1)] });
    const local = S({ q: [q('a', 5, { a: 'yes', t1: 9 })] });
    const remote = S({ q: [q('a', 1), q('b', 4)] });
    const m = mergeStates(base, local, remote);
    assert.deepEqual(ids(m), ['a', 'b']);
    assert.equal(stateRecords(m, 'q').find((r) => r.id === 'a').a, 'yes');
});

test('merge: the same question changed on both devices – the later change stays, once', () => {
    const base = S({ q: [q('a', 1)] });
    const local = S({ q: [q('a', 5, { a: 'yes' })] });
    const remote = S({ q: [q('a', 8, { a: 'no' })] });
    const m = mergeStates(base, local, remote);
    assert.equal(m.q.length, 1);
    assert.equal(stateRecords(m, 'q')[0].a, 'no');
    // … whichever device does the merging
    const other = mergeStates(base, remote, local);
    assert.deepEqual(other.q, m.q);
});

test('merge: a question removed there but changed here comes back with the change', () => {
    const base = S({ q: [q('a', 1)] });
    const local = S({ q: [q('a', 5, { a: 'yes' })] });
    const remote = S({ q: [] });
    assert.deepEqual(ids(mergeStates(base, local, remote)), ['a']);
});

test('merge: city and size follow whoever changed them, local wins a tie', () => {
    const base = S({ city: 'Berlin', size: 'M' });
    assert.equal(mergeStates(base, base, S({ city: 'Bremen' })).city, 'Bremen');
    assert.equal(mergeStates(base, S({ city: 'Hamburg' }), base).city, 'Hamburg');
    assert.equal(mergeStates(base, S({ city: 'Hamburg' }), S({ city: 'Bremen' })).city, 'Hamburg');
    assert.equal(mergeStates(base, base, S({ city: 'Berlin', size: 'L' })).size, 'L');
    assert.equal(mergeStates(base, S({ city: 'Berlin', size: 'S' }), base).size, 'S');
});

test('merge result re-merged against the new base is stable (no ping-pong)', () => {
    const base = S({ route: ['U2'], q: [q('a', 1)] });
    const local = S({ route: ['U2', 'U8'], q: [q('a', 3, { a: 'yes' })] });
    const remote = S({ route: ['U2', 'M10'], q: [q('a', 1), q('b', 2)] });
    const merged = mergeStates(base, local, remote);
    // the next round: remote is the base now, nothing new on the server
    const again = mergeStates(remote, merged, remote);
    assert.ok(statesEqual(again, merged));
});

test('setupOnly keeps the map and drops everything of a game', () => {
    const full = S({
        city: 'Berlin',
        size: 'L',
        gz: ['o:R62422'],
        route: ['U2'],
        adm: ['1=4'],
        q: [q('a', 1)],
        out: ['52.5,13.4'],
        ban: ['radar:3'],
        rd: ['{"id":"round","u":1,"t0":5}'],
        px: ['museum:n1'],
        pa: ['{"id":"p1","u":1,"kind":"museum","name":"X","at":[52.5,13.4]}'],
        res: ['{"id":"r1","u":1,"hider":"Ada","secs":3600}'],
    });
    const setup = setupOnly(full);
    assert.equal(setup.city, 'Berlin');
    assert.equal(setup.size, 'L');
    assert.deepEqual(setup.gz, ['o:R62422']);
    assert.deepEqual(setup.route, ['U2']);
    assert.deepEqual(setup.adm, ['1=4']);
    for (const key of ['q', 'out', 'ban', 'rd', 'px', 'pa', 'res'])
        assert.deepEqual(setup[key], []);
    // the original is untouched
    assert.equal(full.q.length, 1);
});

test('withSetupOf: another map under the questions of a running game', () => {
    const game = S({
        city: 'Berlin',
        route: ['U2'],
        q: [q('a', 1)],
        px: ['museum:n1'],
        out: ['1,2'],
    });
    const map = S({ city: 'Bremen', size: 'S', route: ['1', '4'], gz: ['c:53,8,5,x'] });
    const next = withSetupOf(game, map);
    assert.equal(next.city, 'Bremen');
    assert.equal(next.size, 'S');
    assert.deepEqual(next.route, ['1', '4']);
    assert.deepEqual(next.gz, ['c:53,8,5,x']);
    assert.deepEqual(ids(next), ['a']);
    assert.deepEqual(next.px, ['museum:n1']);
    assert.deepEqual(next.out, ['1,2']);
});

test('withNewRound: the questions go, the map and what the game keeps stay', () => {
    const game = S({
        city: 'Berlin',
        route: ['U2'],
        q: [q('a', 1)],
        out: ['1,2'],
        ban: ['radar:3'],
        rd: ['{"id":"round","u":1,"t0":5}'],
        px: ['museum:n1'],
        res: ['{"id":"r1","u":1,"hider":"Ada","secs":3600}'],
    });
    const next = withNewRound(game);
    for (const key of ['q', 'out', 'ban', 'rd']) assert.deepEqual(next[key], []);
    assert.deepEqual(next.route, ['U2']);
    assert.deepEqual(next.px, ['museum:n1']);
    assert.equal(next.res.length, 1);
});

test('stateIsEmpty', () => {
    assert.ok(stateIsEmpty(S()));
    assert.ok(stateIsEmpty(S({ size: 'L' })));
    assert.ok(!stateIsEmpty(S({ city: 'Berlin' })));
    assert.ok(!stateIsEmpty(S({ route: ['U2'] })));
});
