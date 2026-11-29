import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { middleware } from '../src/core/tools.js';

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
