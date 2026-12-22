'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { OrderSide } = require('@staratlas/factory');
const {
  GmMarketBot,
  buildBotConfig,
  findImmediateBuyOrder,
  calculateTargetBuyPrice,
  calculateTargetSellPrice,
  parseAssetRules,
} = require('../dist/bot');
const { GM_MARKET_ASSET_REGISTRY, pauseLegacyStructureRules } = require('../dist/asset-registry');

const IRON_ORE = 'Iron Ore:FeorejFjRRAfusN9Fg3WjEZ1dRCf74o6xwT5vDt3R34J';
const CLAIM_STAKE = 'Claim Stake Tier 2:2piSPCxbuibsraBnnK4M5rGeHSraNe2oiD8hDw42bPKq';
const ATLAS = 'ATLASXmbPQxBUYbxPsV97usA3fPQYEqzQBUHgiFCUsXx';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const OPERATOR_CONFIG = {
  AEPHIA_API_KEY: 'test',
  RPC_URL: 'https://rpc.invalid',
  HOT_WALLET_SECRET: '00'.repeat(32),
};
const silentLogger = { info() {}, warn() {}, error() {} };

function order({ owner = 'other-wallet', price, quantity = 100 }) {
  return { owner, uiPrice: price, orderQtyRemaining: quantity };
}

test('strategy rows expand into bounded buy and sell rules', () => {
  const rules = parseAssetRules([{
    asset: IRON_ORE,
    group: 'raw',
    enabled: true,
    minQuantity: '10',
    maxQuantity: '100',
    minBuyPrice: '0.5',
    maxBuyPrice: '0.8',
    minSellPrice: '1.1',
    maxSellPrice: '1.5',
  }]);

  assert.deepEqual(rules.map((rule) => ({
    side: rule.side,
    quantity: rule.quantity,
    limit: rule.limit,
    price: rule.price,
    minPrice: rule.minPrice,
    maxPrice: rule.maxPrice,
  })), [
    { side: 'buy', quantity: 100, limit: 100, price: 0.8, minPrice: 0.5, maxPrice: 0.8 },
    { side: 'sell', quantity: 10, limit: 100, price: 1.1, minPrice: 1.1, maxPrice: 1.5 },
  ]);
});

test('structure rules explicitly opt into the USDC market', async (t) => {
  const config = buildBotConfig({ ...OPERATOR_CONFIG, assetRules: [{
    asset: CLAIM_STAKE,
    group: 'structures',
    minQuantity: '1',
    maxQuantity: '2',
    maxBuyPrice: '1.2',
    minSellPrice: '1.4',
  }] });
  const bot = new GmMarketBot(config, silentLogger);
  t.after(() => bot.stop());
  const captured = [];
  bot.readMarketOrderSnapshot = async () => ({});
  bot.processSellRule = async (resource, _quantity, _price, quoteMint) => {
    captured.push(['sell', resource.mint.toBase58(), quoteMint.toBase58()]);
  };
  bot.processBuyRule = async (_rule, _index, resource, quoteMint) => {
    captured.push(['buy', resource.mint.toBase58(), quoteMint.toBase58()]);
  };

  assert.deepEqual(config.assetRules.map((rule) => rule.group), ['structures', 'structures']);
  await bot.runCycle();
  const [, mint] = CLAIM_STAKE.split(':');
  assert.deepEqual(captured, [['sell', mint, USDC], ['buy', mint, USDC]]);

  const legacyBot = new GmMarketBot(buildBotConfig(OPERATOR_CONFIG), silentLogger);
  t.after(() => legacyBot.stop());
  const legacyMints = [];
  legacyBot.processLegacyResource = async (resource) => {
    legacyMints.push(resource.mint.toBase58());
  };
  await legacyBot.runCycle();
  assert.deepEqual(legacyMints, GM_MARKET_ASSET_REGISTRY.filter((entry) => entry.group !== 'structures').map((entry) => entry.mint));
});

