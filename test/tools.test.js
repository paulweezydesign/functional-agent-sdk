import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  combineTool, conditionalTool, createTool, fromOpenAISchema, middleware, parallelTool, toOpenAIFormat,
} from '../src/core/tools.js';

test('combinators describe both native and imported arguments and honor the chosen branch', async () => {
  const calls = [];
  const native = createTool({ name: 'native', parameters: { x: { type: 'string', required: true } },
    execute: () => { calls.push('native'); return 'native'; } });
  const imported = fromOpenAISchema({ name: 'imported', parameters: {
    type: 'object', properties: { y: { type: 'integer' } }, required: ['y'], additionalProperties: false,
  } }).withExecutor(() => { calls.push('imported'); return 'imported'; });
  for (const compose of [combineTool, parallelTool]) {
    const combined = compose(native, imported);
    const schema = toOpenAIFormat(combined).function.parameters;
    assert.deepEqual(Object.keys(schema.properties), ['x', 'y']);
    assert.deepEqual(schema.required, ['x', 'y']);
    await assert.rejects(combined.execute({ x: 'ok' }), /missing y/);
    assert.deepEqual(calls, []);
  }
  const choose = conditionalTool((params) => params.branch === 'first', native, imported);
  const schema = toOpenAIFormat(choose).function.parameters;
  assert.deepEqual(schema.required, []);
  assert.deepEqual(schema.anyOf.map((choice) => choice.required), [['x'], ['y']]);
  assert.equal(await choose.execute({ branch: 'first', x: 'ok' }), 'native');
  assert.equal(await choose.execute({ y: 2 }), 'imported');
  await assert.rejects(choose.execute({ branch: 'first', y: 1 }), /missing x/);
  assert.deepEqual(calls, ['native', 'imported']);
  assert.deepEqual(toOpenAIFormat(conditionalTool(false, native, imported)).function.parameters.required, ['y']);
  assert.equal(await conditionalTool(() => false, native).execute({}), null);
});

test('cache ownership is per executor and inserting a new key removes expired entries', async () => {
  let now = 100;
  const clock = Date.now;
  Date.now = () => now;
  try {
    const cache = middleware.withCache(10);
    let executions = 0;
    const first = cache(() => ++executions);
    const second = cache(() => 'second');
    assert.equal(await first('old'), 1);
    assert.equal(await first('old'), 1);
    assert.equal(await second('old'), 'second');
    now = 111;
    assert.equal(await first('new'), 2);
    // If the old entry was evicted, moving the clock back cannot resurrect it.
    now = 101;
    assert.equal(await first('old'), 3);
  } finally {
    Date.now = clock;
  }
});

test('strict schemas close nested objects and encode optional fields as nullable', () => {
  const fields = {
    items: { type: 'array', required: true, items: {
      type: 'object', properties: { count: { type: 'integer' }, label: { type: 'string', required: false } }, required: ['count'],
    } },
    mode: { type: 'string', enum: ['short'], required: false },
  };
  const schema = toOpenAIFormat(createTool({ name: 'strict', parameters: fields, strict: true })).function.parameters;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['items', 'mode']);
  assert.deepEqual(schema.properties.mode.anyOf, [{ type: 'string', enum: ['short'] }, { type: 'null' }]);
  const child = schema.properties.items.items;
  assert.equal(child.additionalProperties, false);
  assert.deepEqual(child.required, ['count', 'label']);
  assert.deepEqual(child.properties.label.anyOf, [{ type: 'string' }, { type: 'null' }]);
  assert.deepEqual(fields.items.items.required, ['count']);
  assert.throws(() => toOpenAIFormat(createTool({ strict: true, parameters: { x: {} } })), /Strict/);
  assert.throws(() => toOpenAIFormat(createTool({ strict: true, parameters: {
    type: 'object', anyOf: [{ type: 'string' }],
  } })), /root object/);
});

test('settled tool calls release their timeout so a Node process can exit', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { middleware } from './src/core/tools.js';
    const wrap = middleware.withTimeout(60000);
    assert.equal(await wrap(() => 1)(), 1);
    await assert.rejects(wrap(() => { throw new Error('sync'); })(), /sync/);
    await assert.rejects(wrap(async () => { throw new Error('async'); })(), /async/);
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('..', import.meta.url), timeout: 5000, encoding: 'utf8',
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

test('an unsettled tool still times out', async () => {
  const execute = middleware.withTimeout(5)(() => new Promise(() => {}));
  await assert.rejects(execute(), /Timeout/);
});
