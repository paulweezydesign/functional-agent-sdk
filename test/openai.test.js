import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createAgent, createOpenAIExecutor, createStreamingExecutor, createTool,
  fromOpenAISchema, toOpenAIFormat, withOpenAI, withStreaming,
} from '../index.js';

const toolCall = (id, name, args) => ({
  id, type: 'function', function: { name, arguments: JSON.stringify(args) },
});
const assistant = (calls) => ({ role: 'assistant', content: null, tool_calls: calls });

test('agents without instructions send valid messages in both executor modes', async () => {
  const messages = [{ role: 'user', content: 'hello' }];
  const client = { chat: { completions: { async create(request) {
    assert.deepEqual(request.messages, messages);
    return request.stream ? [] : { choices: [{ message: { role: 'assistant', content: 'ok' } }] };
  } } } };
  const agent = createAgent({ name: 'desk' });
  await createOpenAIExecutor(client)(agent, messages);
  for await (const event of createStreamingExecutor(client)(agent, messages)) assert.equal(event.type, 'done');
});

test('parsed tool arguments are validated before ordinary or streamed execution', async () => {
  let executions = 0;
  const tools = [
    fromOpenAISchema({ name: 'required', parameters: { properties: { x: { type: 'number' } }, required: ['x'] } })
      .withExecutor(() => executions++),
    createTool({ name: 'custom', validate: () => ({ isValid: false, errors: ['denied'] }), execute: () => executions++ }),
  ];
  const calls = [toolCall('a', 'required', {}), toolCall('b', 'custom', {}), toolCall('c', 'custom', null)];
  const client = { chat: { completions: { async create(request) {
    return request.stream ? [{ choices: [{ delta: { tool_calls: calls.map((call, index) => ({ ...call, index })) } }] }]
      : { choices: [{ message: assistant(calls) }] };
  } } } };
  const agent = createAgent({ name: 'desk', tools });
  const normal = await createOpenAIExecutor(client)(agent, []);
  const events = [];
  for await (const event of createStreamingExecutor(client)(agent, [])) events.push(event);
  assert.deepEqual(events.find((e) => e.type === 'tool_results').toolResults, normal.toolResults);
  assert.match(normal.toolResults[0].error, /missing x/);
  assert.match(normal.toolResults[1].error, /denied/);
  assert.match(normal.toolResults[2].error, /expected an object/);
  assert.equal(executions, 0);
});

test('follow-up rounds pair every call with a string result and accumulate usage', async () => {
  const requests = [];
  const answers = [
    assistant([toolCall('a', 'write', {}), toolCall('b', 'write', {})]),
    assistant([toolCall('c', 'read', {})]),
    { role: 'assistant', content: 'finished' },
  ];
  const client = { chat: { completions: { async create(request) {
    const message = answers[requests.length];
    requests.push(request);
    return { choices: [{ message }], usage: {
      prompt_tokens: 2, completion_tokens: 1, total_tokens: 3, prompt_tokens_details: { cached_tokens: 1 },
    } };
  } } } };
  let writes = 0;
  const tools = [createTool({ name: 'write', execute: () => { writes++; } }),
    createTool({ name: 'read', execute: () => writes })];
  const agent = withOpenAI(createAgent({ name: 'desk', tools }), client, { maxToolRounds: 2 });
  const result = await agent.process([{ role: 'user', content: 'start' }]);
  assert.equal(writes, 2);
  assert.deepEqual(result.toolResults.map((r) => r.toolCallId), ['a', 'b', 'c']);
  assert.deepEqual(requests[2].messages, result.messages.slice(0, -1));
  assert.deepEqual(requests[2].messages.filter((m) => m.role === 'tool').map((m) => m.content), ['null', 'null', '2']);
  assert.equal(result.messages.at(-1).content, 'finished');
  assert.deepEqual(result.usage, {
    prompt_tokens: 6, completion_tokens: 3, total_tokens: 9, prompt_tokens_details: { cached_tokens: 3 },
  });
});

test('an over-limit tool request never executes its side effect', async () => {
  let calls = 0;
  let writes = 0;
  const client = { chat: { completions: { async create(request) {
    calls++;
    if (calls === 2) assert.equal(request.tool_choice, 'none');
    return { choices: [{ message: assistant([toolCall(String(calls), 'write', {})]) }] };
  } } } };
  const agent = createAgent({ name: 'desk', tools: [createTool({ name: 'write', execute: () => writes++ })] });
  await assert.rejects(withOpenAI(agent, client, { maxToolRounds: 1 }).process([]), /Tool round limit/);
  assert.equal(calls, 2);
  assert.equal(writes, 1);
});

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
