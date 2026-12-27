'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  SENSITIVE_CONFIG_KEYS,
  getSensitiveConfigStatus,
  mergeSensitiveConfig,
  redactConfigForRenderer,
  splitSensitiveConfig,
} = require('../electron/secret-storage-policy');

const REDACTED = '••••••••';

test('sensitive settings are split from renderer-safe settings', () => {
  const source = {
    AEPHIA_API_KEY: 'aephia-secret',
    HOT_WALLET_SECRET: '[1,2,3]',
    RPC_URL: 'https://rpc.example/?api-key=rpc-secret',
    CHECK_INTERVAL_MINUTES: '5',
  };

  const { publicConfig, sensitiveConfig } = splitSensitiveConfig(source);

  assert.deepEqual(sensitiveConfig, {
    AEPHIA_API_KEY: 'aephia-secret',
    HOT_WALLET_SECRET: '[1,2,3]',
    RPC_URL: 'https://rpc.example/?api-key=rpc-secret',
  });
  assert.deepEqual(publicConfig, { CHECK_INTERVAL_MINUTES: '5' });
  assert.deepEqual(SENSITIVE_CONFIG_KEYS, [
    'AEPHIA_API_KEY',
    'RPC_URL',
    'RPC_URL_FALLBACK',
    'HOT_WALLET_SECRET',
  ]);
});

test('renderer receives empty sensitive fields plus configured status, never stored secrets', () => {
  const config = {
    AEPHIA_API_KEY: 'aephia-secret',
    HOT_WALLET_SECRET: '[1,2,3]',
    RPC_URL: '',
    CHECK_INTERVAL_MINUTES: '5',
  };
  const redacted = redactConfigForRenderer(config);

  assert.deepEqual(redacted, {
    AEPHIA_API_KEY: '',
    HOT_WALLET_SECRET: '',
    RPC_URL: '',
    CHECK_INTERVAL_MINUTES: '5',
  });
  assert.deepEqual(getSensitiveConfigStatus(config), {
    AEPHIA_API_KEY: true,
    RPC_URL: false,
    RPC_URL_FALLBACK: false,
    HOT_WALLET_SECRET: true,
  });
  assert.equal(JSON.stringify(redacted).includes('aephia-secret'), false);
  assert.equal(JSON.stringify(redacted).includes('[1,2,3]'), false);
});

test('blank or redacted sensitive submissions preserve stored values', () => {
  const stored = {
    AEPHIA_API_KEY: 'old-aephia',
    HOT_WALLET_SECRET: 'old-wallet',
    RPC_URL: 'old-rpc',
  };

  assert.deepEqual(mergeSensitiveConfig(stored, {
    AEPHIA_API_KEY: REDACTED,
    HOT_WALLET_SECRET: '',
    RPC_URL: 'new-rpc',
  }), {
    AEPHIA_API_KEY: 'old-aephia',
    HOT_WALLET_SECRET: 'old-wallet',
    RPC_URL: 'new-rpc',
    RPC_URL_FALLBACK: '',
  });
});

test('configured secure fields explain how to replace their hidden value', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '../electron/renderer.js'), 'utf8');
  assert.match(renderer, /Stored securely — enter a new value to replace/);
  assert.match(renderer, /Show RPC URL/);
  assert.match(renderer, /if \(nextTab === 'setup'\) \{\s*setSensitiveVisible\(false\);\s*\}/);
});

test('RPC limiter send serializes the role explicitly and does not hydrate its blank URL', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'electron', 'renderer.js'), 'utf8');

  const html = fs.readFileSync(path.join(__dirname, '..', 'electron', 'renderer.html'), 'utf8');
  const select = html.match(/<select name="RPC_LIMITER_PROVIDER_ROLE">([\s\S]*?)<\/select>/);
  assert.ok(select);
  assert.deepEqual([...select[1].matchAll(/<option value="([^"]+)"/g)].map(match => match[1]),
    ['main', 'fallback', 'fallback2']);
  assert.match(renderer, /providerRole\s*=\s*form\.elements\.namedItem\('RPC_LIMITER_PROVIDER_ROLE'\)\.value/);
  assert.match(renderer, /sendSettingsToRpcLimiter\(\{[\s\S]*?rpcUrl:\s*config\.RPC_URL,[\s\S]*?rpcRequestsPerSecond:\s*config\.RPC_REQUESTS_PER_SECOND,[\s\S]*?txRequestsPerSecond:\s*config\.RPC_TX_SEND_RATE_LIMIT_PER_SECOND,[\s\S]*?providerRole,[\s\S]*?\}\)/);
  assert.doesNotMatch(renderer, /sendSettingsToRpcLimiter\(\{ config:/);
  assert.doesNotMatch(main, /sendSettingsToRpcLimiter\(await resolveSubmittedConfig/);
  assert.match(main, /sendSettingsToRpcLimiter\(validated\)/);
});
