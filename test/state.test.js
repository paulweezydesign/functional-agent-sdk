import assert from 'node:assert/strict';
import test from 'node:test';
import { createStateMachine } from '../src/core/state.js';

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
