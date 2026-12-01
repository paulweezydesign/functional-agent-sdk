import assert from 'node:assert/strict';
import test from 'node:test';
import { compose, createGuardrail, createRateLimiter, validators, withGuardrails } from '../src/core/guardrails.js';
import { completeHandoff, createAgent, createHandoffChain, createStreamingExecutor, withStreaming } from '../index.js';

test('pattern validators are repeatable and preserve the original regular expression', () => {
  for (const regex of [/safe/g, /safe/y]) {
    regex.lastIndex = 2;
    const validate = validators.pattern(regex);
    assert.equal(validate('safe').isValid, true);
    assert.equal(validate('safe').isValid, true);
    assert.equal(regex.lastIndex, 2);
  }
});

test('guarded streaming fails in either composition order before accessing the provider', async () => {
  let requests = 0;
  const client = { chat: { completions: { create() { requests++; } } } };
  const agent = createAgent({ name: 'guarded' });
  const guard = createGuardrail({ inputValidator: validators.safeContent });
  const guarded = withGuardrails(agent, guard).withName('renamed');
  assert.throws(() => withStreaming(guarded, client), /complete output/);
  assert.throws(() => withGuardrails(withStreaming(agent, client), guard), /complete output/);
  await assert.rejects(createStreamingExecutor(client)(guarded, []).next(), /complete output/);
  assert.equal(requests, 0);
});

test('completion handoff content is checked even when the transcript is safe', async () => {
  const transcript = Object.freeze([{ role: 'assistant', content: 'ok' }]);
  const agent = { name: 'desk', process: () => ({
    messages: transcript, handoff: completeHandoff('person@example.com'),
  }) };
  const guarded = withGuardrails(agent, createGuardrail({ outputValidator: validators.noPersonalInfo }));
  const result = await createHandoffChain(guarded).process('hello');
  assert.equal(result.success, false);
  assert.match(result.error, /Output validation/);
  assert.equal(transcript.length, 1);
});

test('the limiter counts whole invocations across different inputs and expires its window', async () => {
  const clock = Date.now;
  let now = 100;
  Date.now = () => now;
  try {
    const limit = createRateLimiter(2, 10);
    const agent = withGuardrails(createAgent({ name: 'desk' }), limit);
    await agent.process([{ content: 'one' }, { content: 'two' }, { content: 'three' }]);
    await agent.process([]);
    await assert.rejects(agent.process([{ content: 'different' }]), /Input validation/);
    now += 10;
    assert.equal(limit.validateInput('first').isValid, true);
    assert.equal(limit.validateInput('second').isValid, true);
    assert.equal(limit.validateInput('third').isValid, false);
  } finally {
    Date.now = clock;
  }
});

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
