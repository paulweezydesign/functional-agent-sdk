import assert from 'node:assert/strict';
import test from 'node:test';
import { compose, createGuardrail, validators, withGuardrails } from '../src/core/guardrails.js';

test('input guards inspect each message before calling the agent', async () => {
  let calls = 0;
  const rejected = [];
  const guard = createGuardrail({
    inputValidator: compose(validators.required, validators.safeContent),
    onInputError: (result) => rejected.push(result.value),
  });
  const guarded = withGuardrails({ process: () => { calls++; } }, guard);
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'please ' }, { type: 'text', text: 'hack' }] },
    { role: 'user', content: 'hello' },
  ];
  await assert.rejects(guarded.process(messages), /Input validation failed/);
  assert.deepEqual(rejected, ['please hack']);
  assert.equal(calls, 0);
});

test('output guards check reply text and leave input history and context out of output validation', async () => {
  const guard = createGuardrail({
    inputValidator: validators.safeContent,
    outputValidator: validators.noPersonalInfo,
  });
  const messages = [{ role: 'user', content: 'sender@example.com' }];
  const context = { note: 'please hack' };
  let reply = 'received';
  const agent = withGuardrails({
    process: (input, ctx) => ({
      messages: [...structuredClone(input), { role: 'assistant', content: [{ type: 'text', text: reply }] }],
      context: ctx,
    }),
  }, guard);
  assert.equal((await agent.process(messages, context)).context, context);
  reply = 'contact@example.com';
  await assert.rejects(agent.process(messages, context), (error) => {
    assert.deepEqual(error.validationErrors, ['Contains potential personal information']);
    return /Output validation failed/.test(error.message);
  });
});
