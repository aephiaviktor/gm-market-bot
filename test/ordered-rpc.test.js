'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('real proxy sends identical signed bytes through both fallbacks and stops on quota errors', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-offline-'));
  const previous = process.env.RPC_LIMITER_HOME;
  process.env.RPC_LIMITER_HOME = home;
  const original = global.fetch;
  let connection;
  t.after(async () => {
    global.fetch = original;
    if (previous === undefined) delete process.env.RPC_LIMITER_HOME;
    else process.env.RPC_LIMITER_HOME = previous;
    if (connection) await connection[CLOSE_SHARED_LIMITER_METRICS](Date.now() + 3000);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const { createFailoverConnection, CLOSE_SHARED_LIMITER_METRICS } = require('../dist/bot');
  const { readState, writeStateSync } = require('rpc_limiter/dist/state');
  const file = path.join(home, 'state.json');
  const state = readState(file);
  for (const role of ['main', 'fallback', 'fallback2']) {
    state.providers[role] = { rpcBaseUrl: 'https://' + role + '.invalid' };
  }
  state.buckets['tx:shared'] = { intervalMs: 1, nextSlotMs: 0 };
  writeStateSync(file, state);
  const calls = [];
  let quota = false;
  let incomplete = false;
  global.fetch = async (input, init) => {
    const { id, params } = JSON.parse(init.body);
    const host = new URL(input).hostname;
    calls.push([host, params[0]]);
    if (quota) return new Response('Too many requests', { status: 429 });
    if (incomplete && host === 'main.invalid') return Response.json({ jsonrpc: '2.0', id });
    if (incomplete && host === 'fallback.invalid') throw new Error('Unrecognized transport disruption');
    if (host !== 'fallback2.invalid') return new Response('Service unavailable', { status: 503 });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: 'signature' }));
  };
  connection = createFailoverConnection('https://main.invalid', undefined,
    { info() {}, warn() {}, error() {} }, () => 1000, () => true);
  const bytes = Buffer.from([8, 2, 1, 7]);
  assert.equal(await connection.sendRawTransaction(bytes), 'signature');
  assert.deepEqual(calls, ['main', 'fallback', 'fallback2'].map(role => [role + '.invalid', bytes.toString('base64')]));
  assert.equal(readState(file).orderedRouting.active, 'fallback2');
  incomplete = true;
  writeStateSync(file, state);
  assert.equal(await connection.sendRawTransaction(bytes), 'signature');
  assert.equal(readState(file).orderedRouting.active, 'fallback2');
  assert.deepEqual(calls.splice(3), calls.slice(0, 3));
  quota = true;
  writeStateSync(file, state);
  await assert.rejects(connection.sendRawTransaction(bytes), /429|too many requests/i);
  assert.equal(readState(file).orderedRouting?.active, undefined);
  assert.equal(calls.length, 4);
  assert.equal(calls[3][0], 'main.invalid');
});
