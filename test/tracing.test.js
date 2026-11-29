import assert from 'node:assert/strict';
import test from 'node:test';
import { createLogger, createTracer, withToolTracing, withTracing } from '../src/core/tracing.js';

test('debug logging respects both explicit debug and default info thresholds', () => {
  const records = [];
  const output = (entry) => records.push(JSON.parse(entry).message);
  createLogger({ level: 'debug', output }).debug('visible');
  createLogger({ output }).debug('hidden');
  assert.deepEqual(records, ['visible']);
});

async function callAgentAndTool(tracer) {
  const agent = withTracing({ name: 'echo', process: (value) => value }, tracer);
  assert.equal(await agent.process('hello'), 'hello');

  const error = new Error('tool failed');
  const tool = withToolTracing({
    name: 'fail',
    execute() {
      throw error;
    },
  }, tracer);
  await assert.rejects(tool.execute(), (reason) => reason === error);
}

test('disabled tracing passes through results and errors without recording or logging', async () => {
  const unexpected = () => assert.fail('disabled tracing invoked a tracing callback');
  const tracer = createTracer({
    enabled: false,
    filter: unexpected,
    formatter: unexpected,
    logger: unexpected,
  });

  await callAgentAndTool(tracer);
  assert.deepEqual(tracer.getTraces(), []);
});

for (const [phase, expected] of [
  ['start', ['agent_echo_start', 'tool_fail_start']],
  ['end', ['agent_echo_end']],
  ['error', ['tool_fail_error']],
]) {
  test(`wrapped calls store and log only ${phase} events when selected`, async () => {
    const logged = [];
    const tracer = createTracer({
      filter: (event) => event.name.endsWith(`_${phase}`),
      formatter: (event) => event.name,
      logger: (name) => logged.push(name),
    });

    await callAgentAndTool(tracer);
    assert.deepEqual(tracer.getTraces().map((event) => event.name), expected);
    assert.deepEqual(logged, expected);
  });
}
