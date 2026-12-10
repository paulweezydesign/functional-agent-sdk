import assert from 'node:assert/strict';
import test from 'node:test';
import { createReducer, createState, createStateMachine, lenses, updateHelpers } from '../src/core/state.js';

test('writable paths validate all segments, snapshot arrays and update only own fields', () => {
  const state = createState({ prototype: 'own value' });
  assert.throws(() => state.setIn('prototype', 2), /path/);
  for (const key of ['__proto__', 'prototype', 'constructor']) {
    assert.throws(() => lenses.path(['safe', key]), /path/);
  }
  assert.throws(() => updateHelpers.set(['constructor'], 2)({}), /path/);
  const path = ['items', 0];
  const lens = lenses.path(path);
  path[0] = 'elsewhere';
  assert.deepEqual(lens.set('new')({ items: ['old'] }), { items: ['new'] });
  assert.deepEqual(state.setIn('toString.label', 'own').getIn('toString'), { label: 'own' });
});

test('getIn isolates selected nested values and returns the default for missing paths', () => {
  const state = createState({ settings: { enabled: true, items: [1] } });
  const copy = state.getIn('settings');
  copy.enabled = false;
  copy.items.push(2);
  assert.deepEqual(state.getIn('settings'), { enabled: true, items: [1] });
  assert.equal(state.getIn('settings.enabled.missing', 'default'), 'default');
});

test('can and transition check the original context before any action', () => {
  const actions = [];
  const machine = createStateMachine({
    initial: 'idle', context: { count: 1 },
    states: { idle: { on: { GO: { target: 'done',
      guard: (ctx, event) => ctx.count === 1 && event.allowed,
      actions: [(ctx) => { actions.push(ctx.count); }, (ctx) => ({ count: ctx.count + 1 })],
    } } }, done: {} },
  });
  assert.equal(machine.can({ type: 'GO' }), false);
  assert.equal(machine.transition({ type: 'GO' }), null);
  assert.equal(machine.can({ type: 'GO', allowed: true }), true);
  assert.deepEqual(actions, []);
  assert.deepEqual(machine.transition({ type: 'GO', allowed: true }), { state: 'done', context: { count: 2 } });
  assert.deepEqual(actions, [1]);
});

test('dispatch notifies subscribed listeners after committing state and supports unsubscribe', () => {
  const store = createReducer((state, action) => ({ count: state.count + action.by }), { count: 0 });
  const seen = [];
  const unsubscribe = store.subscribe.add((state, action) => {
    assert.deepEqual(state, store.getState());
    seen.push([state.count, action]);
  });
  const action = { by: 2 };
  assert.deepEqual(store.dispatch(action), { count: 2 });
  unsubscribe();
  store.dispatch({ by: 3 });
  assert.deepEqual(seen, [[2, action]]);
  assert.deepEqual(store.getState(), { count: 5 });
});

test('recovery entries increment attempts until the retry guard rejects another error', () => {
  const machine = createStateMachine({
    initial: 'working',
    context: { attempts: 0 },
    states: {
      working: {
        entry: () => {},
        on: { ERROR: { target: 'recovery', guard: (ctx) => ctx.attempts < 3 } },
      },
      recovery: {
        entry: (ctx) => ({ ...ctx, attempts: ctx.attempts + 1 }),
        on: { RETRY: 'working' },
      },
    },
  });

  for (let attempts = 1; attempts <= 3; attempts++) {
    assert.equal(machine.transition({ type: 'ERROR' }).context.attempts, attempts);
    assert.equal(machine.transition({ type: 'RETRY' }).context.attempts, attempts);
  }
  assert.equal(machine.transition({ type: 'ERROR' }), null);
  assert.deepEqual(machine.getState(), { state: 'working', context: { attempts: 3 } });
});
