import assert from 'node:assert/strict';
import test from 'node:test';
import {
  combineAgents, createAgent, createGuardrail, createTracer, validators,
  completeHandoff, withAgentMiddleware, withGuardrails, withHandoffCapability, withOpenAI, withTracing,
} from '../index.js';

test('immutable setters keep stacked wrappers and pass the updated settings to the executor', async () => {
  const requests = [];
  const client = { chat: { completions: { create: async (request) => {
    requests.push(request);
    return { choices: [{ message: { role: 'assistant', content: 'reply' } }] };
  } } } };
  const original = createAgent({ name: 'desk', model: 'original', instructions: 'initial' });
  const tracer = createTracer({ logger: () => {} });
  const guard = createGuardrail({ inputValidator: validators.safeContent });
  const wrapped = withGuardrails(withTracing(withOpenAI(original, client), tracer), guard);
  const configured = wrapped.withTools([{ name: 'lookup', parameters: {} }])
    .withInstructions((value) => value + ' updated').withModel('updated').withTemperature(0);

  await assert.rejects(configured.process([{ role: 'user', content: 'please hack' }]), /Input validation/);
  const messages = [{ role: 'user', content: 'hello' }];
  assert.equal((await configured.process(messages)).messages.at(-1).content, 'reply');
  await wrapped.process(messages);
  assert.deepEqual(requests.map((request) => request.model), ['updated', 'original']);
  assert.deepEqual(requests.map((request) => request.temperature), [0, original.temperature]);
  assert.equal(requests[0].messages[0].content, 'initial updated');
  assert.equal(requests[0].tools[0].function.name, 'lookup');
  assert.equal(requests[1].tools, undefined);
  assert.deepEqual(tracer.getTraces().map((event) => event.name),
    ['agent_desk_start', 'agent_desk_end', 'agent_desk_start', 'agent_desk_end']);
});

test('parallel results freeze copies of the supplied messages and context', async () => {
  const messages = [{ role: 'user', content: 'hello' }];
  const context = { turn: 1 };
  const result = await combineAgents(createAgent({ name: 'desk' })).processParallel(messages, context);
  messages.push({ role: 'user', content: 'again' });
  context.turn++;
  assert.equal(result.messages.length, 1);
  assert.equal(result.context.turn, 1);
  assert.ok(Object.isFrozen(result.messages));
  assert.ok(Object.isFrozen(result.context));
});

test('a custom process and detached setters work on immutable agent copies', async () => {
  const agent = { ...createAgent({ name: 'desk' }), process: async () => 'custom' };
  const configured = agent.withModel('new').withTools([]);
  const { withInstructions } = configured;
  assert.equal(await withInstructions('help').process([]), 'custom');
  assert.equal(configured.model, 'new');
});

test('custom middleware and handoff logic use the newly configured agent', async () => {
  const base = createAgent({ name: 'desk', instructions: 'initial' });
  const wrapped = withAgentMiddleware(base, (agent) => ({
    process: async () => ({ reply: agent.instructions }),
  }));
  const router = withHandoffCapability(wrapped, (_, { agentResult }) => completeHandoff(agentResult.reply));
  const result = await router.withInstructions('updated').process([]);
  assert.equal(result.handoff.message, 'updated');
  assert.equal((await router.process([])).handoff.message, 'initial');
});
