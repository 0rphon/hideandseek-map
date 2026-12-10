'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    normaliseState,
    setupOnly,
    withSetupOf,
    stateIsEmpty,
    statesEqual,
    listDiff,
    mergeStates,
} = require('../../js/statemerge.js');

const S = (o = {}) => normaliseState(o);

test('normaliseState fills every list, drops junk and duplicates', () => {
    const s = S({ city: '  Berlin ', route: ['U2', 'U2', '', 7, null, 'M10'], bogus: [1] });
    assert.equal(s.city, 'Berlin');
    assert.deepEqual(s.route, ['U2', 'M10']);
    assert.deepEqual(s.layers, []);
    assert.equal(s.bogus, undefined);
    assert.deepEqual(S(null), S({}));
    assert.deepEqual(S('nope').tent, []);
});

test('statesEqual ignores list order but not content', () => {
    assert.ok(statesEqual(S({ route: ['U2', 'M10'] }), S({ route: ['M10', 'U2'] })));
    assert.ok(!statesEqual(S({ route: ['U2'] }), S({ route: ['U2', 'M10'] })));
    assert.ok(!statesEqual(S({ city: 'Berlin' }), S({ city: 'Bremen' })));
    assert.ok(!statesEqual(S({ r: ['1,2,3'] }), S({ rq: ['1,2,3'] })));
});

test('listDiff', () => {
    assert.deepEqual(listDiff(['a', 'b'], ['b', 'c']), { remove: ['a'], add: ['c'] });
    assert.deepEqual(listDiff([], []), { remove: [], add: [] });
});

test('merge: no local edits → exactly the remote state', () => {
    const base = S({ city: 'Berlin', route: ['U2'] });
    const remote = S({ city: 'Berlin', route: ['U2', 'U8'], rq: ['1,2,3,y'] });
    assert.ok(statesEqual(mergeStates(base, base, remote), remote));
});

test('merge: no remote edits → exactly the local state', () => {
    const base = S({ city: 'Berlin', route: ['U2'], layers: ['stations'] });
    const local = S({ city: 'Berlin', route: ['U8'], layers: ['stations', 'zoo'] });
    assert.ok(statesEqual(mergeStates(base, local, base), local));
});

test('merge: additions on both sides are kept', () => {
    const base = S({ route: ['U2'] });
    const local = S({ route: ['U2', 'U8'], rq: ['1,1,1,y'] });
    const remote = S({ route: ['U2', 'M10'], rq: ['2,2,2,n'] });
    const m = mergeStates(base, local, remote);
    assert.deepEqual(m.route.sort(), ['M10', 'U2', 'U8']);
    assert.deepEqual(m.rq.sort(), ['1,1,1,y', '2,2,2,n']);
});

test('merge: a removal on either side wins over the other side keeping it', () => {
    const base = S({ route: ['U2', 'U8', 'M10'] });
    const local = S({ route: ['U2', 'M10'] }); // removed U8
    const remote = S({ route: ['U2', 'U8'] }); // removed M10
    assert.deepEqual(mergeStates(base, local, remote).route, ['U2']);
});

test('merge: an edited entry replaces the old one', () => {
    const base = S({ rq: ['52.5,13.4,1,y'] });
    const local = S({ rq: ['52.5,13.4,1,n'] }); // answer flipped here
    const remote = S({ rq: ['52.5,13.4,1,y', '52.6,13.5,2,y'] }); // question added there
    assert.deepEqual(mergeStates(base, local, remote).rq.sort(), [
        '52.5,13.4,1,n',
        '52.6,13.5,2,y',
    ]);
});

test('merge: city follows whoever changed it, local wins a tie', () => {
    const base = S({ city: 'Berlin' });
    assert.equal(mergeStates(base, base, S({ city: 'Bremen' })).city, 'Bremen');
    assert.equal(mergeStates(base, S({ city: 'Köln' }), base).city, 'Köln');
    assert.equal(mergeStates(base, S({ city: 'Köln' }), S({ city: 'Bremen' })).city, 'Köln');
});

test('merge result re-merged against the new base is stable (no ping-pong)', () => {
    const base = S({ route: ['U2'] });
    const local = S({ route: ['U2', 'U8'] });
    const remote = S({ route: ['M10', 'U2'] });
    const merged = mergeStates(base, local, remote);
    // Device B receives `merged` with base = remote and no further local edits
    assert.ok(statesEqual(mergeStates(remote, remote, merged), merged));
    // Device A after saving: base = merged, local = merged
    assert.ok(statesEqual(mergeStates(merged, merged, merged), merged));
});

test('setupOnly keeps the map and drops every question', () => {
    const game = S({
        city: 'Berlin',
        layers: ['hospitals'],
        bnd: ['admin2'],
        gz: ['o:R62422'],
        route: ['U2'],
        r: ['52.5,13.4,2'],
        rq: ['52.5,13.4,1,y'],
        tent: ['museum,15,km,52.5,13.4,0'],
    });
    const map = setupOnly(game);
    assert.deepEqual(map, {
        v: 1,
        city: 'Berlin',
        layers: ['hospitals'],
        bnd: ['admin2'],
        gz: ['o:R62422'],
        route: ['U2'],
        r: [],
        rq: [],
        tent: [],
    });
    assert.equal(game.r.length, 1, 'the argument is left alone');
    // junk in, clean state out
    assert.deepEqual(setupOnly(null), S({}));
    assert.deepEqual(setupOnly({ city: 7, route: 'U2' }), S({}));
});

test('withSetupOf: another map under the questions of a running game', () => {
    const game = S({
        city: 'Berlin',
        route: ['U2'],
        gz: ['o:R62422'],
        r: ['52.5,13.4,2'],
        rq: ['52.5,13.4,1,y'],
    });
    const other = S({ city: 'Potsdam', route: ['91'], layers: ['plz'], r: ['1,1,1'] });
    const next = withSetupOf(game, other);
    assert.equal(next.city, 'Potsdam');
    assert.deepEqual(next.route, ['91']);
    assert.deepEqual(next.layers, ['plz']);
    assert.deepEqual(next.gz, []);
    assert.deepEqual(next.r, ['52.5,13.4,2'], "the game's questions, not the map's");
    assert.deepEqual(next.rq, ['52.5,13.4,1,y']);
    assert.notEqual(next.r, game.r, 'a copy');
});

test('stateIsEmpty', () => {
    assert.ok(stateIsEmpty(S({})));
    assert.ok(!stateIsEmpty(S({ city: 'Berlin' })));
    assert.ok(!stateIsEmpty(S({ route: ['U2'] })));
    assert.ok(!stateIsEmpty(S({ rq: ['52.5,13.4,1,y'] })));
});
