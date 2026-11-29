import assert from 'node:assert/strict';
import test from 'node:test';
import {
  completeHandoff, createHandoffChain, createRouter, delegateTo, withHandoffCapability,
} from '../src/core/handoff.js';

test('a router miss completes with the current answer after a single invocation', async () => {
  let calls = 0;
  const agent = withHandoffCapability({
    name: 'router',
    process(messages) {
      assert.equal(++calls, 1, 'the chain called the same agent again');
      return { messages: [...messages, { role: 'assistant', content: 'answer' }] };
    },
  }, createRouter([]).route);

  const result = await createHandoffChain(agent).process('question');
  assert.equal(result.success, true);
  assert.equal(result.result, 'answer');
  assert.equal(result.history.length, 1);
});

test('normal completion selects the last assistant answer, including an empty answer', async () => {
  for (const content of ['answer', '']) {
    const agent = {
      name: 'writer',
      process: (messages) => ({ messages: [
        ...messages,
        { role: 'assistant', content: 'earlier' },
        { role: 'assistant', content },
        { role: 'tool', content: 'tool detail' },
      ] }),
    };
    const result = await createHandoffChain(agent).process('question');
    assert.equal(result.result, content);
  }
});

test('delegation and completion carry agent context and routing metadata in order', async () => {
  const first = {
    name: 'first',
    process: () => ({
      context: { token: 1, owner: 'first' },
      handoff: delegateTo('next', 'work', { owner: 'next' }),
    }),
  };
  const next = {
    name: 'next',
    process(messages, context) {
      assert.deepEqual(context, { request: 7, token: 1, owner: 'next' });
      assert.equal(messages[0].content, 'work');
      return { context: { done: true }, handoff: completeHandoff('finished') };
    },
  };
  const context = { request: 7 };
  const result = await createHandoffChain(first, next).process('start', context);
  assert.equal(result.result, 'finished');
  assert.deepEqual(result.finalContext, { request: 7, token: 1, owner: 'next', done: true });
  assert.deepEqual(context, { request: 7 });
});