test('structure-rule cancellation skips ATLAS orders on the same mint', async (t) => {
  const bot = new GmMarketBot(buildBotConfig(OPERATOR_CONFIG), silentLogger);
  t.after(() => bot.stop());
  const atlasOrder = { id: 'atlas-order', orderType: OrderSide.Sell, currencyMint: ATLAS, uiPrice: 1400 };
  const usdcOrder = { id: 'usdc-order', orderType: OrderSide.Sell, currencyMint: USDC, uiPrice: 1 };
  const cancelled = [];
  bot.gm.getOpenOrdersForPlayerAndAsset = async () => cancelled.length ? [atlasOrder] : [usdcOrder, atlasOrder];
  bot.cancelOrder = async (order) => {
    cancelled.push(order.id);
    return 'test-signature';
  };
  bot.detectFills = async (_resource, _side, refreshedOrders) => assert.deepEqual(refreshedOrders, []);
  bot.appendLog = async () => {};

  const result = await bot.cancelActiveOrderForRule(CLAIM_STAKE, 'sell');
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(cancelled, ['usdc-order']);
});

test('saved ATLAS structure limits stay paused until reviewed in USDC', () => {
  const oldRules = [
    { asset: CLAIM_STAKE, group: 'structures', minQuantity: '1', maxQuantity: '2', maxBuyPrice: '1200' },
    { asset: CLAIM_STAKE, side: 'sell', quantity: '1', price: '1400', refill: true },
    { asset: IRON_ORE, group: 'raw', minQuantity: '10', minSellPrice: '0.1', enabled: true },
  ];
  const saved = { ASSET_RULE_ROWS: oldRules };

  const paused = pauseLegacyStructureRules(saved);
  assert.deepEqual(paused.ASSET_RULE_ROWS, [
    { ...oldRules[0], enabled: false },
    { ...oldRules[1], enabled: false },
    oldRules[2],
  ]);
  const config = buildBotConfig({ ...OPERATOR_CONFIG, assetRules: paused.ASSET_RULE_ROWS });
  assert.deepEqual(config.assetRules.map((rule) => rule.enabled), [false, false, true]);
  assert.equal(saved.ASSET_RULE_ROWS[0].enabled, undefined);

  const reviewed = {
    STRUCTURE_PRICE_CURRENCY: 'USDC',
    ASSET_RULE_ROWS: [{ ...oldRules[0], maxBuyPrice: '1.20', enabled: true }],
  };
  assert.equal(pauseLegacyStructureRules(reviewed), reviewed);
  const reviewedConfig = buildBotConfig({ ...OPERATOR_CONFIG, assetRules: reviewed.ASSET_RULE_ROWS });
  assert.equal(reviewedConfig.assetRules[0].enabled, true);
  assert.equal(reviewedConfig.assetRules[0].price, 1.2);
});

test('invalid strategy boundaries fail closed', () => {
  assert.throws(() => parseAssetRules([{
    asset: IRON_ORE,
    minQuantity: '20',
    maxQuantity: '10',
    minSellPrice: '1',
  }]), /maxQuantity must be greater than or equal to minQuantity/);

  assert.throws(() => parseAssetRules([{
    asset: IRON_ORE,
    minQuantity: '1',
    maxQuantity: '10',
    minBuyPrice: '2',
    maxBuyPrice: '1',
  }]), /minBuyPrice must be less than or equal to maxBuyPrice/);
});

test('bot config refuses to start without a signing secret', () => {
  assert.throws(() => buildBotConfig({
    AEPHIA_API_KEY: 'test',
    RPC_URL: 'https://rpc.invalid',
    HOT_WALLET_SECRET: '',
    assetRules: [],
  }), /HOT_WALLET_SECRET env variable missing/);
});

test('sell pricing ignores own and undersized orders and respects configured bounds', () => {
  const ownWallet = 'own-wallet';
  const target = calculateTargetSellPrice([
    order({ owner: ownWallet, price: 1.01, quantity: 1000 }),
    order({ price: 1.02, quantity: 2 }),
    order({ price: 1.3, quantity: 100 }),
  ], ownWallet, 1.1, 10, { maxPrice: 1.5 });

  assert.equal(target, 1.29999999);
  assert.equal(calculateTargetSellPrice([], ownWallet, 1.1, 10, { maxPrice: 1.5 }), 1.5);
});

