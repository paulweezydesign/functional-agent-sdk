import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createAgent, createOpenAIExecutor, createStreamingExecutor, createTool,
  fromOpenAISchema, toOpenAIFormat, withStreaming,
} from '../index.js';

test('imported and native tool schemas keep their shape in ordinary and streaming requests', async () => {
  const parameters = {
    type: 'object',
    properties: {
      record: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      limit: { type: 'integer' },
    },
    required: ['record'],
    additionalProperties: false,
  };
  const imported = fromOpenAISchema({ name: 'lookup', description: 'Look up a record', strict: false, parameters })
    .withExecutor(async () => 'found');
  const native = createTool({ name: 'echo', parameters: {
    type: { type: 'string', required: true }, count: { type: 'integer', required: false },
  } });
  const expected = [parameters, {
    type: 'object', properties: { type: { type: 'string' }, count: { type: 'integer' } }, required: ['type'],
  }];
  assert.deepEqual([imported, native].map((tool) => toOpenAIFormat(tool).function.parameters), expected);
  assert.equal(imported.validate({}).isValid, false);
  const agent = createAgent({ name: 'desk', tools: [imported, native] });
  const requests = [];
  const client = { chat: { completions: { create: async (request) => {
    requests.push(request);
    return request.stream ? [] : { choices: [{ message: { role: 'assistant', content: 'ok' } }] };
  } } } };
  await createOpenAIExecutor(client)(agent, []);
  const stream = withStreaming(agent, client).withModel('stream-model').stream([]);
  for await (const event of stream) assert.equal(event.type, 'done');
  assert.equal(requests[1].model, 'stream-model');
  for (const request of requests) {
    assert.deepEqual(request.tools.map((tool) => tool.function.parameters), expected);
    assert.equal(request.tools[0].function.strict, false);
  }
});

test('each streaming tool call event holds an independent snapshot', async () => {
  const chunks = [
    { index: 0, id: 'call', function: { name: 'echo', arguments: '{"value":' } },
    { index: 0, function: { arguments: '"hello"}' } },
  ].map((call) => ({ choices: [{ delta: { tool_calls: [call] } }] }));
  const client = { chat: { completions: { create: async () => chunks } } };
  const tool = createTool({ name: 'echo', execute: ({ value }) => value });
  const events = [];
  for await (const event of createStreamingExecutor(client)({ tools: [tool] }, [])) events.push(event);
  assert.equal(events[0].toolCalls[0].function.arguments, '{"value":');
  assert.equal(events[1].toolCalls[0].function.arguments, '{"value":"hello"}');
  assert.equal(events[2].toolResults[0].result, 'hello');
  assert.notEqual(events[1].toolCalls[0].function, events[3].message.tool_calls[0].function);
});
