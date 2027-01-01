import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createUploadBudget } from '../src/http.js';
import { readStream, createSmtpServer } from '../src/mail/smtp.js';

const turn = () => new Promise(resolve => setImmediate(resolve));

test('upload budgets reserve room for another account and release each slot once', () => {
  const budget = createUploadBudget(4);
  const acquire = principal => {
    const response = new EventEmitter();
    budget.acquire({ complete: true }, response, principal);
    return response;
  };
  const a = acquire('owner');
  const b = acquire('owner');
  assert.throws(() => acquire('owner'), { code: 'upload_busy' });
  const c = acquire('other');
  const d = acquire('third');
  assert.throws(() => acquire('fourth'), { status: 429 });
  a.emit('finish');
  a.emit('close');
  assert.equal(budget.count(), 3);
  const e = acquire('owner');
  for (const response of [b, c, d, e]) response.emit('close');
  assert.equal(budget.count(), 0);
  assert.throws(() => budget.acquire({}, { destroyed: true }, 'other'), { code: 'request_aborted' });
  assert.equal(budget.count(), 0);
});

test('SMTP DATA enforces first-byte, idle and minimum progress deadlines and clears listeners', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  for (const mode of ['first', 'idle', 'progress']) {
    const stream = new PassThrough();
    const done = assert.rejects(readStream(stream), { responseCode: 421 });
    if (mode === 'first') t.mock.timers.tick(30000);
    if (mode === 'idle') {
      stream.write('part');
      t.mock.timers.tick(15000);
    }
    if (mode === 'progress') {
      for (let i = 0; i < 3; i++) {
        stream.write('part');
        t.mock.timers.tick(10000);
      }
    }
    assert.equal(stream.destroyed, true, mode);
    await done;
    for (const event of ['data', 'end', 'error', 'close']) assert.equal(stream.listenerCount(event), 0);
  }
  const stream = new PassThrough();
  const done = readStream(stream);
  for (let i = 0; i < 6; i++) {
    stream.write(Buffer.alloc(8192));
    t.mock.timers.tick(10000);
  }
  stream.end();
  assert.equal((await done).length, 6 * 8192);
  t.mock.timers.tick(120000);
});

test('SMTP reserves the final DATA slot for a new source and recycles slots on errors', async t => {
  t.mock.method(console, 'error', () => {});
  const holds = [];
  const smtp = createSmtpServer({ access: () => {
    const hold = Promise.withResolvers();
    holds.push(hold);
    return hold.promise;
  } });
  const submit = remoteAddress => new Promise(resolve => smtp.onData(new PassThrough(), { remoteAddress }, resolve));
  const pending = [submit('192.0.2.1'), submit('::ffff:192.0.2.1'), submit('192.0.2.2')];
  assert.equal((await submit('192.0.2.2')).responseCode, 451);
  pending.push(submit('192.0.2.3'));
  assert.equal(holds.length, 4);
  assert.equal((await submit('192.0.2.4')).responseCode, 451);
  for (const hold of holds) hold.reject(new Error('fixture'));
  for (const result of await Promise.all(pending)) assert.equal(result.responseCode, 451);
  await turn();
  const next = submit('192.0.2.1');
  assert.equal(holds.length, 5);
  holds[4].resolve({ missing: [] });
  assert.equal(await next, undefined);
});
