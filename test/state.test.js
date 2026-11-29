import assert from 'node:assert/strict';
import test from 'node:test';
import { createReducer, createStateMachine } from '../src/core/state.js';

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
