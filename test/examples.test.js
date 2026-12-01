import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createGuardrail, validators } from '../index.js';
import { enhancedAgent } from '../examples/basic-usage.js';
import { createWorkflowBuilder, runCompleteWorkflow, toolRegistry, workflowChain } from '../examples/advanced-workflows.js';

test('the README composition example runs with the package exports', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const section = readme.replaceAll('\r\n', '\n').split('### 1. Functional Composition')[1];
  const code = section.split('```javascript\n')[1].split('```')[0]
    .replace('functional-agent-sdk/index.js', new URL('../index.js', import.meta.url).href);
  const check = 'export default [enhancedAgent.temperature, guardedAgent.tools[0].name];';
  const example = await import('data:text/javascript,' + encodeURIComponent(code + check));
  assert.deepEqual(example.default, [0.5, 'echo']);
});

test('triage dispatches requests for both specialists and completes unmatched requests', async () => {
  for (const [message, names] of [
    ['help with code', ['Triage', 'Technical']], ['write a poem', ['Triage', 'Creative']], ['hello', ['Triage']],
  ]) {
    const result = await workflowChain.process(message);
    assert.equal(result.success, true);
    assert.deepEqual(result.history.map((entry) => entry.agent), names);
  }
});

test('the example guardrail rejects input before recovery and validates recovered output', async () => {
  let calls = 0;
  const client = { chat: { completions: { async create() { calls++; throw new Error('provider offline'); } } } };
  await assert.rejects(runCompleteWorkflow([{ role: 'user', content: 'please hack' }], client), /Input validation/);
  assert.equal(calls, 0);
  assert.equal((await runCompleteWorkflow([{ role: 'user', content: 'hello' }], client)).agent, 'Creative');
  await assert.rejects(runCompleteWorkflow([{ role: 'user', content: 'hello' }], {
    chat: { completions: { create: async () => { throw new Error('Contact person@example.com'); } } },
  }), /Output validation/);
});

test('workflow steps receive the transcript, merged context and per-message validation', async () => {
  let calls = 0;
  const input = [{ role: 'user', content: 'hello' }];
  const workflow = createWorkflowBuilder()
    .addGuardrail(createGuardrail({ inputValidator: validators.safeContent }))
    .addAgent({ process(messages) {
      calls++;
      return { messages: [...messages, { role: 'assistant', content: 'first' }], context: { next: true } };
    } })
    .addTransform((result) => ({ ...result, context: { transformed: true } }))
    .addAgent({ process(messages, context) {
      assert.deepEqual(context, { request: 1, next: true, transformed: true });
      assert.equal(messages.at(-1).content, 'first');
      return { messages, context: { done: true } };
    } }, (result, ctx) => result.context.next && ctx.transformed)
    .build();
  const result = await workflow(input, { request: 1 });
  assert.deepEqual(result.context, { request: 1, next: true, transformed: true, done: true });
  const blocked = { role: 'user', content: [{ type: 'text', text: 'ha' }, { type: 'text', text: 'ck' }] };
  await assert.rejects(workflow([blocked, ...input]), /Input validation/);
  assert.equal(calls, 1);
});

test('both example calculators accept arithmetic and reject non-arithmetic input', async () => {
  const basic = enhancedAgent.tools.find((tool) => tool.name === 'calculate');
  const advanced = toolRegistry.get('calculate');
  for (const tool of [basic, advanced]) {
    assert.equal(await tool.execute({ expression: '-(2 + 3) * 4 / 2 + .5' }), -9.5);
  }
  assert.match(await basic.execute({ expression: 'unknown' }), /^Error/);
  await assert.rejects(advanced.execute({ expression: '1 + two' }));
  await assert.rejects(advanced.execute({ expression: '2 3' }));
});