test('immediate buy selection returns the cheapest executable external sell order', () => {
  const ownWallet = 'own-wallet';
  const ownSell = order({ owner: ownWallet, price: 0.65, quantity: 100 });
  const emptySell = order({ price: 0.72, quantity: 0 });
  const cheapestExecutableSell = { ...order({ price: 0.74, quantity: 25 }), id: 'sell-order-1' };
  const expensiveSell = order({ price: 0.76, quantity: 100 });
  const sellOrders = [ownSell, emptySell, cheapestExecutableSell, expensiveSell];

  assert.equal(findImmediateBuyOrder(sellOrders, ownWallet, 0.75, 0.8), cheapestExecutableSell);
  assert.equal(findImmediateBuyOrder(sellOrders, ownWallet, 0.73, 0.8), null);
  assert.equal(findImmediateBuyOrder(sellOrders, ownWallet, 0.75, 0.73), null);
});

test('buy pricing ignores own and undersized orders and never exceeds the configured maximum', () => {
  const ownWallet = 'own-wallet';
  const target = calculateTargetBuyPrice([
    order({ owner: ownWallet, price: 0.79, quantity: 1000 }),
    order({ price: 0.78, quantity: 2 }),
    order({ price: 0.7, quantity: 100 }),
  ], ownWallet, 0.8, 10, { minPrice: 0.5 });

  assert.equal(target, 0.70000001);
  assert.equal(calculateTargetBuyPrice([order({ price: 2, quantity: 100 })], ownWallet, 0.8, 10, { minPrice: 0.5 }), 0.5);
});

test('Iron Ore reprices by ATLAS ticks and ignores floating-point noise', async (t) => {
  const bot = new GmMarketBot(buildBotConfig(OPERATOR_CONFIG), silentLogger);
  t.after(() => bot.stop());
  const resource = bot.trackedResources.find((item) => item.name === 'Iron Ore');
  const sell = (id, price, quantity) => ({
    ...order({ price, quantity }), id, orderType: OrderSide.Sell, currencyMint: ATLAS,
  });
  const mine = sell('mine', 0.00145499, 39648846);
  mine.owner = bot.wallet.publicKey.toBase58();
  const book = {
    allOrdersRaw: [
      sell('small', 0.0014, 8560), sell('small-2', 0.00145, 149684),
      sell('competitor', 0.00145498, 341084331), mine,
    ],
    myOrdersRaw: [mine],
  };
  const actions = [];
  bot.detectFills = async () => {};
  bot.getWalletBalanceForMint = async () => 0;
  bot.cancelOrder = async (active) => actions.push(active.id);
  bot.placeOrder = async (_asset, side, price) => actions.push([side, price]);
  bot.syncPostPlacementWalletBalance = async () => 0;
  const check = () => bot.processSellRule(resource, 1000000, 0.0011, undefined, book);
  await check();
  assert.deepEqual(actions, ['mine', ['sell', 0.00145497]]);
  mine.uiPrice = 0.00145497 + 1e-18;
  await check();
  assert.equal(actions.length, 2);
});

test('one-tick bids, asks and immediate fills respect the quote precision', () => {
  for (const [currency, tick] of [['ATLAS', 0.00000001], ['USDC', 0.000001]]) {
    const book = [order({ price: 1 })];
    assert.equal(calculateTargetBuyPrice(book, 'me', 1 + tick, 1, { currency, minPrice: 0.5 }), 1 + tick);
    assert.equal(calculateTargetSellPrice(book, 'me', 0.5, 1, { currency }), 1 - tick);
    assert.equal(findImmediateBuyOrder(book, 'me', 1 - tick, 1, currency), null);
    assert.equal(findImmediateBuyOrder(book, 'me', 1, 1 - tick, currency), null);
    assert.equal(findImmediateBuyOrder(book, 'me', 1, 1, currency), book[0]);
  }
});

