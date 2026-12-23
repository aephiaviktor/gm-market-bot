const test = require('node:test');
const assert = require('node:assert/strict');
const { PublicKey } = require('@solana/web3.js');
const { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } = require('@solana/spl-token');
const { statusBalanceReader } = require('../dist/status-balances');

const wallet = PublicKey.unique();
const mint = PublicKey.unique();
function pair(owner, amount, decimals) {
  const account = Buffer.alloc(165);
  mint.toBuffer().copy(account);
  wallet.toBuffer().copy(account, 32);
  account.writeBigUInt64LE(amount, 64);
  account[108] = 1;
  const metadata = Buffer.alloc(82);
  metadata[44] = decimals;
  metadata[45] = 1;
  return [account, metadata].map(data => ({ owner, data }));
}

test('reads SPL and Token-2022 with mint decimals, missing ATA is zero', async () => {
  const keys = [PublicKey.unique(), PublicKey.unique(), PublicKey.unique()];
  let calls = 0;
  const read = statusBalanceReader({
    async getMultipleAccountsInfo(addresses) {
      calls++;
      assert.deepEqual(addresses, keys.flatMap(k => [k, mint]));
      return [...pair(TOKEN_PROGRAM_ID, 12345678901234567n, 9),
        ...pair(TOKEN_2022_PROGRAM_ID, 42n, 0), null, null];
    }
  }, wallet);
  const values = await Promise.all(keys.map((k, i) => read(k, mint, i === 1 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID)));
  assert.equal(calls, 1);
  assert.deepEqual(values.map(r => r.value), [
    { amount: '12345678901234567', decimals: 9 }, { amount: '42', decimals: 0 }, { amount: '0', decimals: 0 }
  ]);
});

test('chunks at 100 keys and retries only invalid accounts or failed chunks', async () => {
  const sizes = [];
  const singles = [];
  const keys = Array.from({length: 52}, () => PublicKey.unique());
  const read = statusBalanceReader({
    async getMultipleAccountsInfo(addresses) {
      sizes.push(addresses.length);
      if (sizes.length === 2) throw new Error('RPC failed');
      return [...pair(TOKEN_2022_PROGRAM_ID, 0n, 0), ...Array(98).fill(null)];
    },
    async getTokenAccountBalance(key) {
      singles.push(key);
      return { value: { amount: '99', decimals: 2 } };
    }
  }, wallet);
  const values = await Promise.all(keys.map(k => read(k, mint, TOKEN_PROGRAM_ID)));
  assert.deepEqual(sizes, [100, 4]);
  assert.deepEqual(singles, [keys[0], keys[50], keys[51]]);
  assert.equal(values[51].value.amount, '99');
});

test('isolated readers keep singleton reads and propagate individual errors', async () => {
  const rpc = { async getTokenAccountBalance() { throw new Error('offline'); } };
  await Promise.all([1, 2].map(() => assert.rejects(
    statusBalanceReader(rpc, wallet)(PublicKey.unique(), mint, TOKEN_PROGRAM_ID), /offline/
  )));
});
