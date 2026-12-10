import assert from 'node:assert/strict';
import test from 'node:test';
import { createLogger, createSpan, createTraceEvent, createTraceExporter, createTracer, withToolTracing, withTracing } from '../src/core/tracing.js';
import { createTool } from '../src/core/tools.js';

test('a bounded tracer retains the latest events and a logging-only tracer retains none', () => {
  for (const limit of [0, 2]) {
    const logged = [];
    const tracer = createTracer({ maxTraces: limit, formatter: (event) => event.name, logger: (name) => logged.push(name) });
    for (const name of ['one', 'two', 'three']) tracer.trace({ name });
    assert.deepEqual(logged, ['one', 'two', 'three']);
    assert.deepEqual(tracer.getTraces().map((event) => event.name), limit ? ['two', 'three'] : []);
    tracer.clear();
    assert.deepEqual(tracer.getTraces(), []);
  }
  assert.throws(() => createTracer({ maxTraces: -1 }), RangeError);
});

test('circular data and failing tracing callbacks preserve success and the original error', async () => {
  const cyclic = {};
  cyclic.self = cyclic;
  const cause = new Error('execution failed');
  const fail = () => { throw new Error('tracing failed'); };
  const reject = async () => { throw new Error('tracing failed asynchronously'); };
  for (const callbacks of [{}, { filter: fail }, { formatter: fail }, { logger: fail },
    { filter: reject }, { formatter: reject }, { logger: reject }]) {
    const tracer = createTracer({ logger: () => {}, ...callbacks });
    const identity = tracer.traced('echo', (value) => value);
    assert.equal(await identity(cyclic), cyclic);
    assert.equal(tracer.getTraces().some((event) => event.type === 'error'), false);
    await assert.rejects(tracer.traced('failed', () => { throw cause; })(), (error) => error === cause);
  }
  await new Promise((resolve) => setImmediate(resolve));
});

test('tracing preserves the tool receiver and stays active through every tool setter', async () => {
  const tracer = createTracer({ logger: () => {} });
  const source = createTool({ name: 'first', execute() { return this.name; } });
  const traced = withToolTracing(source, tracer);
  assert.equal(await traced.execute({}), 'first');
  const renamed = traced.withName('second');
  assert.equal(await renamed.execute({}), 'second');
  const checked = renamed.withValidator(() => ({ isValid: true }));
  assert.equal(await checked.execute({}), 'second');
  const revised = checked.withExecutor(function () { return this.name.toUpperCase(); });
  assert.equal(await revised.execute({}), 'SECOND');
  const events = tracer.getTraces();
  assert.deepEqual(events.map((event) => event.name), ['tool_first_start', 'tool_first_end',
    'tool_second_start', 'tool_second_end', 'tool_second_start', 'tool_second_end',
    'tool_second_start', 'tool_second_end']);
  assert.equal(events[1].parentId, events[0].id);
});

test('OTLP exports stable trace and parent identifiers and exact decimal timestamps', () => {
  const parent = createSpan('root');
  const childSpan = parent.createChild('child');
  const child = childSpan.end();
  const event = { ...createTraceEvent({ name: 'event', parentId: child.id }), timestamp: 1750000000123,
    metadata: { duration: 0.125 } };
  const inputs = [event, child, parent.end(), createTraceEvent({ name: 'unrelated' })];
  const exporter = createTraceExporter('opentelemetry');
  const spansOf = (inputs) => exporter.export(inputs).resourceSpans[0].scopeSpans[0].spans;
  const [leaf, middle, root, other] = spansOf(inputs);
  for (const span of [leaf, middle, root, other]) {
    assert.match(span.traceId, /^(?!0+$)[0-9a-f]{32}$/);
    assert.match(span.spanId, /^(?!0+$)[0-9a-f]{16}$/);
  }
  assert.equal(root.parentSpanId, undefined);
  assert.equal(middle.parentSpanId, root.spanId);
  assert.equal(leaf.parentSpanId, middle.spanId);
  assert.equal(leaf.traceId, root.traceId);
  assert.equal(middle.traceId, root.traceId);
  assert.notEqual(other.traceId, root.traceId);
  assert.notEqual(leaf.spanId, middle.spanId);
  assert.equal(leaf.startTimeUnixNano, '1750000000123000000');
  assert.equal(leaf.endTimeUnixNano, '1750000000123125000');
  assert.deepEqual(spansOf([...inputs].reverse()).reverse(), [leaf, middle, root, other]);
  assert.equal(spansOf([child])[0].traceId, root.traceId);
  assert.equal(spansOf([childSpan.createChild('grandchild').end()])[0].traceId, root.traceId);
});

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