test('Stopped BB and BA refresh on expiry and distinguish a single tick on either market', async (t) => {
  const bot = new GmMarketBot(buildBotConfig(OPERATOR_CONFIG), silentLogger);
  t.after(() => bot.stop());
  const mint = IRON_ORE.split(':')[1];
  const book = [];
  const rows = [];
  for (const [currency, currencyMint, tick] of [['ATLAS', ATLAS, 1e-8], ['USDC', USDC, 1e-6]]) {
    for (const [side, orderType, direction] of [['buy', OrderSide.Buy, -1], ['sell', OrderSide.Sell, 1]]) {
      book.push({ ...order({ price: 1, quantity: 10000000 }), currencyMint, orderType });
      rows.push({ mint, side, currency, price: 1 + Number.EPSILON });
      rows.push({ mint, side, currency, price: 1 + direction * tick });
    }
  }
  bot.gm.getOpenOrdersForAsset = async () => book;
  await bot.annotateMarketLeaders(rows);
  assert.deepEqual(rows.map((row) => row.marketLeader), ['hb', undefined, 'ba', undefined, 'hb', undefined, 'ba', undefined]);
  for (const entry of bot.marketLeaderCache.values()) entry.expiresAt = 0;
  book[0].uiPrice += 1e-8;
  book[1].uiPrice -= 1e-8;
  await bot.annotateMarketLeaders(rows);
  assert.deepEqual(rows.map((row) => row.marketLeader), [undefined, undefined, undefined, undefined, 'hb', undefined, 'ba', undefined]);
  bot.invalidateMarketLeaderCacheForMint(mint);
  assert.equal(bot.marketLeaderCache.size, 0);
});

test('running BB and BA reuse cycle reads across polls, order changes and failed refreshes', async (t) => {
  const bot = new GmMarketBot(buildBotConfig(OPERATOR_CONFIG), silentLogger);
  t.after(() => bot.stop());
  const resource = bot.trackedResources.find((item) => item.name === 'Iron Ore');
  const mint = resource.mint.toBase58();
  bot.running = true;
  bot.getRelevantBadgeThresholds = () => new Map([[mint, { buy: 10, sell: 10 }]]);
  const rows = [
    { mint, side: 'buy', currency: 'ATLAS', price: 1, remaining: 10, marketLeader: 'hb' },
    { mint, side: 'sell', currency: 'ATLAS', price: 1, remaining: 10 },
    { mint, side: 'sell', currency: 'USDC', price: 2, remaining: 10 },
  ];
  const own = { ...order({ price: 0.8 }), id: 'old', currencyMint: ATLAS, orderType: OrderSide.Sell };
  const book = [
    { ...order({ price: 1 + 1e-8 }), id: 'bid', currencyMint: ATLAS, orderType: OrderSide.Buy },
    { ...order({ price: 1 - 1e-8 }), id: 'ask', currencyMint: ATLAS, orderType: OrderSide.Sell },
    { ...order({ price: 1, quantity: 9 }), id: 'small', currencyMint: USDC, orderType: OrderSide.Sell },
    own,
  ];
  let reads = 0;
  let walletReads = 0;
  bot.gm.getOpenOrdersForAsset = async () => { reads++; return book; };
  bot.gm.getOpenOrdersForPlayerAndAsset = async () => { walletReads++; return [own]; };
  const badges = async () => (await bot.annotateMarketLeaders(rows)).map((row) => row.marketLeader);
  assert.deepEqual(await badges(), [undefined, undefined, undefined]);
  assert.equal(reads, 0);
  await bot.readMarketOrderSnapshot(resource);
  assert.deepEqual(await badges(), [undefined, undefined, 'ba']);
  book[0].uiPrice = 1;
  book[1].uiPrice = 1;
  bot.invalidateMarketLeaderCacheForMint(mint);
  rows.push({ mint, side: 'sell', currency: 'ATLAS', price: 0.9, remaining: 10 });
  assert.deepEqual(await badges(), [undefined, undefined, 'ba', 'ba']);
  rows.pop();
  bot.invalidateMarketLeaderCacheForMint(mint);
  assert.deepEqual(await badges(), [undefined, undefined, 'ba']);
  assert.deepEqual([reads, walletReads], [1, 1]);
  await bot.readMarketOrderSnapshot(resource);
  assert.deepEqual(await badges(), ['hb', 'ba', 'ba']);
  assert.deepEqual([reads, walletReads], [2, 2]);
  bot.gm.getOpenOrdersForAsset = async () => { reads++; throw new Error('offline'); };
  await assert.rejects(bot.readMarketOrderSnapshot(resource), /offline/);
  assert.deepEqual(await badges(), [undefined, undefined, undefined]);
  assert.equal(reads, 3);
});
