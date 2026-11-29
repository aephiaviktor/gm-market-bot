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
