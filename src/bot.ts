import { statusBalanceReader } from './status-balances';
import { assetRun, CacheTrace, confirmedAction, observeRpc, trace } from './rpc-usage';
import { Buffer } from 'buffer';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import { GmClientService, Order, OrderSide } from '@staratlas/factory';
import { getAssociatedTokenAddress, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { RpcLimiter } from 'rpc_limiter';
import { createLimiterMetricsShutdown, LIMITER_METRICS_SHUTDOWN_MAX_MS, type LimiterMetricsShutdown } from './limiter-metrics-shutdown';
import bs58 from 'bs58';
import fs from 'fs/promises';
import path from 'path';
import {
  GM_MARKET_ASSET_REGISTRY,
  STRUCTURE_MINTS,
  formatAssetRegistryResourceList,
  findAssetRegistryEntryForGroupAndName,
  type AssetRegistryGroup,
} from './asset-registry';

const GM_PROGRAM_ID = new PublicKey('traderDnaR5w6Tcoi3NFm53i48FTDNbGjBSZwWXDRrg');
const QUOTE_ATLAS_MINT = new PublicKey('ATLASXmbPQxBUYbxPsV97usA3fPQYEqzQBUHgiFCUsXx');
const QUOTE_USDC_MINT = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
const DEFAULT_IRON_ORE_MINT = 'FeorejFjRRAfusN9Fg3WjEZ1dRCf74o6xwT5vDt3R34J';

type QuoteCurrency = 'ATLAS' | 'USDC';
const PRICE_SCALE = { ATLAS: 100_000_000, USDC: 1_000_000 } as const;

function priceTicks(price: number, currency: QuoteCurrency = 'ATLAS'): number {
  return Math.round(price * PRICE_SCALE[currency]);
}

function comparePrices(left: number, right: number, currency: QuoteCurrency = 'ATLAS'): number {
  return priceTicks(left, currency) - priceTicks(right, currency);
}

const MARKET_LEADER_CACHE_TTL_MS = 300000;
const STATUS_SNAPSHOT_CACHE_FLOOR_MS = 60000;
const STATUS_SNAPSHOT_CACHE_CEIL_MS = 300000;
const DEFAULT_RPC_REQUESTS_PER_SECOND = 10;
const DEFAULT_RPC_TX_SEND_RATE_LIMIT_PER_SECOND = 1;
const DEFAULT_CHAIN_STATUS_REFRESH_INTERVAL_MINUTES = 5;
const RPC_RATE_LIMIT_RETRY_DELAYS_MS = [2000, 5000, 10000];
// Per-cycle getSlot() cache: the @staratlas/factory GM SDK calls
// `connection.getSlot()` once per `accountItemsToOrders` invocation, which
// fires for every getOpenOrders* call inside a runCycle. Within a single
// cycle the slot context can shift by at most a couple of seconds of wall
// time, so reusing it for nearby reads is safe and saves ~10-20 RPCs/cycle.
const GET_SLOT_CACHE_TTL_MS = 2000;
const RPC_LIMITER_SLOW_WAIT_LOG_MS = 100;
const RPC_LIMITER_WAIT_LOG_THROTTLE_MS = 60000;
const RPC_LIMITER_LOCK_RETRY_DELAYS_MS = [25, 75, 150];
const SHIP_BUY_OUTBID_PCT = 0.005;
const CREW_PACK_OUTBID_PCT = 0.005;
// Keep this as a runtime require so TypeScript keeps emitting dist/bot.js.
const packageJson = require('../package.json') as { version?: string };
const APP_VERSION = packageJson.version || 'unknown';
const SHIP_PART_SUFFIX = ' (ship parts)';
const SHIP_START_NAME = 'Busan Pulse';
const SHIP_END_NAME = 'Rainbow Phi';
const SHIP_REGISTRY_START_INDEX = GM_MARKET_ASSET_REGISTRY.findIndex((entry) => entry.name === SHIP_START_NAME);
const SHIP_REGISTRY_END_INDEX = GM_MARKET_ASSET_REGISTRY.findIndex((entry) => entry.name === SHIP_END_NAME);
const SHIP_MINTS = new Set(
  SHIP_REGISTRY_START_INDEX >= 0 && SHIP_REGISTRY_END_INDEX >= SHIP_REGISTRY_START_INDEX
    ? GM_MARKET_ASSET_REGISTRY.slice(SHIP_REGISTRY_START_INDEX, SHIP_REGISTRY_END_INDEX + 1).map((entry) => entry.mint)
    : [],
);
const CLEAR_CONNECTION_LOOKUP_CACHE = Symbol('clearConnectionLookupCache');
const CLOSE_SHARED_LIMITER_METRICS = Symbol('closeSharedLimiterMetrics');

type CachedRpcConnection = Connection & {
  [CLEAR_CONNECTION_LOOKUP_CACHE]?: (reason: string) => void;
  [CLOSE_SHARED_LIMITER_METRICS]?: (deadlineAtMs: number) => Promise<void>;
};

type SharedLimiterWaitResult = { provider: 'main' | 'fallback' };
type SharedLimiterLike = {
  wait(bucketName: 'rpc:shared' | 'tx:shared', options: unknown): Promise<SharedLimiterWaitResult>;
  recordProviderOutcome?: RpcLimiter['recordProviderOutcome'];
  flushMetrics?: (deadlineAtMs: number) => Promise<boolean>;
  closeMetrics?: (deadlineAtMs: number) => Promise<void>;
};

export function isRpcLimiterLockContentionError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code ?? '').toUpperCase()
    : '';
  const text = getErrorText(error).toLowerCase();
  return code === 'ELOCKED' || text.includes('lock file is already being held');
}

export class RpcRequestRateLimiter {
  private queue: Promise<void> = Promise.resolve();
  private sharedWaitQueue: Promise<void> = Promise.resolve();
  private nextRequestAtMs = 0;
  private readonly sharedLimiter: SharedLimiterLike;
  private readonly lockRetryDelaysMs: number[];
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly lastSharedWaitLogAtMs = new Map<string, number>();
  private readonly limiterMetricsShutdown: LimiterMetricsShutdown;

  constructor(
    private readonly getRequestsPerSecond: () => number,
    private readonly logger: BotLogger,
    private readonly useSharedLimiter: () => boolean,
    private readonly metricsApp: string,
    private readonly metricsProfile: string = 'default',
    testOptions?: {
      sharedLimiter?: SharedLimiterLike;
      lockRetryDelaysMs?: number[];
      sleepFn?: (ms: number) => Promise<void>;
    },
  ) {
    this.sharedLimiter = testOptions?.sharedLimiter ?? new RpcLimiter();
    this.lockRetryDelaysMs = testOptions?.lockRetryDelaysMs ?? RPC_LIMITER_LOCK_RETRY_DELAYS_MS;
    this.sleepFn = testOptions?.sleepFn ?? sleep;
    this.limiterMetricsShutdown = createLimiterMetricsShutdown(this.logger);
  }

  private async waitOnSharedLimiter(
    bucketName: 'rpc:shared' | 'tx:shared',
    options: unknown,
  ): Promise<SharedLimiterWaitResult> {
    const task = this.sharedWaitQueue.then(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.sharedLimiter.wait(bucketName, options);
        } catch (error) {
          const retryDelayMs = this.lockRetryDelaysMs[attempt];
          if (!isRpcLimiterLockContentionError(error) || retryDelayMs === undefined) {
            throw error;
          }
          this.logger.warn(
            `Shared limiter lock contention; retrying in ${retryDelayMs}ms (${attempt + 1}/${this.lockRetryDelaysMs.length}).`,
          );
          await this.sleepFn(retryDelayMs);
        }
      }
    });
    this.sharedWaitQueue = task.then(() => undefined, () => undefined);
    return await task;
  }

  async wait(label: string, bucketName: 'rpc:shared' | 'tx:shared' = 'rpc:shared', method: string = label): Promise<void> {
    if (this.useSharedLimiter()) {
      const sharedStartedAt = Date.now();
      const waitOptions = {
        label,
        metrics: {
          app: this.metricsApp,
          profile: this.metricsProfile,
          method,
        },
      };
      await this.waitOnSharedLimiter(bucketName, waitOptions);
      const sharedWaitMs = Date.now() - sharedStartedAt;
      const logKey = `${bucketName}:${label}`;
      const lastLoggedAt = this.lastSharedWaitLogAtMs.get(logKey) ?? 0;
      const now = Date.now();
      if (sharedWaitMs > RPC_LIMITER_SLOW_WAIT_LOG_MS && now - lastLoggedAt >= RPC_LIMITER_WAIT_LOG_THROTTLE_MS) {
        const prefix = bucketName === 'tx:shared' ? 'TX limiter' : 'RPC limiter';
        this.logger.info(`${prefix} waiting for ${label}.`);
        this.lastSharedWaitLogAtMs.set(logKey, now);
      }
    }

    const next = this.queue.then(async () => {
      const requestsPerSecond = Math.max(0.000001, this.getRequestsPerSecond());
      const waitMs = Math.max(0, this.nextRequestAtMs - Date.now());
      if (waitMs > 0) {
        await sleep(waitMs);
      }
      this.nextRequestAtMs = Date.now() + 1000 / requestsPerSecond;
    });

    this.queue = next.then(
      () => undefined,
      () => undefined,
    );

    await next;
  }

  /**
   * Wait on the shared limiter and return the provider it picked. Returns
   * `null` when the shared limiter is disabled (useSharedLimiter() === false),
   * in which case the caller should fall back to its default (main) provider.
   */
  async waitForProvider(
    label: string,
    bucketName: 'rpc:shared' | 'tx:shared' = 'rpc:shared',
    method: string = label,
  ): Promise<{ provider: 'main' | 'fallback' } | null> {
    if (!this.useSharedLimiter()) return null;
    return await this.waitOnSharedLimiter(bucketName, {
      label,
      metrics: {
        app: this.metricsApp,
        profile: this.metricsProfile,
        method,
      },
    });
  }

  /** Expose the shared limiter so callers can report 429s back to it. */
  getSharedLimiter(): SharedLimiterLike | null {
    return this.useSharedLimiter() ? this.sharedLimiter : null;
  }

  /**
   * Idempotently close the shared limiter's metrics worker within
   * `deadlineAtMs`. Never rejects and never delays longer than the deadline.
   * Repeated calls return the same in-flight shutdown.
   */
  closeSharedLimiterMetrics(deadlineAtMs: number): Promise<void> {
    return this.limiterMetricsShutdown.close(this.sharedLimiter, deadlineAtMs);
  }
}

function getErrorText(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name} ${error.message}`.trim();
  }

  if (typeof error === 'string') {
    return error;
  }

  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

type SignatureStatusLookup = Pick<Connection, 'getSignatureStatuses'>;

function isBlockHeightExpiryError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /expired:\s*block height exceeded/i.test(message);
}

export async function recoverExpiredTransactionSignature(
  connection: SignatureStatusLookup,
  signature: string,
  confirmationError: unknown,
): Promise<string> {
  if (!isBlockHeightExpiryError(confirmationError)) {
    throw confirmationError;
  }

  let statusResponse: Awaited<ReturnType<Connection['getSignatureStatuses']>>;
  try {
    statusResponse = await connection.getSignatureStatuses(
      [signature],
      { searchTransactionHistory: true },
    );
  } catch {
    throw confirmationError;
  }

  const status = statusResponse.value[0];
  if (status?.err) {
    throw new Error(`Transaction ${signature} failed: ${JSON.stringify(status.err)}`);
  }
  if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') {
    return signature;
  }

  throw confirmationError;
}

export function isRpcRateLimitError(error: unknown): boolean {
  const text = getErrorText(error).toLowerCase();
  return text.includes('429') || text.includes('too many requests') || text.includes('rate limit');
}

export function getRpcRetryDelays(useSharedProviderFailover: boolean): number[] {
  // The shared limiter already selects a provider and the connection proxy
  // immediately fails over to the other one. Retrying the same cooling-down
  // provider first multiplies every logical read into as many as eight RPCs.
  return useSharedProviderFailover ? [] : RPC_RATE_LIMIT_RETRY_DELAYS_MS;
}

export function getRpcLimiterBucketName(method: string): 'rpc:shared' | 'tx:shared' {
  return method === 'sendRawTransaction' ? 'tx:shared' : 'rpc:shared';
}

export async function callRpcWithRateLimitRetry<T>(
  label: string,
  invoke: () => Promise<T>,
  limiter: RpcRequestRateLimiter,
  logger: BotLogger,
  bucketName: 'rpc:shared' | 'tx:shared' = 'rpc:shared',
  method: string = label,
  testOptions?: { retryDelaysMs?: number[]; sleepFn?: (ms: number) => Promise<void> },
): Promise<T> {
  const retryDelaysMs = testOptions?.retryDelaysMs ?? RPC_RATE_LIMIT_RETRY_DELAYS_MS;
  const sleepFn = testOptions?.sleepFn ?? sleep;
  for (let attempt = 0; ; attempt++) {
    try {
      await limiter.wait(label, bucketName, method);
      return await (attempt ? trace({ retry: true }, invoke) : invoke());
    } catch (error) {
      const retryDelayMs = retryDelaysMs[attempt];
      if (!isRpcRateLimitError(error) || retryDelayMs === undefined) {
        throw error;
      }

      logger.warn(
        `RPC rate limit for ${label}; retrying in ${retryDelayMs}ms (${attempt + 1}/${retryDelaysMs.length}).`,
      );
      await sleepFn(retryDelayMs);
    }
  }
}

export async function callRpcWithFallback<T>(
  invokePrimary: () => Promise<T>,
  invokeFallback: () => Promise<T>,
  onPrimaryError?: (error: unknown) => void,
): Promise<T> {
  try {
    return await invokePrimary();
  } catch (error) {
    onPrimaryError?.(error);
    return await invokeFallback();
  }
}

function createFailoverConnection(
  primaryUrl: string,
  fallbackUrl: string | undefined,
  logger: BotLogger,
  getRequestsPerSecond: () => number,
  useSharedLimiter: () => boolean,
): Connection {
  const connectionConfig = { commitment: 'confirmed' as const, disableRetryOnRateLimit: true };
  const primary = new Connection(primaryUrl, { ...connectionConfig, fetchMiddleware: observeRpc('Primary') });
  const fallback = fallbackUrl && fallbackUrl !== primaryUrl ? new Connection(fallbackUrl, { ...connectionConfig, fetchMiddleware: observeRpc('Fallback') }) : null;
  const limiter = new RpcRequestRateLimiter(getRequestsPerSecond, logger, useSharedLimiter, 'GM Market Bot');
  const connectionLookupCache = new Map<string, Promise<unknown>>();
  let getSlotCache: { slot: number; commitment: string; cachedAtMs: number } | null = null;

  const metrics = new CacheTrace();
  const clearLookupCache = (reason = 'Clear') => {
    for (const key of connectionLookupCache.keys()) metrics.evict('Lookup', key, reason);
    if (getSlotCache) metrics.evict('Slot', getSlotCache.commitment, reason, getSlotCache.cachedAtMs + GET_SLOT_CACHE_TTL_MS);
    connectionLookupCache.clear();
    getSlotCache = null;
  };

  return new Proxy(primary, {
    get(target, prop, receiver) {
      if (prop === CLEAR_CONNECTION_LOOKUP_CACHE) {
        return clearLookupCache;
      }
      if (prop === CLOSE_SHARED_LIMITER_METRICS) {
        return (deadlineAtMs: number) => limiter.closeSharedLimiterMetrics(deadlineAtMs);
      }

      const primaryValue = Reflect.get(target, prop, receiver);
      if (typeof primaryValue !== 'function') {
        return primaryValue;
      }

      const fallbackValue = fallback ? Reflect.get(fallback, prop, fallback) : null;

      return async (...args: unknown[]) => {
        const method = String(prop);
        const label = `Connection.${String(prop)}()`;
        const bucketName = getRpcLimiterBucketName(method);
        const cacheKey = getConnectionLookupCacheKey(method, args);

        // Per-cycle getSlot() cache: return the cached slot if it's still
        // warm and matches the requested commitment level.
        if (method === 'getSlot') {
          const commitment = typeof args[0] === 'string' ? args[0] : 'confirmed';
          if (
            getSlotCache &&
            getSlotCache.commitment === commitment &&
            Date.now() - getSlotCache.cachedAtMs < GET_SLOT_CACHE_TTL_MS
          ) {
            metrics.hit('Slot');
            return getSlotCache.slot;
          }
        }

        if (cacheKey) {
          const cached = connectionLookupCache.get(cacheKey);
          if (cached) {
            metrics.hit('Lookup');
            return await cached;
          }
        }

        const dispatch = async () => {
        // Provider-aware dispatch: when the shared limiter is enabled, ask
        // it which provider to use and dispatch to that Connection. On a
        // 429, report it back so the provider goes into cooldown. If the
        // shared limiter is disabled, default to 'main' (existing behavior).
        const sharedLimiter = limiter.getSharedLimiter();
        const retryDelaysMs = getRpcRetryDelays(Boolean(sharedLimiter));
        let pickedProvider: 'main' | 'fallback' = 'main';
        if (sharedLimiter) {
          try {
            await limiter.waitForProvider(label, bucketName, method);
            // GM's configured primary is intentionally the currently healthy
            // shared fallback URL. Limiter admission must not redirect this
            // request back to the exhausted endpoint.
            pickedProvider = 'main';
          } catch (waitError) {
            logger.error(`Shared limiter wait failed for ${label}.`, waitError);
            throw waitError;
          }
        }

        const usePickedAsPrimary = pickedProvider === 'main';
        const pickedTarget = usePickedAsPrimary ? target : fallback ?? target;
        const pickedValueBound = usePickedAsPrimary ? primaryValue : (fallbackValue ?? primaryValue);
        const otherTarget = usePickedAsPrimary ? (fallback ?? target) : target;
        const otherValueBound = usePickedAsPrimary ? (fallbackValue ?? primaryValue) : primaryValue;
        const otherLabel = usePickedAsPrimary
          ? `fallback Connection.${String(prop)}()`
          : `main Connection.${String(prop)}()`;

        const invokePicked = () => callRpcWithRateLimitRetry(
          label,
          () => pickedValueBound.apply(pickedTarget, args),
          limiter,
          logger,
          bucketName,
          method,
          { retryDelaysMs },
        );

        const hasOther = otherTarget !== pickedTarget && typeof otherValueBound === 'function';
        const resultPromise = !hasOther
          ? invokePicked()
          : callRpcWithFallback(
            invokePicked,
            async () => {
              try {
                return await callRpcWithRateLimitRetry(
                  otherLabel,
                  () => otherValueBound.apply(otherTarget, args),
                  limiter,
                  logger,
                  bucketName,
                  method,
                  { retryDelaysMs },
                );
              } catch (error) {
                const otherProvider = pickedProvider === 'main' ? 'fallback' : 'main';
                if (sharedLimiter?.recordProviderOutcome && isRpcRateLimitError(error)) {
                  await sharedLimiter.recordProviderOutcome(otherProvider, 'rate_limited').catch((reportError) => {
                    logger.warn(`Failed to record provider outcome for ${otherProvider}.`, reportError);
                  });
                }
                throw error;
              }
            },
            async (error) => {
              logger.warn(
                `Provider ${pickedProvider} failed for ${label}, trying other provider.`,
                error,
              );
              // Report 429s back to the shared limiter so the failed provider
              // goes into cooldown and the next call routes to the other one.
              if (sharedLimiter?.recordProviderOutcome && isRpcRateLimitError(error)) {
                try {
                  await sharedLimiter.recordProviderOutcome(pickedProvider, 'rate_limited');
                } catch (reportError) {
                  logger.warn(`Failed to record provider outcome for ${pickedProvider}.`, reportError);
                }
              }
            },
          );

        // Populate the per-cycle getSlot() cache on success so subsequent
        // calls inside the same runCycle reuse the slot context.
        if (method === 'getSlot') {
          const commitment = typeof args[0] === 'string' ? args[0] : 'confirmed';
          resultPromise.then(
            (result) => {
              if (typeof result === 'number') {
                getSlotCache = { slot: result, commitment, cachedAtMs: Date.now() };
              }
            },
            () => {
              // Swallow population errors; the next call will retry on its own.
            },
          );
        }

        if (cacheKey) {
          connectionLookupCache.set(cacheKey, resultPromise);
          resultPromise.catch(() => {
            if (connectionLookupCache.has(cacheKey)) metrics.evict('Lookup', cacheKey, 'Read failure');
            connectionLookupCache.delete(cacheKey);
          });
        }

        return await resultPromise;
        };
        if (cacheKey) return metrics.load('Lookup', cacheKey, dispatch);
        if (method === 'getSlot') return metrics.load('Slot', typeof args[0] === 'string' ? args[0] : 'confirmed', dispatch);
        return dispatch();
      };
    },
  }) as Connection;
}

function getConnectionLookupCacheKey(method: string, args: unknown[]): string | null {
  if (method === 'getAccountInfo' && args[0] instanceof PublicKey) {
    return `accountInfo:${args[0].toBase58()}`;
  }

  if (method === 'getParsedTokenAccountsByOwner' && args.length >= 2) {
    const owner = args[0];
    const filter = args[1];
    const mint = filter && typeof filter === 'object' ? (filter as { mint?: unknown }).mint : undefined;

    if (owner instanceof PublicKey && mint instanceof PublicKey) {
      return `parsedTokenAccountsByOwner:${owner.toBase58()}:${mint.toBase58()}`;
    }
  }

  return null;
}

function clearConnectionLookupCache(connection: Connection, reason: string) {
  (connection as CachedRpcConnection)[CLEAR_CONNECTION_LOOKUP_CACHE]?.(reason);
}

export type AssetRuleSide = 'buy' | 'sell';

export type AssetRuleInput = {
  asset?: string | null;
  group?: string | null;
  side?: string | null;
  quantity?: string | number | null;
  limit?: string | number | null;
  price?: string | number | null;
  enabled?: boolean | string | number | null;
  refill?: boolean | string | number | null;
  minQuantity?: string | number | null;
  maxQuantity?: string | number | null;
  minBuyPrice?: string | number | null;
  maxBuyPrice?: string | number | null;
  minSellPrice?: string | number | null;
  maxSellPrice?: string | number | null;
};

export type AssetRuleConfig = {
  asset: string;
  group: AssetRegistryGroup;
  side: AssetRuleSide;
  quantity: number;
  limit: number | null;
  price: number;
  enabled: boolean;
  minQuantity: number;
  minPrice: number | null;
  maxPrice: number | null;
};

export type BotInputConfig = {
  AEPHIA_API_KEY?: string;
  RPC_URL?: string;
  RPC_URL_FALLBACK?: string;
  HOT_WALLET_SECRET?: string;
  MIN_SELL_QUANTITY?: string | number;
  MIN_PRICE?: string | number;
  RPC_REQUESTS_PER_SECOND?: string | number;
  RPC_TX_SEND_RATE_LIMIT_PER_SECOND?: string | number;
  USE_RPC_LIMITER?: string | number | boolean;
  useRpcLimiter?: string | number | boolean;
  CHAIN_STATUS_REFRESH_INTERVAL_MINUTES?: string | number;
  CHECK_INTERVAL_MINUTES?: string | number;
  RELEVANT_SELL_ORDER_PCT?: string | number;
  RELEVANT_BUY_ORDER_PCT?: string | number;
  RESOURCE_LIST?: string;
  ANALYSIS_DIR?: string;
  assetRules?: AssetRuleInput[] | null;
};

type ResourceConfig = {
  name: string;
  mint: PublicKey;
};

type MarketOrderSnapshot = {
  allOrdersRaw: Order[];
  myOrdersRaw: Order[];
};

type DesiredBuyOrder = {
  rule: AssetRuleConfig;
  ruleIndex: number;
  targetPrice: number;
  targetQuantity: number;
  maxBuyPrice: number;
  quoteSymbol: 'ATLAS' | 'USDC';
  immediateSellOrder: Order | null;
};

type OrderSnapshot = {
  price: number;
  remaining: number;
  quantity?: number;
  updatedAt?: string;
  currency?: 'ATLAS' | 'USDC';
};

type ResourceSideOrderState = {
  openOrders: Record<string, OrderSnapshot>;
  lastWalletBalance?: number;
};

type ResourceOrderState = {
  buy: ResourceSideOrderState;
  sell: ResourceSideOrderState;
};

type BotState = Record<string, ResourceOrderState>;

type IndexedAssetRule = {
  index: number;
  rule: AssetRuleConfig;
};

type GroupedAssetRules = {
  asset: string;
  group: AssetRegistryGroup;
  rules: IndexedAssetRule[];
};

export type CancelOrderResult =
  | {
      ok: true;
      status: 'cancelled';
      asset: string;
      side: AssetRuleSide;
      orderId: string;
      tx: string;
    }
  | {
      ok: true;
      status: 'no_active_order';
      asset: string;
      side: AssetRuleSide;
    }
  | {
      ok: false;
      status: 'error';
      asset: string;
      side: AssetRuleSide;
      message: string;
    };

export type BotConfig = {
  rpcUrl: string;
  rpcUrlFallback?: string;
  hotWalletSecret: string;
  minSellQuantity: number;
  minPrice: number;
  rpcRequestsPerSecond: number;
  rpcTxSendRateLimitPerSecond: number;
  useRpcLimiter: boolean;
  chainStatusRefreshIntervalMinutes: number;
  checkIntervalMinutes: number;
  relevantSellOrderPct: number;
  relevantBuyOrderPct: number;
  resourceList: string;
  analysisDir: string;
  assetRules: AssetRuleConfig[];
};

export type BotLogger = {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

export type BotOpenOrderStatus = {
  id: string;
  asset: string;
  mint: string;
  side: AssetRuleSide;
  price: number;
  quantity: number | null;
  remaining: number;
  partiallyFilled: boolean;
  updatedAt?: string;
  marketLeader?: 'hb' | 'ba';
  currency?: string;
};

export type BotInventoryStatus = {
  asset: string;
  mint: string;
  balance: number;
};

export type BotRecentActivity = {
  timestamp: string;
  event: string;
  side?: AssetRuleSide;
  asset?: string;
  resource?: string;
  message?: string;
  price?: number;
  quantity?: number;
  remaining?: number;
  tx?: string;
};

export type BotRuleHealthStatus = {
  asset: string;
  side: AssetRuleSide;
  configuredQuantity: number | null;
  configuredPrice: number | null;
  status: 'active' | 'idle' | 'duplicate';
  openOrderId?: string;
  openOrderPrice?: number;
  openOrderRemaining?: number;
  partiallyFilled?: boolean;
  note?: string;
};

export type BotStatusSnapshot = {
  version: string;
  running: boolean;
  wallet: string;
  solBalance: number;
  atlasBalance: number;
  usdcBalance: number;
  startedAt: string | null;
  lastCycleStartedAt: string | null;
  lastCycleCompletedAt: string | null;
  lastCycleDurationMs: number | null;
  trackedAssetCount: number;
  activeRuleCount: number;
  openOrders: BotOpenOrderStatus[];
  inventory: BotInventoryStatus[];
  recentActivity: BotRecentActivity[];
  ruleHealth: BotRuleHealthStatus[];
};

const defaultLogger: BotLogger = {
  info: (...args) => console.log(...args),
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args),
};

export const EDITABLE_CONFIG_KEYS = [
  'AEPHIA_API_KEY',
  'RPC_URL',
  'RPC_URL_FALLBACK',
  'HOT_WALLET_SECRET',
  'MIN_SELL_QUANTITY',
  'MIN_PRICE',
  'RPC_REQUESTS_PER_SECOND',
  'RPC_TX_SEND_RATE_LIMIT_PER_SECOND',
  'USE_RPC_LIMITER',
  'CHAIN_STATUS_REFRESH_INTERVAL_MINUTES',
  'CHECK_INTERVAL_MINUTES',
  'RELEVANT_SELL_ORDER_PCT',
  'RELEVANT_BUY_ORDER_PCT',
  'RESOURCE_LIST',
] as const;

export type EditableConfig = Record<(typeof EDITABLE_CONFIG_KEYS)[number], string>;

export function getEditableConfigFromEnv(env: Partial<Record<string, string | undefined>> = {}): EditableConfig {
  return {
    AEPHIA_API_KEY: env.AEPHIA_API_KEY ?? '',
    RPC_URL: env.RPC_URL ?? 'https://api.mainnet-beta.solana.com',
    RPC_URL_FALLBACK: env.RPC_URL_FALLBACK ?? '',
    HOT_WALLET_SECRET: env.HOT_WALLET_SECRET ?? '',
    MIN_SELL_QUANTITY: env.MIN_SELL_QUANTITY ?? '1000000',
    MIN_PRICE: env.MIN_PRICE ?? '0.00085',
    RPC_REQUESTS_PER_SECOND: env.RPC_REQUESTS_PER_SECOND ?? String(DEFAULT_RPC_REQUESTS_PER_SECOND),
    RPC_TX_SEND_RATE_LIMIT_PER_SECOND: env.RPC_TX_SEND_RATE_LIMIT_PER_SECOND ?? String(DEFAULT_RPC_TX_SEND_RATE_LIMIT_PER_SECOND),
    USE_RPC_LIMITER: env.USE_RPC_LIMITER ?? 'false',
    CHAIN_STATUS_REFRESH_INTERVAL_MINUTES:
      env.CHAIN_STATUS_REFRESH_INTERVAL_MINUTES ?? String(DEFAULT_CHAIN_STATUS_REFRESH_INTERVAL_MINUTES),
    CHECK_INTERVAL_MINUTES: env.CHECK_INTERVAL_MINUTES ?? '30',
    RELEVANT_SELL_ORDER_PCT: env.RELEVANT_SELL_ORDER_PCT ?? '20',
    RELEVANT_BUY_ORDER_PCT: env.RELEVANT_BUY_ORDER_PCT ?? '10',
    RESOURCE_LIST: env.RESOURCE_LIST ?? formatAssetRegistryResourceList(),
  };
}

export function buildBotConfig(input: BotInputConfig): BotConfig {
  const editable = getEditableConfigFromEnv({
    AEPHIA_API_KEY: input.AEPHIA_API_KEY as string | undefined,
    RPC_URL: input.RPC_URL as string | undefined,
    RPC_URL_FALLBACK: input.RPC_URL_FALLBACK as string | undefined,
    HOT_WALLET_SECRET: input.HOT_WALLET_SECRET as string | undefined,
    MIN_SELL_QUANTITY: input.MIN_SELL_QUANTITY as string | undefined,
    MIN_PRICE: input.MIN_PRICE as string | undefined,
    RPC_REQUESTS_PER_SECOND: input.RPC_REQUESTS_PER_SECOND as string | undefined,
    RPC_TX_SEND_RATE_LIMIT_PER_SECOND: input.RPC_TX_SEND_RATE_LIMIT_PER_SECOND as string | undefined,
    USE_RPC_LIMITER: String(input.useRpcLimiter ?? input.USE_RPC_LIMITER ?? ''),
    CHAIN_STATUS_REFRESH_INTERVAL_MINUTES: input.CHAIN_STATUS_REFRESH_INTERVAL_MINUTES as string | undefined,
    CHECK_INTERVAL_MINUTES: input.CHECK_INTERVAL_MINUTES as string | undefined,
    RELEVANT_SELL_ORDER_PCT: input.RELEVANT_SELL_ORDER_PCT as string | undefined,
    RELEVANT_BUY_ORDER_PCT: input.RELEVANT_BUY_ORDER_PCT as string | undefined,
    RESOURCE_LIST: input.RESOURCE_LIST as string | undefined,
  });

  const minSellQuantity = parsePositiveInteger(editable.MIN_SELL_QUANTITY, 'MIN_SELL_QUANTITY');
  const minPrice = parsePositiveNumber(editable.MIN_PRICE, 'MIN_PRICE');
  const rpcRequestsPerSecond = parsePositiveNumber(editable.RPC_REQUESTS_PER_SECOND, 'RPC_REQUESTS_PER_SECOND');
  const rpcTxSendRateLimitPerSecond = parsePositiveNumber(
    editable.RPC_TX_SEND_RATE_LIMIT_PER_SECOND,
    'RPC_TX_SEND_RATE_LIMIT_PER_SECOND',
  );
  const useRpcLimiter = parseBoolean(editable.USE_RPC_LIMITER);
  const chainStatusRefreshIntervalMinutes = parsePositiveNumber(
    editable.CHAIN_STATUS_REFRESH_INTERVAL_MINUTES,
    'CHAIN_STATUS_REFRESH_INTERVAL_MINUTES',
  );
  const checkIntervalMinutes = parsePositiveInteger(editable.CHECK_INTERVAL_MINUTES, 'CHECK_INTERVAL_MINUTES');
  const relevantSellOrderPct = parsePositivePercentage(editable.RELEVANT_SELL_ORDER_PCT, 'RELEVANT_SELL_ORDER_PCT');
  const relevantBuyOrderPct = parsePositivePercentage(editable.RELEVANT_BUY_ORDER_PCT, 'RELEVANT_BUY_ORDER_PCT');
  const assetRules = parseAssetRules(input.assetRules);

  if (!editable.HOT_WALLET_SECRET) {
    throw new Error('HOT_WALLET_SECRET env variable missing');
  }

  return {
    rpcUrl: editable.RPC_URL,
    rpcUrlFallback: editable.RPC_URL_FALLBACK || undefined,
    hotWalletSecret: editable.HOT_WALLET_SECRET,
    minSellQuantity,
    minPrice,
    rpcRequestsPerSecond,
    rpcTxSendRateLimitPerSecond,
    useRpcLimiter,
    chainStatusRefreshIntervalMinutes,
    checkIntervalMinutes,
    relevantSellOrderPct,
    relevantBuyOrderPct,
    resourceList: editable.RESOURCE_LIST,
    analysisDir: input.ANALYSIS_DIR || 'analysis',
    assetRules,
  };
}

function parseBoolean(value: string | number | boolean | null | undefined): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  const normalized = String(value ?? '').trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

function parsePositiveInteger(value: string | number, fieldName: string): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number.parseInt(value, 10)
        : Number.NaN;

  if (!Number.isFinite(parsed) || parsed <= 0 || !Number.isInteger(parsed)) {
    throw new Error(`${fieldName} must be a positive integer`);
  }

  return parsed;
}

function parsePositiveNumber(value: string | number, fieldName: string): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number.parseFloat(value)
        : Number.NaN;

  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${fieldName} must be set to a positive number`);
  }

  return parsed;
}

function parsePositivePercentage(value: string | number, fieldName: string): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number.parseFloat(value)
        : Number.NaN;

  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 100) {
    throw new Error(`${fieldName} must be a positive percentage between 0 and 100`);
  }

  return parsed;
}

export function parseAssetRules(input?: AssetRuleInput[] | null): AssetRuleConfig[] {
  if (!input || input.length === 0) {
    return [];
  }

  return input.flatMap((rule, index) => {
    if (!isRunnableAssetRuleInput(rule)) {
      return [];
    }
    return parseAssetRuleInput(rule, index);
  });
}

export function parseAssetRule(input: AssetRuleInput, index?: number): AssetRuleConfig {
  return parseAssetRuleInput(input, index)[0];
}

function isRunnableAssetRuleInput(rule: AssetRuleInput | null | undefined): rule is AssetRuleInput {
  if (!String(rule?.asset ?? '').trim()) {
    return false;
  }

  if (isStrategyAssetRuleInput(rule)) {
    const hasMinQuantity = Boolean(String(rule?.minQuantity ?? '').trim());
    const hasSellPrice = Boolean(String(rule?.minSellPrice ?? '').trim());
    const hasBuyPrice = Boolean(String(rule?.maxBuyPrice ?? '').trim());
    const hasMaxQuantity = Boolean(String(rule?.maxQuantity ?? '').trim());
    return hasMinQuantity && (hasSellPrice || (hasBuyPrice && hasMaxQuantity));
  }

  return Boolean(
    String(rule?.quantity ?? '').trim() &&
      String(rule?.price ?? '').trim(),
  );
}

function isStrategyAssetRuleInput(input: AssetRuleInput | null | undefined): boolean {
  return (
    Object.prototype.hasOwnProperty.call(input || {}, 'minQuantity') ||
    Object.prototype.hasOwnProperty.call(input || {}, 'maxQuantity') ||
    Object.prototype.hasOwnProperty.call(input || {}, 'minBuyPrice') ||
    Object.prototype.hasOwnProperty.call(input || {}, 'maxBuyPrice') ||
    Object.prototype.hasOwnProperty.call(input || {}, 'minSellPrice') ||
    Object.prototype.hasOwnProperty.call(input || {}, 'maxSellPrice')
  );
}

function parseAssetRuleInput(input: AssetRuleInput, index?: number): AssetRuleConfig[] {
  if (isStrategyAssetRuleInput(input)) {
    return parseStrategyAssetRule(input, index);
  }
  return [parseLegacyAssetRule(input, index)];
}

function parseLegacyAssetRule(input: AssetRuleInput, index?: number): AssetRuleConfig {
  const label = typeof index === 'number' ? 'assetRules[' + index + ']' : 'assetRule';

  const asset = parseNonEmptyString(input.asset, label + '.asset');
  const group = normalizeAssetRuleGroup(input.group, asset);
  const side = parseAssetRuleSide(input.side, label + '.side');
  const quantity = parseRuleQuantity(input.quantity, label + '.quantity');
  const limit = parseOptionalRuleLimit(input.limit, label + '.limit');
  const price = parseRulePrice(input.price, label + '.price');

  return {
    asset,
    group,
    side,
    quantity,
    limit,
    price,
    enabled: parseOptionalBoolean(input.enabled ?? input.refill, true),
    minQuantity: side === 'buy' ? 1 : quantity,
    minPrice: null,
    maxPrice: null,
  };
}

function parseStrategyAssetRule(input: AssetRuleInput, index?: number): AssetRuleConfig[] {
  const label = typeof index === 'number' ? 'assetRules[' + index + ']' : 'assetRule';
  const asset = parseNonEmptyString(input.asset, label + '.asset');
  const group = normalizeAssetRuleGroup(input.group, asset);
  const minQuantity = parseRuleQuantity(input.minQuantity, label + '.minQuantity');
  const maxQuantity = String(input.maxQuantity ?? '').trim()
    ? parseRuleQuantity(input.maxQuantity, label + '.maxQuantity')
    : null;
  if (maxQuantity !== null && maxQuantity < minQuantity) {
    throw new Error(`${label}.maxQuantity must be greater than or equal to minQuantity`);
  }

  const enabled = parseOptionalBoolean(input.enabled ?? input.refill, true);
  const minBuyPrice = parseOptionalRulePrice(input.minBuyPrice, label + '.minBuyPrice');
  const maxBuyPrice = parseOptionalRulePrice(input.maxBuyPrice, label + '.maxBuyPrice');
  const minSellPrice = parseOptionalRulePrice(input.minSellPrice, label + '.minSellPrice');
  const maxSellPrice = parseOptionalRulePrice(input.maxSellPrice, label + '.maxSellPrice');
  const rules: AssetRuleConfig[] = [];

  if (maxBuyPrice !== null && maxQuantity !== null) {
    if (minBuyPrice !== null && minBuyPrice > maxBuyPrice) {
      throw new Error(`${label}.minBuyPrice must be less than or equal to maxBuyPrice`);
    }
    rules.push({
      asset,
      group,
      side: 'buy',
      quantity: maxQuantity,
      limit: maxQuantity,
      price: maxBuyPrice,
      enabled,
      minQuantity,
      minPrice: minBuyPrice,
      maxPrice: maxBuyPrice,
    });
  }

  if (minSellPrice !== null) {
    if (maxSellPrice !== null && maxSellPrice < minSellPrice) {
      throw new Error(`${label}.maxSellPrice must be greater than or equal to minSellPrice`);
    }
    rules.push({
      asset,
      group,
      side: 'sell',
      quantity: minQuantity,
      limit: maxQuantity,
      price: minSellPrice,
      enabled,
      minQuantity,
      minPrice: minSellPrice,
      maxPrice: maxSellPrice,
    });
  }

  if (rules.length === 0) {
    throw new Error(`${label} must define Max Buy Price or Min Sell Price`);
  }

  return rules;
}

function parseAssetRuleSide(value: string | null | undefined, fieldName: string): AssetRuleSide {
  const normalized = parseNonEmptyString(value, fieldName).toLowerCase();

  if (normalized !== 'buy' && normalized !== 'sell') {
    throw new Error(`${fieldName} must be either "buy" or "sell"`);
  }

  return normalized;
}

function parseRuleQuantity(value: string | number | null | undefined, fieldName: string): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number.parseInt(value, 10)
        : Number.NaN;

  if (!Number.isFinite(parsed) || parsed <= 0 || !Number.isInteger(parsed)) {
    throw new Error(`${fieldName} must be a positive integer`);
  }

  return parsed;
}

function parseOptionalRuleLimit(value: string | number | null | undefined, fieldName: string): number | null {
  if (value === null || typeof value === 'undefined' || String(value).trim() === '') {
    return null;
  }

  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number.parseInt(value, 10)
        : Number.NaN;

  if (!Number.isFinite(parsed) || parsed <= 0 || !Number.isInteger(parsed)) {
    throw new Error(`${fieldName} must be blank or a positive integer`);
  }

  return parsed;
}

function parseOptionalRulePrice(value: string | number | null | undefined, fieldName: string): number | null {
  if (value === null || typeof value === 'undefined' || String(value).trim() === '') {
    return null;
  }

  return parseRulePrice(value, fieldName);
}

function parseRulePrice(value: string | number | null | undefined, fieldName: string): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number.parseFloat(value)
        : Number.NaN;

  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${fieldName} must be a positive number`);
  }

  return parsed;
}

function parseOptionalBoolean(value: boolean | string | number | null | undefined, fallback: boolean): boolean {
  if (typeof value === 'undefined' || value === null || value === '') {
    return fallback;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return value !== 0;
  }
  const normalized = String(value).trim().toLowerCase();
  if (['false', '0', 'off', 'no', 'unchecked'].includes(normalized)) {
    return false;
  }
  if (['true', '1', 'on', 'yes', 'checked'].includes(normalized)) {
    return true;
  }
  return fallback;
}

function parseNonEmptyString(value: string | null | undefined, fieldName: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${fieldName} must be a non-empty string`);
  }

  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${fieldName} must be a non-empty string`);
  }

  return trimmed;
}

function resolveResourceForRule(rule: AssetRuleConfig): ResourceConfig {
  const assetName = String(rule.asset ?? '').split(':').map((part) => part.trim())[0];
  const groupedMatch = findAssetRegistryEntryForGroupAndName(rule.group, assetName);
  if (groupedMatch) {
    return {
      name: groupedMatch.name,
      mint: new PublicKey(groupedMatch.mint),
    };
  }

  return parseResourceEntry(rule.asset, 'assetRules.asset(' + rule.asset + ')');
}
function parseResourceEntry(entry: string, fieldName: string): ResourceConfig {
  const trimmed = entry.trim();
  if (!trimmed) {
    throw new Error(`${fieldName} must be a non-empty string`);
  }

  const [rawName, rawMint] = trimmed.split(':').map((part) => part.trim());
  const mintString = rawMint ?? rawName;
  if (!mintString) {
    throw new Error(`Invalid ${fieldName} entry: ${entry}`);
  }

  const name = rawMint ? rawName || mintString : mintString;
  return { name, mint: new PublicKey(mintString) };
}

function parseRuleResources(assetRules: AssetRuleConfig[]): ResourceConfig[] {
  const seen = new Set<string>();
  const resources: ResourceConfig[] = [];

  for (let i = 0; i < assetRules.length; i++) {
    const resource = resolveResourceForRule(assetRules[i]);
    const mintKey = resource.mint.toBase58();
    if (seen.has(mintKey)) {
      continue;
    }
    seen.add(mintKey);
    resources.push(resource);
  }

  return resources;
}

function mergeResources(...groups: ResourceConfig[][]): ResourceConfig[] {
  const seen = new Set<string>();
  const resources: ResourceConfig[] = [];

  for (const group of groups) {
    for (const resource of group) {
      const mintKey = resource.mint.toBase58();
      if (seen.has(mintKey)) {
        continue;
      }
      seen.add(mintKey);
      resources.push(resource);
    }
  }

  return resources;
}

function parseResources(resourceList: string): ResourceConfig[] {
  const entries = resourceList
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (entries.length === 0) {
    throw new Error('RESOURCE_LIST must define at least one resource');
  }

  // Managed structures become tracked only when an asset rule explicitly selects them.
  return entries
    .filter((entry) => entry.split(':')[2]?.trim() !== 'structures')
    .map((entry) => parseResourceEntry(entry, 'RESOURCE_LIST'));
}

function decodeSecret(secret: string): Uint8Array {
  const trimmed = secret.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return Uint8Array.from(parsed);
      }
      throw new Error('HOT_WALLET_SECRET JSON value must be an array');
    } catch (err) {
      throw new Error(`Failed to parse HOT_WALLET_SECRET JSON: ${(err as Error).message}`);
    }
  }

  const hexLike = trimmed.startsWith('0x') ? trimmed.slice(2) : trimmed;
  if (/^[0-9a-fA-F]+$/.test(hexLike)) {
    if (hexLike.length % 2 !== 0) {
      throw new Error('HOT_WALLET_SECRET hex value must have an even length');
    }
    return Uint8Array.from(Buffer.from(hexLike, 'hex'));
  }

  return bs58.decode(trimmed);
}

function getQuoteMintForResource(resource: ResourceConfig): PublicKey {
  const mint = resource.mint.toBase58();
  const usesUsdc = STRUCTURE_MINTS.has(mint) || SHIP_MINTS.has(mint) ||
    resource.name.endsWith(SHIP_PART_SUFFIX) || resource.name === SHIP_START_NAME || resource.name === SHIP_END_NAME;
  return usesUsdc ? QUOTE_USDC_MINT : QUOTE_ATLAS_MINT;
}

function getQuoteMintForRule(rule: AssetRuleConfig, resource?: ResourceConfig): PublicKey {
  if (rule.group === 'ships' || rule.group === 'ship-parts' || rule.group === 'structures') {
    return QUOTE_USDC_MINT;
  }

  return resource ? getQuoteMintForResource(resource) : QUOTE_ATLAS_MINT;
}

function getQuoteSymbolForMint(quoteMint: PublicKey): 'ATLAS' | 'USDC' {
  return quoteMint.equals(QUOTE_USDC_MINT) ? 'USDC' : 'ATLAS';
}

function isOrderForQuoteMint(order: Order, quoteMint: PublicKey): boolean {
  return order.currencyMint === quoteMint.toBase58();
}

function getMarketLeaderCacheKey(mint: string, quoteMint: PublicKey): string {
  return `${mint}:${quoteMint.toBase58()}`;
}

function createEmptySideState(): ResourceSideOrderState {
  return { openOrders: {} };
}

function ensureResourceState(state: BotState, mintKey: string): ResourceOrderState {
  if (!state[mintKey]) {
    state[mintKey] = {
      buy: createEmptySideState(),
      sell: createEmptySideState(),
    };
  }

  if (!state[mintKey].buy) {
    state[mintKey].buy = createEmptySideState();
  }

  if (!state[mintKey].sell) {
    state[mintKey].sell = createEmptySideState();
  }

  return state[mintKey];
}

function getSideOrderType(side: AssetRuleSide): OrderSide {
  return side === 'buy' ? OrderSide.Buy : OrderSide.Sell;
}

function getSideState(resourceState: ResourceOrderState, side: AssetRuleSide): ResourceSideOrderState {
  return side === 'buy' ? resourceState.buy : resourceState.sell;
}

function roundDown(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.floor(value * factor) / factor;
}

function roundUp(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.ceil(value * factor) / factor;
}

type OutbidOptions = { currency?: QuoteCurrency; outbidPct?: number; wholeUnit?: boolean };
type BuyPriceOptions = OutbidOptions & { minPrice?: number | null };
type SellPriceOptions = OutbidOptions & { maxPrice?: number | null };

function clampPrice(value: number, minPrice?: number | null, maxPrice?: number | null): number {
  let next = value;
  if (typeof minPrice === 'number') {
    next = Math.max(next, minPrice);
  }
  if (typeof maxPrice === 'number') {
    next = Math.min(next, maxPrice);
  }
  return next;
}

function applyBuyOutbid(basePrice: number, options?: OutbidOptions): number {
  if (!options?.outbidPct) {
    const currency = options?.currency ?? 'ATLAS';
    return (priceTicks(basePrice, currency) + 1) / PRICE_SCALE[currency];
  }
  const withPct = basePrice * (1 + options.outbidPct);
  return options.wholeUnit ? Math.ceil(withPct) : roundUp(withPct, 6);
}

function applySellUndercut(basePrice: number, options?: OutbidOptions): number {
  if (!options?.outbidPct) {
    const currency = options?.currency ?? 'ATLAS';
    return (priceTicks(basePrice, currency) - 1) / PRICE_SCALE[currency];
  }
  const withPct = basePrice * (1 - options.outbidPct);
  if (withPct <= 0) {
    return 0;
  }
  return options.wholeUnit ? Math.floor(withPct) : roundDown(withPct, 6);
}

function sortOrdersForSide(side: AssetRuleSide, orders: Order[]): Order[] {
  return [...orders].sort((a, b) => (side === 'buy' ? b.uiPrice - a.uiPrice : a.uiPrice - b.uiPrice));
}

function normalizeAssetKey(asset: string): string {
  const trimmed = asset.trim();
  const [name, mint] = trimmed.split(':').map((part) => part.trim());

  if (!mint) {
    return trimmed.toLowerCase();
  }

  return `${name.toLowerCase()}:${mint}`;
}

function groupRulesByAsset(rules: AssetRuleConfig[]): Map<string, GroupedAssetRules> {
  const grouped = new Map<string, GroupedAssetRules>();

  rules.forEach((rule, index) => {
    const key = rule.group + '|' + normalizeAssetKey(rule.asset);
    const item = { index, rule };
    const existing = grouped.get(key);

    if (existing) {
      existing.rules.push(item);
    } else {
      grouped.set(key, {
        asset: rule.asset,
        group: rule.group,
        rules: [item],
      });
    }
  });

  return grouped;
}

export function normalizeLoadedState(parsed: unknown, trackedResources: ResourceConfig[]): BotState {
  if (!parsed || typeof parsed !== 'object') {
    return {};
  }

  const maybeLegacy = parsed as { openOrders?: Record<string, OrderSnapshot> };
  if (
    maybeLegacy.openOrders &&
    typeof maybeLegacy.openOrders === 'object' &&
    trackedResources.length > 0 &&
    !trackedResources.some((resource) => resource.mint.toBase58() in (parsed as Record<string, unknown>))
  ) {
    const legacyKey = trackedResources[0].mint.toBase58();
    return {
      [legacyKey]: {
        buy: createEmptySideState(),
        sell: {
          openOrders: maybeLegacy.openOrders,
        },
      },
    };
  }

  const normalized: BotState = {};
  for (const [mintKey, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') {
      continue;
    }

    const candidate = value as Partial<ResourceOrderState> & {
      openOrders?: Record<string, OrderSnapshot>;
      lastWalletBalance?: number;
    };

    if (candidate.buy || candidate.sell) {
      normalized[mintKey] = {
        buy:
          candidate.buy && typeof candidate.buy === 'object'
            ? {
                openOrders:
                  typeof candidate.buy.openOrders === 'object' && candidate.buy.openOrders
                    ? candidate.buy.openOrders
                    : {},
                lastWalletBalance:
                  typeof candidate.buy.lastWalletBalance === 'number' ? candidate.buy.lastWalletBalance : undefined,
              }
            : createEmptySideState(),
        sell:
          candidate.sell && typeof candidate.sell === 'object'
            ? {
                openOrders:
                  typeof candidate.sell.openOrders === 'object' && candidate.sell.openOrders
                    ? candidate.sell.openOrders
                    : {},
                lastWalletBalance:
                  typeof candidate.sell.lastWalletBalance === 'number' ? candidate.sell.lastWalletBalance : undefined,
              }
            : createEmptySideState(),
      };
      continue;
    }

    if (candidate.openOrders && typeof candidate.openOrders === 'object') {
      normalized[mintKey] = {
        buy: createEmptySideState(),
        sell: {
          openOrders: candidate.openOrders,
          lastWalletBalance:
            typeof candidate.lastWalletBalance === 'number' ? candidate.lastWalletBalance : undefined,
        },
      };
    }
  }

  return normalized;
}

function getOrderRemainingQuantity(order: Order): number {
  return Math.max(0, Math.floor(Number((order as any).orderQtyRemaining ?? 0)));
}

function getOrderTrackedQuantity(order: Order): number {
  const candidateValues = [
    (order as any).orderQty,
    (order as any).uiOrderQty,
    (order as any).quantity,
    (order as any).size,
    (order as any).orderQtyRemaining,
  ];

  for (const value of candidateValues) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(0, Math.floor(parsed));
    }
  }

  return getOrderRemainingQuantity(order);
}

export type OrderFillEvent =
  | {
      kind: 'partial';
      orderId: string;
      meta: OrderSnapshot;
      filledDelta: number;
      remaining: number;
    }
  | {
      kind: 'full';
      orderId: string;
      meta: OrderSnapshot;
      remaining: 0;
    };

export function classifyImmediateBuyFill(
  targetQuantity: number,
  filledQuantity: number,
): { event: 'PARTIAL_FILL' | 'FILLED'; remaining: number } {
  const remaining = Math.max(0, Math.floor(targetQuantity) - Math.floor(filledQuantity));
  return {
    event: remaining > 0 ? 'PARTIAL_FILL' : 'FILLED',
    remaining,
  };
}

export function classifyOrderFillEvents(
  previousOpenOrders: Record<string, OrderSnapshot>,
  currentOrders: Order[],
  suppressedOrderIds: ReadonlySet<string>,
): OrderFillEvent[] {
  const currentById = new Map(currentOrders.map((order) => [order.id, order]));
  const events: OrderFillEvent[] = [];

  for (const [orderId, meta] of Object.entries(previousOpenOrders)) {
    const currentOrder = currentById.get(orderId);
    if (currentOrder) {
      const currentRemaining = getOrderRemainingQuantity(currentOrder);
      if (currentRemaining < meta.remaining) {
        events.push({
          kind: 'partial',
          orderId,
          meta,
          filledDelta: meta.remaining - currentRemaining,
          remaining: currentRemaining,
        });
      }
      continue;
    }

    if (!suppressedOrderIds.has(orderId)) {
      events.push({ kind: 'full', orderId, meta, remaining: 0 });
    }
  }

  return events;
}

export type OrderClosureDisposition = 'open' | 'filled' | 'cancelled' | 'unknown';

export function classifyOrderClosureFromTransactionLogs(
  logMessages: readonly string[] | null | undefined,
): Exclude<OrderClosureDisposition, 'open'> {
  if (!logMessages) return 'unknown';

  if (logMessages.some((message) => message.includes('Instruction: ProcessCancel'))) {
    return 'cancelled';
  }

  if (logMessages.some((message) => message.includes('Instruction: ProcessExchange'))) {
    return 'filled';
  }

  return 'unknown';
}

export async function confirmOrderFillEvents(
  candidates: OrderFillEvent[],
  inspectOrderClosure: (orderId: string) => Promise<OrderClosureDisposition>,
): Promise<{
  events: OrderFillEvent[];
  stillOpenOrderIds: Set<string>;
  cancelledOrderIds: Set<string>;
  verificationFailedOrderIds: Set<string>;
}> {
  const events: OrderFillEvent[] = [];
  const stillOpenOrderIds = new Set<string>();
  const cancelledOrderIds = new Set<string>();
  const verificationFailedOrderIds = new Set<string>();

  for (const candidate of candidates) {
    if (candidate.kind === 'partial') {
      events.push(candidate);
      continue;
    }

    try {
      const disposition = await inspectOrderClosure(candidate.orderId);
      if (disposition === 'open') {
        stillOpenOrderIds.add(candidate.orderId);
      } else if (disposition === 'filled') {
        events.push(candidate);
      } else if (disposition === 'cancelled') {
        cancelledOrderIds.add(candidate.orderId);
      } else {
        stillOpenOrderIds.add(candidate.orderId);
        verificationFailedOrderIds.add(candidate.orderId);
      }
    } catch {
      // A failed verification must never turn an uncertain disappearance into
      // a financial event. Keep tracking the order and retry on a later scan.
      stillOpenOrderIds.add(candidate.orderId);
      verificationFailedOrderIds.add(candidate.orderId);
    }
  }

  return { events, stillOpenOrderIds, cancelledOrderIds, verificationFailedOrderIds };
}

export function reconcileUnconfiguredOrderSide(
  state: BotState,
  mintKey: string,
  side: AssetRuleSide,
  currentOrders: Order[],
  updatedAt = new Date().toISOString(),
): void {
  const resourceState = ensureResourceState(state, mintKey);
  const previousSideState = getSideState(resourceState, side);
  const nextSideState: ResourceSideOrderState = {
    openOrders: {},
    lastWalletBalance: previousSideState.lastWalletBalance,
  };

  for (const order of currentOrders) {
    nextSideState.openOrders[order.id] = getOrderSnapshot(order, updatedAt);
  }

  resourceState[side] = nextSideState;
  state[mintKey] = resourceState;
}

function getOrderSnapshot(order: Order, updatedAt: string): OrderSnapshot {
  const snapshot: OrderSnapshot = {
    price: order.uiPrice,
    remaining: getOrderRemainingQuantity(order),
    quantity: getOrderTrackedQuantity(order),
    updatedAt,
  };
  if (order.currencyMint) {
    snapshot.currency = isOrderForQuoteMint(order, QUOTE_USDC_MINT) ? 'USDC' : 'ATLAS';
  }
  return snapshot;
}

export function removeTrackedOrder(
  state: BotState,
  mintKey: string,
  side: AssetRuleSide,
  orderId: string,
): boolean {
  const sideState = getSideState(ensureResourceState(state, mintKey), side);
  if (!Object.prototype.hasOwnProperty.call(sideState.openOrders, orderId)) {
    return false;
  }
  delete sideState.openOrders[orderId];
  return true;
}

export function getRuleExecutionPolicy(
  rule: Pick<AssetRuleConfig, 'enabled'>,
  currentOrders: Array<Pick<Order, 'id'>>,
): { cancelOrderIds: string[]; shouldPlaceOrder: boolean } {
  return rule.enabled
    ? { cancelOrderIds: [], shouldPlaceOrder: true }
    : { cancelOrderIds: currentOrders.map((order) => order.id), shouldPlaceOrder: false };
}

export function enqueueSerializedTask<T>(
  currentTail: Promise<void>,
  task: () => Promise<T>,
): { result: Promise<T>; nextTail: Promise<void> } {
  const result = currentTail.then(task);
  const nextTail = result.then(
    () => undefined,
    () => undefined,
  );
  return { result, nextTail };
}

export function enqueueKeyedSerializedTask<K, T>(
  currentTails: Map<K, Promise<void>>,
  key: K,
  task: () => Promise<T>,
): { result: Promise<T>; nextTail: Promise<void> } {
  const queued = enqueueSerializedTask(currentTails.get(key) ?? Promise.resolve(), task);
  currentTails.set(key, queued.nextTail);
  void queued.nextTail.then(() => {
    if (currentTails.get(key) === queued.nextTail) {
      currentTails.delete(key);
    }
  });
  return queued;
}

function getOrderBookQuantity(order: Order): number {
  const candidateValues = [
    (order as any).orderQtyRemaining,
    (order as any).orderQty,
    (order as any).uiOrderQty,
    (order as any).quantity,
    (order as any).size,
  ];

  for (const value of candidateValues) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(0, Math.floor(parsed));
    }
  }

  return 0;
}

function getRelevantOrderThreshold(quantity: number, pct: number): number {
  return Math.max(1, Math.ceil(quantity * (pct / 100)));
}

export type CycleTask = {
  asset: string;
  run: () => Promise<unknown>;
};

export type CycleTaskOutcome =
  | { asset: string; ok: true }
  | { asset: string; ok: false; error: string };

export function calculateNextCycleDelayMs(checkIntervalMs: number, _cycleDurationMs: number): number {
  return Math.max(0, checkIntervalMs);
}

export async function runCycleTasksSafely(
  tasks: CycleTask[],
  onFailure: (asset: string, error: Error) => Promise<unknown>,
): Promise<CycleTaskOutcome[]> {
  const outcomes: CycleTaskOutcome[] = [];
  for (const task of tasks) {
    try {
      await task.run();
      outcomes.push({ asset: task.asset, ok: true });
    } catch (error) {
      const normalizedError = error instanceof Error ? error : new Error(String(error));
      outcomes.push({ asset: task.asset, ok: false, error: normalizedError.message });
      await onFailure(task.asset, normalizedError);
    }
  }
  return outcomes;
}

export function calculateTargetSellPrice(
  allSellOrders: Order[],
  walletOwner: string,
  minPrice: number,
  minRelevantQuantity: number,
  options?: SellPriceOptions,
): number {
  const externalSellOrders = allSellOrders
    .filter((order) => order.owner !== walletOwner && getOrderBookQuantity(order) >= minRelevantQuantity)
    .sort((a, b) => a.uiPrice - b.uiPrice);

  if (externalSellOrders.length === 0) {
    return clampPrice(options?.maxPrice ?? minPrice, minPrice, options?.maxPrice ?? minPrice);
  }

  const bestSell = externalSellOrders[0];
  if (comparePrices(bestSell.uiPrice, minPrice, options?.currency) >= 0) {
    return clampPrice(Math.max(minPrice, applySellUndercut(bestSell.uiPrice, options)), minPrice, options?.maxPrice);
  }

  const nextHigherSell = externalSellOrders.find((order) => comparePrices(order.uiPrice, minPrice, options?.currency) >= 0);
  return nextHigherSell
    ? clampPrice(Math.max(minPrice, applySellUndercut(nextHigherSell.uiPrice, options)), minPrice, options?.maxPrice)
    : clampPrice(options?.maxPrice ?? minPrice, minPrice, options?.maxPrice ?? minPrice);
}

export function findImmediateBuyOrder(
  allSellOrders: Order[],
  walletOwner: string,
  competitiveBuyPrice: number,
  maxBuyPrice: number,
  currency: QuoteCurrency = 'ATLAS',
): Order | null {
  const bestExecutableSell = allSellOrders
    .filter(
      (order) =>
        order.owner !== walletOwner &&
        getOrderBookQuantity(order) > 0 &&
        comparePrices(order.uiPrice, competitiveBuyPrice, currency) <= 0 &&
        order.uiPrice <= maxBuyPrice + Number.EPSILON * maxBuyPrice,
    )
    .sort((a, b) => a.uiPrice - b.uiPrice)[0];

  return bestExecutableSell ?? null;
}

export function calculateTargetBuyPrice(
  allBuyOrders: Order[],
  walletOwner: string,
  maxBuyPrice: number,
  minRelevantQuantity: number,
  options?: BuyPriceOptions,
): number {
  const externalBuyOrders = allBuyOrders
    .filter((order) => order.owner !== walletOwner && getOrderBookQuantity(order) >= minRelevantQuantity)
    .sort((a, b) => b.uiPrice - a.uiPrice);

  if (externalBuyOrders.length === 0) {
    return clampPrice(options?.minPrice ?? maxBuyPrice, options?.minPrice ?? null, maxBuyPrice);
  }

  const bestBuy = externalBuyOrders[0];
  const comparison = comparePrices(bestBuy.uiPrice, maxBuyPrice, options?.currency);
  if (comparison < 0) {
    return clampPrice(Math.min(maxBuyPrice, applyBuyOutbid(bestBuy.uiPrice, options)), options?.minPrice ?? null, maxBuyPrice);
  }

  if (comparison === 0) {
    const nextLowerBuy = externalBuyOrders.find((order) => comparePrices(order.uiPrice, maxBuyPrice, options?.currency) < 0);
    return nextLowerBuy
      ? clampPrice(Math.min(maxBuyPrice, applyBuyOutbid(nextLowerBuy.uiPrice, options)), options?.minPrice ?? null, maxBuyPrice)
      : clampPrice(maxBuyPrice, options?.minPrice ?? null, maxBuyPrice);
  }

  const nextLowerBuy = externalBuyOrders.find((order) => comparePrices(order.uiPrice, maxBuyPrice, options?.currency) <= 0);
  return nextLowerBuy
    ? clampPrice(Math.min(maxBuyPrice, applyBuyOutbid(nextLowerBuy.uiPrice, options)), options?.minPrice ?? null, maxBuyPrice)
    : clampPrice(options?.minPrice ?? maxBuyPrice, options?.minPrice ?? null, maxBuyPrice);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getResourceLabel(resource: ResourceConfig): string {
  return resource.name || resource.mint.toBase58();
}

function normalizeAssetRuleGroup(value: string | null | undefined, asset: string): AssetRegistryGroup {
  const normalized = String(value ?? '').trim();
  if (normalized === 'raw' || normalized === 'components' || normalized === 'crew-packs' ||
      normalized === 'ships' || normalized === 'ship-parts' || normalized === 'structures') {
    return normalized;
  }

  if (asset.endsWith(' (ship parts)')) {
    return 'ship-parts';
  }

  return 'raw';
}

export class GmMarketBot {
  private readonly diagnostics = new CacheTrace();

  private recordCacheReset(reason: string) {
    for (const key of this.passiveOpenOrdersCache.keys()) this.diagnostics.evict('Passive orders', key, reason);
    for (const key of this.walletBalanceCache.keys()) this.diagnostics.evict('Token balance', key, reason);
    if (this.solBalanceCache != null) this.diagnostics.evict('SOL', '', reason);
  }

  private legacyResources: ResourceConfig[];
  private trackedResources: ResourceConfig[];
  private resourceListResources: ResourceConfig[];
  private statusResources: ResourceConfig[];
  private readonly connection: Connection;
  private readonly wallet: Keypair;
  private readonly gm = new GmClientService();
  private readonly analysisPath: string;
  private readonly logFilePath: string;
  private readonly stateFilePath: string;
  private checkIntervalMs: number;

  private state: BotState = {};
  private running = false;
  private loopTimer: NodeJS.Timeout | null = null;
  private readonly recentlyCancelledOrderIds = new Set<string>();
  private startedAt: string | null = null;
  private lastCycleStartedAt: string | null = null;
  private lastCycleCompletedAt: string | null = null;
  private lastCycleDurationMs: number | null = null;
  private readonly passiveOpenOrdersCache = new Map<string, BotOpenOrderStatus[]>();
  // Keep competing orders separate so local placements and cancellations take effect immediately.
  private readonly cycleCompetitors = new Map<string, Array<Pick<Order, 'id' | 'currencyMint' | 'orderType' | 'uiPrice'> & { remaining: number }>>();
  private readonly marketLeaderCache = new Map<string, { expiresAt: number; bestBuyPrice: number | null; bestSellPrice: number | null }>();
  private readonly walletBalanceCache = new Map<string, number>();
  private solBalanceCache: number | null = null;
  private statusSnapshotCache: { expiresAt: number; snapshot: BotStatusSnapshot } | null = null;
  private transactionSubmissionQueue: Promise<void> = Promise.resolve();
  private readonly assetRuleGroupQueues = new Map<string, Promise<void>>();
  private nextTransactionSubmitAtMs = 0;

  constructor(
    private readonly config: BotConfig,
    private readonly logger: BotLogger = defaultLogger,
  ) {
    const secretKeyBytes = decodeSecret(config.hotWalletSecret);
    this.wallet = secretKeyBytes.length === 32 ? Keypair.fromSeed(secretKeyBytes) : Keypair.fromSecretKey(secretKeyBytes);
    this.connection = createFailoverConnection(
      config.rpcUrl,
      config.rpcUrlFallback,
      this.logger,
      () => this.config.rpcRequestsPerSecond,
      () => this.config.useRpcLimiter,
    );
    this.resourceListResources = parseResources(config.resourceList);
    this.legacyResources = config.assetRules.length > 0 ? [] : this.resourceListResources;
    this.trackedResources = config.assetRules.length > 0 ? parseRuleResources(config.assetRules) : this.legacyResources;
    this.statusResources = config.assetRules.length > 0 ? this.trackedResources : this.resourceListResources;
    this.analysisPath = path.resolve(process.cwd(), config.analysisDir);
    this.logFilePath = path.join(this.analysisPath, 'orders-log.jsonl');
    this.stateFilePath = path.join(this.analysisPath, 'bot-state.json');
    this.checkIntervalMs = config.checkIntervalMinutes * 60 * 1000;
  }

  isRunning(): boolean {
    return this.running;
  }

  applyConfigUpdates(next: BotConfig) {
    this.config.minSellQuantity = next.minSellQuantity;
    this.config.minPrice = next.minPrice;
    this.config.rpcRequestsPerSecond = next.rpcRequestsPerSecond;
    this.config.rpcTxSendRateLimitPerSecond = next.rpcTxSendRateLimitPerSecond;
    this.config.useRpcLimiter = next.useRpcLimiter;
    this.config.chainStatusRefreshIntervalMinutes = next.chainStatusRefreshIntervalMinutes;
    this.config.checkIntervalMinutes = next.checkIntervalMinutes;
    this.config.relevantSellOrderPct = next.relevantSellOrderPct;
    this.config.relevantBuyOrderPct = next.relevantBuyOrderPct;
    this.config.resourceList = next.resourceList;
    this.config.analysisDir = next.analysisDir;
    this.config.assetRules = next.assetRules;

    this.resourceListResources = parseResources(this.config.resourceList);
    this.legacyResources = this.config.assetRules.length > 0 ? [] : this.resourceListResources;
    this.trackedResources = this.config.assetRules.length > 0 ? parseRuleResources(this.config.assetRules) : this.legacyResources;
    this.statusResources = this.config.assetRules.length > 0 ? this.trackedResources : this.resourceListResources;
    this.checkIntervalMs = this.config.checkIntervalMinutes * 60 * 1000;
    this.recordCacheReset('Apply settings');
    for (const [key, entry] of this.marketLeaderCache) this.diagnostics.evict('Market leaders', key, 'Apply settings', entry.expiresAt);
    this.passiveOpenOrdersCache.clear();
    this.marketLeaderCache.clear();
    const tracked = new Set(this.trackedResources.map((resource) => resource.mint.toBase58()));
    for (const mint of this.cycleCompetitors.keys()) {
      if (!tracked.has(mint)) this.cycleCompetitors.delete(mint);
    }
    this.walletBalanceCache.clear();
    this.solBalanceCache = null;
    this.invalidateStatusSnapshotCache('Apply settings');
  }

  private invalidateMarketLeaderCacheForMint(mint: string) {
    for (const quoteMint of [QUOTE_ATLAS_MINT, QUOTE_USDC_MINT]) {
      const key = getMarketLeaderCacheKey(mint, quoteMint);
      const previous = this.marketLeaderCache.get(key);
      if (previous) this.diagnostics.evict('Market leaders', key, 'Order change', previous.expiresAt);
      this.marketLeaderCache.delete(key);
    }
    this.invalidateStatusSnapshotCache('Order change');
  }

  private invalidateStatusSnapshotCache(reason = 'Manual cancel') {
    if (this.statusSnapshotCache) this.diagnostics.evict('Status', '', reason, this.statusSnapshotCache.expiresAt);
    this.statusSnapshotCache = null;
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }

    await this.ensureAnalysisFiles();
    this.state = await this.loadState();
    this.cycleCompetitors.clear();
    this.running = true;
    this.startedAt = new Date().toISOString();
    this.invalidateStatusSnapshotCache('Start');
    await this.appendLog({ event: 'START', message: `Bot started for wallet ${this.wallet.publicKey.toBase58()}` });

    this.logger.info(`GM Market Bot v${APP_VERSION} starting (pid ${process.pid}).`);
    this.logger.info(`Hot wallet: ${this.wallet.publicKey.toBase58()}`);

    if (this.config.assetRules.length > 0) {
      const assets = this.config.assetRules.map((rule) => `${rule.asset} [${rule.side}]`).join(', ');
      this.logger.info(
        `Monitoring ${assets} every ${this.config.checkIntervalMinutes} minutes using row-based asset rules.`,
      );
    } else {
      this.logger.info(
        `Monitoring ${this.legacyResources.map((r) => r.name).join(', ')} every ${this.config.checkIntervalMinutes} minutes. Minimum price ${this.config.minPrice} ATLAS. Minimum order size ${this.config.minSellQuantity}.`,
      );
    }

    await this.loop();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.cycleCompetitors.clear();
    this.invalidateStatusSnapshotCache('Stop');
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    await this.closeSharedLimiterMetrics();
  }

  private async closeSharedLimiterMetrics(): Promise<void> {
    const closeMetrics = (this.connection as CachedRpcConnection)[CLOSE_SHARED_LIMITER_METRICS];
    if (typeof closeMetrics !== 'function') return;
    try {
      await closeMetrics(Date.now() + LIMITER_METRICS_SHUTDOWN_MAX_MS);
    } catch (error) {
      this.logger.warn(`Shared limiter metrics shutdown failed (non-fatal): ${getErrorText(error)}`);
    }
  }

  async getStatusSnapshot(): Promise<BotStatusSnapshot> {
    if (this.statusSnapshotCache && Date.now() < this.statusSnapshotCache.expiresAt) {
      this.diagnostics.hit('Status');
      return this.statusSnapshotCache.snapshot;
    }

    return this.diagnostics.load('Status', '', () => this.collectStatusSnapshot());
  }

  private async collectStatusSnapshot(): Promise<BotStatusSnapshot> {
    const wallet = this.wallet.publicKey.toBase58();
    const refreshBalances = !this.running;

    const solBalance = await this.getSolBalance({ refresh: refreshBalances });
    const options = { refresh: refreshBalances, statusRead: statusBalanceReader(this.connection, this.wallet.publicKey) };
    const [atlasBalance, usdcBalance, inventory] = await Promise.all([
      this.getWalletBalanceForMint(QUOTE_ATLAS_MINT, 'ATLAS', options),
      this.getWalletBalanceForMint(QUOTE_USDC_MINT, 'USDC', options),
      Promise.all(this.trackedResources.map(async (resource) => ({
        asset: getResourceLabel(resource),
        mint: resource.mint.toBase58(),
        balance: await this.getWalletBalanceForMint(resource.mint, resource.name, options),
      }))),
    ]);

    const openOrders = await this.buildOpenOrdersSnapshot();
    const recentActivity = await this.readRecentActivity(this.startedAt);
    const ruleHealth = this.buildRuleHealthSnapshot(openOrders);

    const snapshot = {
      version: APP_VERSION,
      running: this.running,
      wallet,
      solBalance,
      atlasBalance,
      usdcBalance,
      startedAt: this.startedAt,
      lastCycleStartedAt: this.lastCycleStartedAt,
      lastCycleCompletedAt: this.lastCycleCompletedAt,
      lastCycleDurationMs: this.lastCycleDurationMs,
      trackedAssetCount: this.trackedResources.length,
      activeRuleCount: this.config.assetRules.length,
      openOrders,
      inventory,
      recentActivity,
      ruleHealth,
    };

    this.statusSnapshotCache = {
      expiresAt: Date.now() + this.config.chainStatusRefreshIntervalMinutes * 60_000,
      snapshot,
    };

    return snapshot;
  }

  async cancelActiveOrderForRule(asset: string, side: AssetRuleSide): Promise<CancelOrderResult> {
    const normalizedSide = parseAssetRuleSide(side, 'cancelOrder.side');
    const resource = parseResourceEntry(asset, 'cancelOrder.asset');
    const isStructure = STRUCTURE_MINTS.has(resource.mint.toBase58());
    const matchesRule = (order: Order) => order.orderType === getSideOrderType(normalizedSide) &&
      (!isStructure || isOrderForQuoteMint(order, getQuoteMintForResource(resource)));
    const cancelledIds = new Set<string>();

    try {
      const myOrdersRaw = await this.gm.getOpenOrdersForPlayerAndAsset(
        this.connection,
        this.wallet.publicKey,
        resource.mint,
        GM_PROGRAM_ID,
      );
      const myOrders = myOrdersRaw.filter(matchesRule);
      const activeOrder = sortOrdersForSide(normalizedSide, myOrders)[0];

      if (!activeOrder) {
        this.logger.info(`No active ${normalizedSide} order found for ${resource.name}.`);
        await this.appendLog({
          event: 'CANCEL_NO_ACTIVE_ORDER',
          side: normalizedSide,
          asset,
          resource: resource.name,
          mint: resource.mint.toBase58(),
        });
        return { ok: true, status: 'no_active_order', asset, side: normalizedSide };
      }

      const tx = await this.cancelOrder(activeOrder, resource, normalizedSide, cancelledIds);

      const refreshedOrdersRaw = await this.gm.getOpenOrdersForPlayerAndAsset(
        this.connection,
        this.wallet.publicKey,
        resource.mint,
        GM_PROGRAM_ID,
      );
      const refreshedOrders = refreshedOrdersRaw.filter(matchesRule);
      await this.detectFills(resource, normalizedSide, refreshedOrders, cancelledIds);

      this.logger.info(`Cancelled active ${normalizedSide} order for ${resource.name}: ${activeOrder.id}`);
      await this.appendLog({
        event: 'CANCEL_ACTIVE_ORDER',
        side: normalizedSide,
        asset,
        resource: resource.name,
        mint: resource.mint.toBase58(),
        orderId: activeOrder.id,
        tx,
      });

      return { ok: true, status: 'cancelled', asset, side: normalizedSide, orderId: activeOrder.id, tx };
    } catch (err) {
      const message = (err as Error).message;
      this.logger.error(`Failed to cancel active ${normalizedSide} order for ${resource.name}:`, err);
      await this.appendLog({
        event: 'CANCEL_FAILED',
        side: normalizedSide,
        asset,
        resource: resource.name,
        mint: resource.mint.toBase58(),
        message,
      });
      return { ok: false, status: 'error', asset, side: normalizedSide, message };
    } finally {
      // The renderer refreshes immediately after cancellation. Do not reuse a
      // snapshot containing the cancelled order or an already-absent order.
      this.invalidateStatusSnapshotCache();
    }
  }

  private async ensureAnalysisFiles() {
    await fs.mkdir(this.analysisPath, { recursive: true });

    try {
      await fs.access(this.logFilePath);
    } catch {
      await fs.writeFile(this.logFilePath, '', 'utf8');
    }

    try {
      await fs.access(this.stateFilePath);
    } catch {
      await fs.writeFile(this.stateFilePath, JSON.stringify({}, null, 2));
    }
  }

  private async loadState(): Promise<BotState> {
    try {
      const raw = await fs.readFile(this.stateFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      return normalizeLoadedState(parsed, this.trackedResources);
    } catch {
      if (this.trackedResources.length === 0) {
        return {};
      }

      const legacyKey = this.trackedResources[0].mint.toBase58();
      return {
        [legacyKey]: {
          buy: createEmptySideState(),
          sell: createEmptySideState(),
        },
      };
    }
  }

  private async saveState() {
    this.invalidateStatusSnapshotCache('Save state');
    await fs.writeFile(this.stateFilePath, JSON.stringify(this.state, null, 2));
  }

  private async appendLog(event: Record<string, unknown>) {
    this.invalidateStatusSnapshotCache('Log event');
    const payload = { timestamp: new Date().toISOString(), ...event };
    await fs.appendFile(this.logFilePath, JSON.stringify(payload) + '\n', 'utf8');
  }

  private async setLastWalletBalance(resource: ResourceConfig, side: AssetRuleSide, balance: number) {
    const mintKey = resource.mint.toBase58();
    const resourceState = ensureResourceState(this.state, mintKey);
    const sideState = getSideState(resourceState, side);
    sideState.lastWalletBalance = balance;
    await this.saveState();
  }

  private getLastWalletBalance(resource: ResourceConfig, side: AssetRuleSide): number | undefined {
    const mintKey = resource.mint.toBase58();
    const resourceState = ensureResourceState(this.state, mintKey);
    const sideState = getSideState(resourceState, side);
    return sideState.lastWalletBalance;
  }

  private async syncPostPlacementWalletBalance(resource: ResourceConfig, side: AssetRuleSide) {
    const quoteMint = getQuoteMintForResource(resource);
    const balanceMint = side === 'sell' ? resource.mint : quoteMint;
    const balanceName = side === 'sell' ? resource.name : getQuoteSymbolForMint(quoteMint);
    const balance = await this.getWalletBalanceForMint(balanceMint, balanceName, { refresh: true });
    await this.setLastWalletBalance(resource, side, balance);
    return balance;
  }

  private async getSolBalance(options?: { refresh?: boolean }): Promise<number> {
    if (!options?.refresh && this.solBalanceCache != null) {
      this.diagnostics.hit('SOL');
      return this.solBalanceCache;
    }

    try {
      const solLamports = await this.diagnostics.load('SOL', '', () => this.connection.getBalance(this.wallet.publicKey, 'confirmed'), options?.refresh);
      const solBalance = solLamports / 1e9;
      this.solBalanceCache = solBalance;
      return solBalance;
    } catch (err) {
      this.logger.warn('Failed to fetch SOL balance', err);
      return this.solBalanceCache ?? 0;
    }
  }

  private async getWalletBalanceForMint(
    mint: PublicKey,
    resourceName: string,
    options?: { refresh?: boolean; statusRead?: ReturnType<typeof statusBalanceReader> },
  ): Promise<number> {
    const mintKey = mint.toBase58();
    if (!options?.refresh && this.walletBalanceCache.has(mintKey)) {
      this.diagnostics.hit('Token balance');
      return this.walletBalanceCache.get(mintKey) ?? 0;
    }

    const ata = await getAssociatedTokenAddress(mint, this.wallet.publicKey);
    try {
      const balance = await this.diagnostics.load('Token balance', mintKey, () =>
        options?.statusRead
          ? options.statusRead(ata, mint, TOKEN_PROGRAM_ID)
          : this.connection.getTokenAccountBalance(ata), options?.refresh);
      const amount = Number(balance.value.amount ?? '0');
      const decimals = balance.value.decimals ?? 0;
      const normalized = amount / 10 ** decimals;
      this.walletBalanceCache.set(mintKey, normalized);
      return normalized;
    } catch (err) {
      const message = (err as Error).message ?? '';
      if (message.includes('could not find account')) {
        this.walletBalanceCache.set(mintKey, 0);
        return 0;
      }
      this.logger.warn(`Failed to fetch ${resourceName} balance`, err);
      return this.walletBalanceCache.get(mintKey) ?? 0;
    }
  }

  private async submitTransactionRateLimited(
    transaction: Transaction,
    extraSigners: Keypair[] = [],
  ): Promise<{ signature: string; blockhash: string; lastValidBlockHeight: number }> {
    const queued = enqueueSerializedTask(this.transactionSubmissionQueue, async () => {
      const waitMs = Math.max(0, this.nextTransactionSubmitAtMs - Date.now());
      if (waitMs > 0) {
        this.logger.info(`RPC tx rate limit: waiting ${waitMs}ms before next transaction submission.`);
        await sleep(waitMs);
      }

      const { blockhash, lastValidBlockHeight } = await this.connection.getLatestBlockhash('confirmed');
      transaction.recentBlockhash = blockhash;
      transaction.feePayer = this.wallet.publicKey;
      const signers = [...extraSigners, this.wallet];
      transaction.partialSign(...signers);

      try {
        const signature = await this.connection.sendRawTransaction(transaction.serialize());
        return { signature, blockhash, lastValidBlockHeight };
      } finally {
        clearConnectionLookupCache(this.connection, 'Submission');
        this.nextTransactionSubmitAtMs = Date.now() + 1000 / this.config.rpcTxSendRateLimitPerSecond;
      }
    });

    this.transactionSubmissionQueue = queued.nextTail;

    return await queued.result;
  }

  private async signAndSend(transaction: Transaction, extraSigners: Keypair[] = []): Promise<string> {
    const { signature, blockhash, lastValidBlockHeight } = await this.submitTransactionRateLimited(transaction, extraSigners);
    try {
      await this.connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, 'confirmed');
      return signature;
    } catch (error) {
      return await recoverExpiredTransactionSignature(this.connection, signature, error);
    }
  }

  private async cancelOrder(order: Order, resource: ResourceConfig, side: AssetRuleSide, cancelledIds: Set<string>): Promise<string> {
    const currency = isOrderForQuoteMint(order, QUOTE_USDC_MINT) ? 'USDC' : 'ATLAS';
    this.logger.info(`Cancelling ${side} order for ${resource.name} ${order.id} at ${order.uiPrice} ${currency}`);
    const { transaction, signers } = await this.gm.getCancelOrderTransaction(
      this.connection,
      new PublicKey(order.id),
      this.wallet.publicKey,
      GM_PROGRAM_ID,
    );
    const sig = await this.signAndSend(transaction, signers);

    confirmedAction();
    this.invalidateMarketLeaderCacheForMint(resource.mint.toBase58());
    cancelledIds.add(order.id);
    this.recentlyCancelledOrderIds.add(order.id);

    // A confirmed cancellation is terminal. Remove it from durable tracking
    // before replacement placement or later reconciliation can fail. This
    // prevents a restart from reclassifying the cancelled disappearance as a
    // full fill.
    removeTrackedOrder(this.state, resource.mint.toBase58(), side, order.id);
    await this.saveState();

    await this.appendLog({
      event: 'CANCEL',
      side,
      resource: resource.name,
      mint: resource.mint.toBase58(),
      orderId: order.id,
      tx: sig,
      price: order.uiPrice,
      remaining: order.orderQtyRemaining,
    });
    return sig;
  }

  private async placeOrder(
    resource: ResourceConfig,
    side: AssetRuleSide,
    targetPrice: number,
    quantity: number,
    cancelledIds: Set<string> = new Set<string>(),
    quoteMintOverride?: PublicKey,
  ) {
    const quoteMint = quoteMintOverride ?? getQuoteMintForResource(resource);
    const quoteSymbol = getQuoteSymbolForMint(quoteMint);
    this.logger.info(`Placing ${side} order for ${quantity} ${resource.name} @ ${targetPrice} ${quoteSymbol}`);
    const priceBn = await this.gm.getBnPriceForCurrency(this.connection, targetPrice, quoteMint, GM_PROGRAM_ID);
    const { transaction, signers } = await this.gm.getInitializeOrderTransaction(
      this.connection,
      this.wallet.publicKey,
      resource.mint,
      quoteMint,
      quantity,
      priceBn,
      GM_PROGRAM_ID,
      getSideOrderType(side),
    );

    const sig = await this.signAndSend(transaction, signers);

    confirmedAction();
    this.invalidateMarketLeaderCacheForMint(resource.mint.toBase58());

    await this.appendLog({
      event: 'PLACE',
      side,
      resource: resource.name,
      mint: resource.mint.toBase58(),
      tx: sig,
      price: targetPrice,
      quantity,
      currency: quoteSymbol,
    });

    const refreshedOrdersRaw = await this.gm.getOpenOrdersForPlayerAndAsset(
      this.connection,
      this.wallet.publicKey,
      resource.mint,
      GM_PROGRAM_ID,
    );

    const refreshedOrders = refreshedOrdersRaw.filter(
      (o) => o.orderType === getSideOrderType(side) && isOrderForQuoteMint(o, quoteMint),
    );

    await this.detectFills(resource, side, refreshedOrders, cancelledIds);
  }

  private async fillSellOrder(
    resource: ResourceConfig,
    sellOrder: Order,
    quantity: number,
    targetQuantity: number,
    quoteMint: PublicKey,
  ): Promise<string> {
    const quoteSymbol = getQuoteSymbolForMint(quoteMint);
    this.logger.info(
      `Filling sell order ${sellOrder.id} for ${quantity} ${resource.name} @ ${sellOrder.uiPrice} ${quoteSymbol}`,
    );
    const { transaction, signers } = await this.gm.getCreateExchangeTransaction(
      this.connection,
      sellOrder,
      this.wallet.publicKey,
      quantity,
      GM_PROGRAM_ID,
    );
    const sig = await this.signAndSend(transaction, signers);
    confirmedAction();
    const filled = this.cycleCompetitors.get(resource.mint.toBase58())?.find((order) => order.id === sellOrder.id);
    if (filled) filled.remaining = Math.max(0, filled.remaining - quantity);
    this.invalidateMarketLeaderCacheForMint(resource.mint.toBase58());
    for (const key of [resource.mint.toBase58(), quoteMint.toBase58()]) {
      if (this.walletBalanceCache.has(key)) this.diagnostics.evict('Token balance', key, 'Fill');
    }
    this.walletBalanceCache.delete(resource.mint.toBase58());
    this.walletBalanceCache.delete(quoteMint.toBase58());
    const fill = classifyImmediateBuyFill(targetQuantity, quantity);
    await this.appendLog({
      event: fill.event,
      side: 'buy',
      resource: resource.name,
      mint: resource.mint.toBase58(),
      orderId: sellOrder.id,
      tx: sig,
      price: sellOrder.uiPrice,
      quantity,
      remaining: fill.remaining,
      currency: quoteSymbol,
      message: fill.event === 'PARTIAL_FILL'
        ? `Filled external sell order +${quantity}. Remaining ${fill.remaining}/${targetQuantity}.`
        : `Filled external sell order (${quantity} @ ${sellOrder.uiPrice}).`,
    });
    return sig;
  }

  private async inspectOrderClosure(orderId: string): Promise<OrderClosureDisposition> {
    const orderAddress = new PublicKey(orderId);
    clearConnectionLookupCache(this.connection, 'Order closure');
    if (await this.connection.getAccountInfo(orderAddress, 'confirmed')) {
      return 'open';
    }

    // Both a full exchange and a cancellation close the order account. The
    // latest successful transaction touching that account is therefore the
    // authoritative way to distinguish those terminal outcomes.
    const signatures = await this.connection.getSignaturesForAddress(
      orderAddress,
      { limit: 1 },
      'confirmed',
    );
    const closingSignature = signatures[0];
    if (!closingSignature || closingSignature.err) {
      return 'unknown';
    }

    const transaction = await this.connection.getTransaction(closingSignature.signature, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0,
    });
    return classifyOrderClosureFromTransactionLogs(transaction?.meta?.logMessages);
  }

  private async detectFills(
    resource: ResourceConfig,
    side: AssetRuleSide,
    currentOrders: Order[],
    cancelledIds: Set<string>,
  ) {
    const mintKey = resource.mint.toBase58();
    const resourceState = ensureResourceState(this.state, mintKey);
    const sideState = getSideState(resourceState, side);
    const currentIds = new Set(currentOrders.map((order) => order.id));
    const suppressedOrderIds = new Set([...cancelledIds, ...this.recentlyCancelledOrderIds]);
    const fillCandidates = classifyOrderFillEvents(sideState.openOrders, currentOrders, suppressedOrderIds);
    let fillEvents = fillCandidates;
    let stillOpenOrderIds = new Set<string>();
    let cancelledOrderIds = new Set<string>();
    let verificationFailedOrderIds = new Set<string>();

    if (fillCandidates.some((candidate) => candidate.kind === 'full')) {
      ({
        events: fillEvents,
        stillOpenOrderIds,
        cancelledOrderIds,
        verificationFailedOrderIds,
      } = await confirmOrderFillEvents(
        fillCandidates,
        async (orderId) => await this.inspectOrderClosure(orderId),
      ));
    }

    for (const orderId of verificationFailedOrderIds) {
      this.logger.warn(`Could not classify how missing ${side} order ${orderId} closed; retaining it without recording a fill.`);
    }

    for (const orderId of cancelledOrderIds) {
      this.logger.info(`Missing ${side} order ${orderId} was closed by cancellation; no fill recorded.`);
    }

    for (const fill of fillEvents) {
      const { orderId, meta } = fill;
      if (fill.kind === 'partial') {
        await this.appendLog({
          event: 'PARTIAL_FILL',
          side,
          resource: resource.name,
          mint: resource.mint.toBase58(),
          orderId,
          price: meta.price,
          quantity: meta.quantity,
          filledDelta: fill.filledDelta,
          remaining: fill.remaining,
          message: `Filled +${fill.filledDelta}. Remaining ${fill.remaining}/${meta.quantity ?? meta.remaining}`,
        });
      } else {
        await this.appendLog({
          event: 'FILLED',
          side,
          resource: resource.name,
          mint: resource.mint.toBase58(),
          orderId,
          price: meta.price,
          quantity: meta.quantity,
          remaining: 0,
          message: `Order fully filled (${meta.quantity ?? meta.remaining}/${meta.quantity ?? meta.remaining}).`,
        });
      }
    }

    const nextSideState: ResourceSideOrderState = {
      openOrders: {},
      lastWalletBalance: sideState.lastWalletBalance,
    };

    const now = new Date().toISOString();

    for (const order of currentOrders) {
      nextSideState.openOrders[order.id] = getOrderSnapshot(order, now);
    }

    for (const orderId of stillOpenOrderIds) {
      const previous = sideState.openOrders[orderId];
      if (previous && !nextSideState.openOrders[orderId]) {
        nextSideState.openOrders[orderId] = previous;
      }
    }

    if (side === 'buy') {
      resourceState.buy = nextSideState;
    } else {
      resourceState.sell = nextSideState;
    }

    this.state[mintKey] = resourceState;
    await this.saveState();

    for (const orderId of Object.keys(sideState.openOrders)) {
      if (!currentIds.has(orderId)) {
        this.recentlyCancelledOrderIds.delete(orderId);
      }
    }
  }

  private getTargetSellPrice(
    allSellOrders: Order[],
    minPrice: number,
    minRelevantQuantity: number,
    options?: SellPriceOptions,
  ): number {
    return calculateTargetSellPrice(
      allSellOrders,
      this.wallet.publicKey.toBase58(),
      minPrice,
      minRelevantQuantity,
      options,
    );
  }

  private getTargetBuyPrice(
    allBuyOrders: Order[],
    maxBuyPrice: number,
    minRelevantQuantity: number,
    options?: BuyPriceOptions,
  ): number {
    return calculateTargetBuyPrice(
      allBuyOrders,
      this.wallet.publicKey.toBase58(),
      maxBuyPrice,
      minRelevantQuantity,
      options,
    );
  }

  private async readMarketOrderSnapshot(resource: ResourceConfig): Promise<MarketOrderSnapshot> {
    const mint = resource.mint.toBase58();
    try {
      const [allOrdersRaw, myOrdersRaw] = await Promise.all([
        this.gm.getOpenOrdersForAsset(this.connection, resource.mint, GM_PROGRAM_ID),
        this.gm.getOpenOrdersForPlayerAndAsset(this.connection, this.wallet.publicKey, resource.mint, GM_PROGRAM_ID),
      ]);
      if (this.running) {
        const owner = this.wallet.publicKey.toBase58();
        const ownIds = new Set(myOrdersRaw.map((order) => order.id));
        this.cycleCompetitors.set(mint, allOrdersRaw
          .filter((order) => order.owner !== owner && !ownIds.has(order.id))
          .map((order) => ({
            id: order.id, currencyMint: order.currencyMint, orderType: order.orderType,
            uiPrice: order.uiPrice, remaining: getOrderBookQuantity(order),
          })));
      }
      return { allOrdersRaw, myOrdersRaw };
    } catch (err) {
      this.cycleCompetitors.delete(mint);
      throw err;
    } finally {
      this.invalidateStatusSnapshotCache('Order book refresh');
    }
  }

  private async processSellRule(
    resource: ResourceConfig,
    minSellQuantity: number,
    minPrice: number,
    quoteMintOverride?: PublicKey,
    marketOrderSnapshot?: MarketOrderSnapshot,
    limit?: number | null,
    outbidOptions?: SellPriceOptions,
    rule?: AssetRuleConfig,
  ) {
    this.logger.info(`[${new Date().toISOString()}] Checking ${resource.name} sell market...`);
    const cancelledIds = new Set<string>();
    const { allOrdersRaw, myOrdersRaw } = marketOrderSnapshot ?? (await this.readMarketOrderSnapshot(resource));

    const quoteMint = quoteMintOverride ?? getQuoteMintForResource(resource);
    const allOrders = allOrdersRaw.filter((o) => o.orderType === OrderSide.Sell && isOrderForQuoteMint(o, quoteMint));
    const myOrders = myOrdersRaw.filter((o) => o.orderType === OrderSide.Sell && isOrderForQuoteMint(o, quoteMint));
    const staleQuoteOrders = myOrdersRaw.filter((o) => o.orderType === OrderSide.Sell && !isOrderForQuoteMint(o, quoteMint));

    for (const staleOrder of staleQuoteOrders) {
      await this.cancelOrder(staleOrder, resource, 'sell', cancelledIds);
    }

    await this.detectFills(resource, 'sell', myOrders, cancelledIds);

    const executionPolicy = rule ? getRuleExecutionPolicy(rule, myOrders) : null;
    if (executionPolicy && !executionPolicy.shouldPlaceOrder) {
      const orderIdsToCancel = new Set(executionPolicy.cancelOrderIds);
      for (const order of myOrders.filter((candidate) => orderIdsToCancel.has(candidate.id))) {
        await this.cancelOrder(order, resource, 'sell', cancelledIds);
      }
      this.logger.info(`${resource.name} sell rule is disabled. Existing sell orders cancelled; no new order will be placed.`);
      return;
    }

    const walletBalance = await this.getWalletBalanceForMint(resource.mint, resource.name);
    const relevantSellQuantity = getRelevantOrderThreshold(minSellQuantity, this.config.relevantSellOrderPct);
    const currency = getQuoteSymbolForMint(quoteMint);
    const targetPrice = this.getTargetSellPrice(allOrders, minPrice, relevantSellQuantity, { ...outbidOptions, currency });

    this.logger.info(`${resource.name} balance: ${walletBalance}`);

    const sortedMyOrders = [...myOrders].sort((a, b) => a.uiPrice - b.uiPrice);
    const activeOrder = sortedMyOrders[0];
    for (let i = 1; i < sortedMyOrders.length; i++) {
      await this.cancelOrder(sortedMyOrders[i], resource, 'sell', cancelledIds);
    }

    if (!activeOrder) {
      if (walletBalance < minSellQuantity) {
        this.logger.info(`Insufficient ${resource.name} to place a new sell order. Skipping.`);
        await this.appendLog({
          event: 'SKIP_NO_INVENTORY',
          side: 'sell',
          resource: resource.name,
          mint: resource.mint.toBase58(),
          balance: walletBalance,
          minSellQuantity,
        });
        return;
      }

      const availableToSell = Math.floor(walletBalance);
      const quantityToSell = Math.min(availableToSell, limit ?? availableToSell);
      if (quantityToSell < minSellQuantity) {
        this.logger.info(
          `Available ${resource.name} sell quantity after limit is ${quantityToSell}, below minimum ${minSellQuantity}. Skipping.`,
        );
        return;
      }
      this.logger.info(`Planning to sell ${quantityToSell} ${resource.name} this cycle.`);
      await this.placeOrder(resource, 'sell', targetPrice, quantityToSell, cancelledIds, quoteMint);
      const postPlacementBalance = await this.syncPostPlacementWalletBalance(resource, 'sell');
      this.logger.info(`Stored sell wallet baseline for ${resource.name}: ${postPlacementBalance}`);
      return;
    }

    const activeQuantity = getOrderRemainingQuantity(activeOrder);
    const freeWalletQuantity = Math.max(0, Math.floor(walletBalance));
    const remainingSellAllowance = Math.max(0, (limit ?? Number.POSITIVE_INFINITY) - activeQuantity);
    const addableWalletQuantity = Math.min(freeWalletQuantity, remainingSellAllowance);
    const canTopUpToSellLimit =
      typeof limit === 'number' &&
      remainingSellAllowance > 0 &&
      freeWalletQuantity >= remainingSellAllowance;
    const shouldResizeForWallet = addableWalletQuantity >= minSellQuantity || canTopUpToSellLimit;
    const shouldResizeForLimit = typeof limit === 'number' && activeQuantity > limit;
    const shouldReplaceForPrice = comparePrices(activeOrder.uiPrice, targetPrice, currency) !== 0;

    if (shouldResizeForWallet || shouldResizeForLimit || shouldReplaceForPrice) {
      const nextQuantity = shouldResizeForLimit
        ? limit ?? activeQuantity
        : shouldResizeForWallet
          ? activeQuantity + addableWalletQuantity
          : activeQuantity;

      if (shouldResizeForLimit) {
        this.logger.info(
          `Sell limit for ${resource.name} is ${limit}. Resizing order from ${activeQuantity} to ${nextQuantity}.`,
        );
      } else if (shouldResizeForWallet) {
        this.logger.info(
          canTopUpToSellLimit
            ? `Sell free wallet balance for ${resource.name} is ${freeWalletQuantity}. Topping up order from ${activeQuantity} to sell limit ${nextQuantity}.`
            : `Sell free wallet balance for ${resource.name} is ${freeWalletQuantity}. Resizing order from ${activeQuantity} to ${nextQuantity}.`,
        );
      } else {
        this.logger.info(
          `Sell price moved for ${resource.name}. Replacing order at ${targetPrice} while keeping quantity ${activeQuantity}.`,
        );
      }

      await this.cancelOrder(activeOrder, resource, 'sell', cancelledIds);
      await this.placeOrder(resource, 'sell', targetPrice, nextQuantity, cancelledIds, quoteMint);
      const postPlacementBalance = await this.syncPostPlacementWalletBalance(resource, 'sell');
      this.logger.info(`Stored sell wallet baseline for ${resource.name}: ${postPlacementBalance}`);
      return;
    }

    this.logger.info(
      `Sell order ${activeOrder.id} already at target price (${activeOrder.uiPrice}) and free wallet balance (${freeWalletQuantity}) is below threshold or limit. Nothing to do.`,
    );
  }

  private async processBuyRule(
    rule: AssetRuleConfig,
    index: number,
    resource: ResourceConfig,
    quoteMintOverride?: PublicKey,
    marketOrderSnapshot?: MarketOrderSnapshot,
    outbidOptions?: BuyPriceOptions,
  ) {
    this.logger.info(`[${new Date().toISOString()}] Checking ${resource.name} buy market...`);
    const cancelledIds = new Set<string>();
    const { allOrdersRaw, myOrdersRaw } = marketOrderSnapshot ?? (await this.readMarketOrderSnapshot(resource));

    const quoteMint = quoteMintOverride ?? getQuoteMintForResource(resource);
    const quoteSymbol = getQuoteSymbolForMint(quoteMint);
    const allOrders = allOrdersRaw.filter((o) => o.orderType === OrderSide.Buy && isOrderForQuoteMint(o, quoteMint));
    const allSellOrders = allOrdersRaw.filter((o) => o.orderType === OrderSide.Sell && isOrderForQuoteMint(o, quoteMint));
    const myOrders = myOrdersRaw.filter((o) => o.orderType === OrderSide.Buy && isOrderForQuoteMint(o, quoteMint));
    const staleQuoteOrders = myOrdersRaw.filter((o) => o.orderType === OrderSide.Buy && !isOrderForQuoteMint(o, quoteMint));

    for (const staleOrder of staleQuoteOrders) {
      await this.cancelOrder(staleOrder, resource, 'buy', cancelledIds);
    }

    await this.detectFills(resource, 'buy', myOrders, cancelledIds);

    const executionPolicy = getRuleExecutionPolicy(rule, myOrders);
    if (!executionPolicy.shouldPlaceOrder) {
      const orderIdsToCancel = new Set(executionPolicy.cancelOrderIds);
      for (const order of myOrders.filter((candidate) => orderIdsToCancel.has(candidate.id))) {
        await this.cancelOrder(order, resource, 'buy', cancelledIds);
      }
      this.logger.info(`${resource.name} buy rule is disabled. Existing buy orders cancelled; no new order will be placed.`);
      return;
    }

    const maxBuyQuantity = rule.quantity;
    const maxBuyPrice = rule.price;
    const inventoryBalance = await this.getWalletBalanceForMint(resource.mint, resource.name, { refresh: true });
    const remainingBuyAllowance = Math.max(0, Math.floor((rule.limit ?? Number.POSITIVE_INFINITY) - inventoryBalance));
    const targetQuantity = Math.min(maxBuyQuantity, remainingBuyAllowance);
    const relevantBuyQuantity = getRelevantOrderThreshold(Math.max(1, targetQuantity), this.config.relevantBuyOrderPct);
    const competitiveBuyPrice =
      targetQuantity > 0
        ? this.getTargetBuyPrice(
            allOrders,
            maxBuyPrice,
            relevantBuyQuantity,
            { ...(outbidOptions ?? {}), minPrice: rule.minPrice, currency: quoteSymbol },
          )
        : maxBuyPrice;
    const immediateSellOrder = findImmediateBuyOrder(
      allSellOrders,
      this.wallet.publicKey.toBase58(),
      competitiveBuyPrice,
      maxBuyPrice,
      quoteSymbol,
    );
    const targetPrice = immediateSellOrder?.uiPrice ?? competitiveBuyPrice;

    if (immediateSellOrder) {
      this.logger.info(
        `${resource.name} has an external sell at ${immediateSellOrder.uiPrice} ${quoteSymbol}, no higher than the next competitive bid ${competitiveBuyPrice}. Taking the sell instead of raising the bid.`,
      );
    }

    const sortedMyOrders = [...myOrders].sort((a, b) => b.uiPrice - a.uiPrice);
    const activeOrder = sortedMyOrders[0];
    for (let i = 1; i < sortedMyOrders.length; i++) {
      await this.cancelOrder(sortedMyOrders[i], resource, 'buy', cancelledIds);
    }

    const quoteBalance = await this.getWalletBalanceForMint(quoteMint, quoteSymbol);
    this.logger.info(`${quoteSymbol} balance: ${quoteBalance}`);
    this.logger.info(`${resource.name} inventory balance: ${inventoryBalance}`);
    this.logger.info(
      `Planning to buy up to ${targetQuantity} ${resource.name} at max ${maxBuyPrice} ${quoteSymbol} (target ${targetPrice}).`,
    );

    if (immediateSellOrder && targetQuantity > 0) {
      const fillQuantity = Math.min(targetQuantity, getOrderBookQuantity(immediateSellOrder));
      const releasableQuote = myOrders.reduce(
        (total, order) => total + order.uiPrice * getOrderRemainingQuantity(order),
        0,
      );
      const requiredQuote = fillQuantity * immediateSellOrder.uiPrice;
      if (quoteBalance + releasableQuote < requiredQuote) {
        this.logger.info(
          `Insufficient ${quoteSymbol} to fill sell order ${immediateSellOrder.id} for ${fillQuantity} ${resource.name} @ ${immediateSellOrder.uiPrice}. Skipping.`,
        );
        return;
      }
      for (const order of myOrders) {
        await this.cancelOrder(order, resource, 'buy', cancelledIds);
      }
      await this.fillSellOrder(resource, immediateSellOrder, fillQuantity, targetQuantity, quoteMint);
      return;
    }

    if (!activeOrder) {
      if (targetQuantity <= 0) {
        this.logger.info(
          `Buy limit reached for ${resource.name}. Inventory ${inventoryBalance} is at or above limit ${rule.limit}. Skipping.`,
        );
        return;
      }

      const requiredQuote = targetQuantity * targetPrice;
      if (quoteBalance < requiredQuote) {
        this.logger.info(
          `Insufficient ${quoteSymbol} to place buy order for ${targetQuantity} ${resource.name} @ ${targetPrice}. Skipping.`,
        );
        await this.appendLog({
          event: 'SKIP_NO_FUNDS',
          side: 'buy',
          ruleIndex: index,
          asset: rule.asset,
          resource: resource.name,
          mint: resource.mint.toBase58(),
          quoteCurrency: quoteSymbol,
          quoteBalance,
          requiredQuote,
          quantity: targetQuantity,
          price: targetPrice,
        });
        return;
      }

      await this.placeOrder(resource, 'buy', targetPrice, targetQuantity, cancelledIds, quoteMint);
      return;
    }

    const activeQuantity = getOrderRemainingQuantity(activeOrder);
    const priceDelta = comparePrices(activeOrder.uiPrice, targetPrice, quoteSymbol);
    const quantityChanged = activeQuantity !== targetQuantity;

    if (targetQuantity <= 0) {
      this.logger.info(
        `Buy limit reached for ${resource.name}. Cancelling active buy order ${activeOrder.id} with remaining quantity ${activeQuantity}.`,
      );
      await this.cancelOrder(activeOrder, resource, 'buy', cancelledIds);
      return;
    }

    if (!quantityChanged && priceDelta === 0) {
      this.logger.info(
        `Buy order ${activeOrder.id} already at target price (${activeOrder.uiPrice}) and quantity (${activeQuantity}). Nothing to do.`,
      );
      return;
    }

    const releasableQuoteFromActiveOrder = activeOrder.uiPrice * activeQuantity;
    const quoteAvailableAfterCancel = quoteBalance + releasableQuoteFromActiveOrder;
    const requiredQuote = targetQuantity * targetPrice;

    if (quoteAvailableAfterCancel < requiredQuote) {
      this.logger.info(
        `Insufficient ${quoteSymbol} to replace buy order for ${targetQuantity} ${resource.name} @ ${targetPrice}. Skipping.`,
      );
      await this.appendLog({
        event: 'SKIP_NO_FUNDS',
        side: 'buy',
        ruleIndex: index,
        asset: rule.asset,
        resource: resource.name,
        mint: resource.mint.toBase58(),
        quoteCurrency: quoteSymbol,
        quoteBalance,
        releasableQuoteFromActiveOrder,
        quoteAvailableAfterCancel,
        requiredQuote,
        quantity: targetQuantity,
        price: targetPrice,
      });
      return;
    }

    if (quantityChanged) {
      this.logger.info(
        `Buy target quantity changed for ${resource.name}. Replacing order from ${activeQuantity} to ${targetQuantity} at ${targetPrice}.`,
      );
    } else {
      this.logger.info(
        `Buy price moved for ${resource.name}. Replacing order at ${targetPrice} while keeping quantity ${activeQuantity}.`,
      );
    }

    await this.cancelOrder(activeOrder, resource, 'buy', cancelledIds);
    await this.placeOrder(resource, 'buy', targetPrice, targetQuantity, cancelledIds, quoteMint);
  }

  private async processBuyRules(
    rules: Array<{ index: number; rule: AssetRuleConfig }>,
    resource: ResourceConfig,
    quoteMintOverride?: PublicKey,
    marketOrderSnapshot?: MarketOrderSnapshot,
    outbidOptions?: BuyPriceOptions,
  ) {
    this.logger.info(`[${new Date().toISOString()}] Checking ${resource.name} buy market for ${rules.length} rules...`);
    const cancelledIds = new Set<string>();
    const { allOrdersRaw, myOrdersRaw } = marketOrderSnapshot ?? (await this.readMarketOrderSnapshot(resource));

    const quoteMint = quoteMintOverride ?? getQuoteMintForResource(resource);
    const quoteSymbol = getQuoteSymbolForMint(quoteMint);
    const isShipMarket = quoteMint.equals(QUOTE_USDC_MINT) &&
      rules[0]?.rule.group !== 'structures' && !STRUCTURE_MINTS.has(resource.mint.toBase58());
    const allOrders = allOrdersRaw.filter((o) => o.orderType === OrderSide.Buy && isOrderForQuoteMint(o, quoteMint));
    const allSellOrders = allOrdersRaw.filter((o) => o.orderType === OrderSide.Sell && isOrderForQuoteMint(o, quoteMint));
    const myOrders = myOrdersRaw.filter((o) => o.orderType === OrderSide.Buy && isOrderForQuoteMint(o, quoteMint));
    const staleQuoteOrders = myOrdersRaw.filter((o) => o.orderType === OrderSide.Buy && !isOrderForQuoteMint(o, quoteMint));

    for (const staleOrder of staleQuoteOrders) {
      await this.cancelOrder(staleOrder, resource, 'buy', cancelledIds);
    }

    await this.detectFills(resource, 'buy', myOrders, cancelledIds);

    const inventoryBalance = await this.getWalletBalanceForMint(resource.mint, resource.name, { refresh: true });
    const desiredOrders: DesiredBuyOrder[] = [];

    for (const { index, rule } of rules) {
      const maxBuyQuantity = rule.quantity;
      const minBuyQuantity = rule.minQuantity;
      const maxBuyPrice = rule.price;
      const remainingBuyAllowance = Math.max(0, Math.floor((rule.limit ?? Number.POSITIVE_INFINITY) - inventoryBalance));
      const possibleTargetQuantity = Math.min(maxBuyQuantity, remainingBuyAllowance);
      const targetQuantity = rule.enabled && possibleTargetQuantity >= minBuyQuantity ? possibleTargetQuantity : 0;
      const relevantBuyQuantity = getRelevantOrderThreshold(Math.max(1, targetQuantity), this.config.relevantBuyOrderPct);
      const competitiveBuyPrice =
        targetQuantity > 0
          ? this.getTargetBuyPrice(
              allOrders,
              maxBuyPrice,
              relevantBuyQuantity,
              { ...(outbidOptions ?? (isShipMarket ? { outbidPct: SHIP_BUY_OUTBID_PCT } : {})), minPrice: rule.minPrice, currency: quoteSymbol },
            )
          : maxBuyPrice;
      const immediateSellOrder = findImmediateBuyOrder(
        allSellOrders,
        this.wallet.publicKey.toBase58(),
        competitiveBuyPrice,
        maxBuyPrice,
        quoteSymbol,
      );
      const targetPrice = immediateSellOrder?.uiPrice ?? competitiveBuyPrice;

      if (immediateSellOrder) {
        this.logger.info(
          `${resource.name} rule ${index} has an external sell at ${immediateSellOrder.uiPrice} ${quoteSymbol}, no higher than the next competitive bid ${competitiveBuyPrice}. Taking the sell instead of raising the bid.`,
        );
      }

      desiredOrders.push({
        rule,
        ruleIndex: index,
        targetPrice,
        targetQuantity,
        maxBuyPrice,
        quoteSymbol,
        immediateSellOrder,
      });
    }

    const activeOrders = [...myOrders].sort((a, b) => {
      const priceCompare = comparePrices(b.uiPrice, a.uiPrice, quoteSymbol);
      if (priceCompare !== 0) {
        return priceCompare;
      }
      return a.id.localeCompare(b.id);
    });
    const matchedOrderIds = new Set<string>();
    const matches = new Map<number, Order>();

    const findBestMatch = (desired: DesiredBuyOrder): Order | undefined => {
      const candidates = activeOrders.filter((order) => !matchedOrderIds.has(order.id));
      if (candidates.length === 0) {
        return undefined;
      }

      const exactMatch = candidates.find(
        (order) =>
          comparePrices(order.uiPrice, desired.targetPrice, quoteSymbol) === 0 &&
          getOrderRemainingQuantity(order) === desired.targetQuantity,
      );
      if (exactMatch) {
        return exactMatch;
      }

      return candidates.sort((a, b) => {
        const aPriceDelta = Math.abs(comparePrices(a.uiPrice, desired.targetPrice, quoteSymbol));
        const bPriceDelta = Math.abs(comparePrices(b.uiPrice, desired.targetPrice, quoteSymbol));
        if (aPriceDelta !== bPriceDelta) {
          return aPriceDelta - bPriceDelta;
        }
        return Math.abs(getOrderRemainingQuantity(a) - desired.targetQuantity) -
          Math.abs(getOrderRemainingQuantity(b) - desired.targetQuantity);
      })[0];
    };

    for (const desired of desiredOrders) {
      if (desired.targetQuantity <= 0) {
        continue;
      }
      const match = findBestMatch(desired);
      if (match) {
        matchedOrderIds.add(match.id);
        matches.set(desired.ruleIndex, match);
      }
    }

    let quoteBalance = await this.getWalletBalanceForMint(quoteMint, quoteSymbol);
    this.logger.info(`${quoteSymbol} balance: ${quoteBalance}`);
    this.logger.info(`${resource.name} inventory balance: ${inventoryBalance}`);
    this.logger.info(`Planning ${desiredOrders.length} buy order(s) for ${resource.name}.`);

    const immediateDesired = desiredOrders.find(
      (desired) => desired.targetQuantity > 0 && desired.immediateSellOrder,
    );
    if (immediateDesired?.immediateSellOrder) {
      const fillQuantity = Math.min(
        immediateDesired.targetQuantity,
        getOrderBookQuantity(immediateDesired.immediateSellOrder),
      );
      const releasableQuote = activeOrders.reduce(
        (total, order) => total + order.uiPrice * getOrderRemainingQuantity(order),
        0,
      );
      const requiredQuote = fillQuantity * immediateDesired.immediateSellOrder.uiPrice;
      if (quoteBalance + releasableQuote < requiredQuote) {
        this.logger.info(
          `Insufficient ${quoteSymbol} to fill sell order ${immediateDesired.immediateSellOrder.id} for ${fillQuantity} ${resource.name} @ ${immediateDesired.immediateSellOrder.uiPrice}. Skipping.`,
        );
        return;
      }
      for (const order of activeOrders) {
        await this.cancelOrder(order, resource, 'buy', cancelledIds);
      }
      await this.fillSellOrder(
        resource,
        immediateDesired.immediateSellOrder,
        fillQuantity,
        immediateDesired.targetQuantity,
        quoteMint,
      );
      return;
    }

    for (const order of activeOrders) {
      if (matchedOrderIds.has(order.id)) {
        continue;
      }

      this.logger.info(`Cancelling extra buy order ${order.id} for ${resource.name}.`);
      await this.cancelOrder(order, resource, 'buy', cancelledIds);
      quoteBalance += order.uiPrice * getOrderRemainingQuantity(order);
    }

    for (const desired of desiredOrders) {
      const activeOrder = matches.get(desired.ruleIndex);

      if (desired.targetQuantity <= 0) {
        this.logger.info(
          `Buy limit reached for ${resource.name} rule ${desired.ruleIndex}. Inventory ${inventoryBalance} is at or above limit ${desired.rule.limit}.`,
        );
        if (activeOrder) {
          await this.cancelOrder(activeOrder, resource, 'buy', cancelledIds);
          quoteBalance += activeOrder.uiPrice * getOrderRemainingQuantity(activeOrder);
        }
        continue;
      }

      this.logger.info(
        `Rule ${desired.ruleIndex}: buy up to ${desired.targetQuantity} ${resource.name} at max ${desired.maxBuyPrice} ${quoteSymbol} (target ${desired.targetPrice}).`,
      );

      const activeQuantity = activeOrder ? getOrderRemainingQuantity(activeOrder) : 0;
      const priceDelta = activeOrder ? Math.abs(comparePrices(activeOrder.uiPrice, desired.targetPrice, quoteSymbol)) : Number.POSITIVE_INFINITY;
      const quantityChanged = activeQuantity !== desired.targetQuantity;

      if (activeOrder && !quantityChanged && priceDelta === 0) {
        this.logger.info(
          `Buy order ${activeOrder.id} already matches rule ${desired.ruleIndex} at ${activeOrder.uiPrice} and quantity ${activeQuantity}.`,
        );
        continue;
      }

      const releasableQuoteFromActiveOrder = activeOrder ? activeOrder.uiPrice * activeQuantity : 0;
      const requiredQuote = desired.targetQuantity * desired.targetPrice;
      const quoteAvailableAfterCancel = quoteBalance + releasableQuoteFromActiveOrder;

      if (quoteAvailableAfterCancel < requiredQuote) {
        this.logger.info(
          `Insufficient ${quoteSymbol} to place buy order for rule ${desired.ruleIndex}: ` +
            `${desired.targetQuantity} ${resource.name} @ ${desired.targetPrice}. Skipping.`,
        );
        await this.appendLog({
          event: 'SKIP_NO_FUNDS',
          side: 'buy',
          ruleIndex: desired.ruleIndex,
          asset: desired.rule.asset,
          resource: resource.name,
          mint: resource.mint.toBase58(),
          quoteCurrency: quoteSymbol,
          quoteBalance,
          releasableQuoteFromActiveOrder,
          quoteAvailableAfterCancel,
          requiredQuote,
          quantity: desired.targetQuantity,
          price: desired.targetPrice,
        });
        continue;
      }

      if (activeOrder) {
        this.logger.info(
          `Replacing buy order ${activeOrder.id} for rule ${desired.ruleIndex} with ` +
            `${desired.targetQuantity} ${resource.name} @ ${desired.targetPrice}.`,
        );
        await this.cancelOrder(activeOrder, resource, 'buy', cancelledIds);
        quoteBalance += releasableQuoteFromActiveOrder;
      }

      await this.placeOrder(resource, 'buy', desired.targetPrice, desired.targetQuantity, cancelledIds, quoteMint);
      quoteBalance -= requiredQuote;
    }
  }

  private async processLegacyResource(resource: ResourceConfig) {
    await this.processSellRule(resource, this.config.minSellQuantity, this.config.minPrice);
  }

  async processAssetRuleGroup(group: GroupedAssetRules) {
    const key = normalizeAssetKey(group.asset);
    const queued = enqueueKeyedSerializedTask(
      this.assetRuleGroupQueues,
      key,
      () => assetRun(group.asset, () => this.processAssetRuleGroupUnlocked(group)),
    );
    return await queued.result;
  }

  private async processAssetRuleGroupUnlocked(group: GroupedAssetRules) {
    const asset = group.asset;
    const rules = group.rules;

    let resource: ResourceConfig;
    try {
      resource = resolveResourceForRule(rules[0].rule);
    } catch (err) {
      this.logger.error(`Cycle failed for asset ${asset}:`, err);
      await this.appendLog({
        event: 'ERROR',
        asset,
        message: (err as Error).message,
      });
      return;
    }

    const sellRules = rules.filter((item) => item.rule.side === 'sell');
    const buyRules = rules.filter((item) => item.rule.side === 'buy');
    const quoteMint = getQuoteMintForRule(rules[0].rule, resource);
    const outbidOptions =
      group.group === 'ships' || group.group === 'ship-parts'
        ? { outbidPct: SHIP_BUY_OUTBID_PCT }
        : group.group === 'crew-packs'
          ? { outbidPct: CREW_PACK_OUTBID_PCT, wholeUnit: true }
          : undefined;
    const hasRunnableSellRule = sellRules.length === 1;
    const hasRunnableBuyRule = buyRules.length > 0;
    const marketOrderSnapshot =
      hasRunnableSellRule || hasRunnableBuyRule ? await this.readMarketOrderSnapshot(resource) : undefined;

    if (marketOrderSnapshot) {
      const mintKey = resource.mint.toBase58();
      if (sellRules.length === 0) {
        reconcileUnconfiguredOrderSide(
          this.state,
          mintKey,
          'sell',
          marketOrderSnapshot.myOrdersRaw.filter(
            (order) => order.orderType === OrderSide.Sell && isOrderForQuoteMint(order, quoteMint),
          ),
        );
      }
      if (buyRules.length === 0) {
        reconcileUnconfiguredOrderSide(
          this.state,
          mintKey,
          'buy',
          marketOrderSnapshot.myOrdersRaw.filter(
            (order) => order.orderType === OrderSide.Buy && isOrderForQuoteMint(order, quoteMint),
          ),
        );
      }
    }

    if (sellRules.length > 1) {
      const ruleIndexes = sellRules.map((item) => item.index);
      const message = `Duplicate sell rules for ${resource.name}, skipping sell side`;
      this.logger.error(message);
      await this.appendLog({
        event: 'SKIP_DUPLICATE_SELL_RULES',
        asset,
        resource: resource.name,
        mint: resource.mint.toBase58(),
        ruleIndexes,
      });
    } else if (sellRules.length === 1) {
      const sellRule = sellRules[0];
      await this.processSellRule(
        resource,
        sellRule.rule.quantity,
        sellRule.rule.price,
        quoteMint,
        marketOrderSnapshot,
        sellRule.rule.limit,
        { ...(outbidOptions ?? {}), maxPrice: sellRule.rule.maxPrice },
        sellRule.rule,
      );
    }

    if (buyRules.length > 1) {
      await this.processBuyRules(buyRules, resource, quoteMint, marketOrderSnapshot, outbidOptions);
    } else if (buyRules.length === 1) {
      const buyRule = buyRules[0];
      await this.processBuyRule(buyRule.rule, buyRule.index, resource, quoteMint, marketOrderSnapshot, outbidOptions);
    }
  }

  private async runCycle() {
    clearConnectionLookupCache(this.connection, 'Cycle start');
    this.recordCacheReset('Cycle start');
    this.walletBalanceCache.clear();
    this.solBalanceCache = null;
    this.passiveOpenOrdersCache.clear();

    if (this.config.assetRules.length > 0) {
      const groupedRules = groupRulesByAsset(this.config.assetRules);

      const groupsByAsset = new Map([...groupedRules.values()].map((group) => [group.asset, group]));
      await runCycleTasksSafely(
        [...groupedRules.values()].map((group) => ({
          asset: group.asset,
          run: () => this.processAssetRuleGroup(group),
        })),
        async (asset, error) => {
          const group = groupsByAsset.get(asset);
          let mint: string | undefined;
          let resourceName: string | undefined;

          try {
            const parsed = group ? resolveResourceForRule(group.rules[0].rule) : undefined;
            mint = parsed?.mint.toBase58();
            resourceName = parsed?.name;
          } catch {
            mint = undefined;
            resourceName = undefined;
          }

          this.logger.error(`Cycle failed for asset ${asset}:`, error);
          await this.appendLog({
            event: 'ERROR',
            asset,
            resource: resourceName,
            mint,
            ruleIndexes: group?.rules.map((item) => item.index),
            message: error.message,
          });
        },
      );
      return;
    }

    for (const resource of this.legacyResources) {
      try {
        await this.processLegacyResource(resource);
      } catch (err) {
        this.logger.error(`Cycle failed for ${resource.name}:`, err);
        await this.appendLog({
          event: 'ERROR',
          resource: resource.name,
          mint: resource.mint.toBase58(),
          message: (err as Error).message,
        });
      }
    }
  }

  private async buildOpenOrdersSnapshot(): Promise<BotOpenOrderStatus[]> {
    const result: BotOpenOrderStatus[] = [];
    const now = new Date().toISOString();
    const trackedMints = new Set(this.trackedResources.map((resource) => resource.mint.toBase58()));

    await Promise.all(
      this.statusResources.map(async (resource) => {
        const mintKey = resource.mint.toBase58();
        const isTracked = trackedMints.has(mintKey);

        try {
          let openOrders: BotOpenOrderStatus[] | null = null;

          // The bot cycle already reconciles tracked orders against the chain
          // and persists that state. Reuse it for the minute-by-minute status
          // poll instead of issuing a full SDK order scan for every asset.
          if (this.running && isTracked) {
            openOrders = this.buildOpenOrdersSnapshotFromState(resource, now);
          }

          if (!isTracked) {
            const cached = this.passiveOpenOrdersCache.get(mintKey);
            if (cached) {
              this.diagnostics.hit('Passive orders');
              openOrders = cached.map((order) => ({ ...order }));
            }
          }

          if (!openOrders) {
            const readOrders = () => this.gm.getOpenOrdersForPlayerAndAsset(
              this.connection, this.wallet.publicKey, resource.mint, GM_PROGRAM_ID,
            );
            const myOrdersRaw = await (isTracked ? readOrders() : this.diagnostics.load('Passive orders', mintKey, readOrders));

            openOrders = [];
            for (const order of myOrdersRaw) {
              const side = order.orderType === OrderSide.Buy ? 'buy' : order.orderType === OrderSide.Sell ? 'sell' : null;
              if (!side) {
                continue;
              }

              const quantity = getOrderTrackedQuantity(order);
              const remaining = getOrderRemainingQuantity(order);
              openOrders.push({
                id: order.id,
                asset: getResourceLabel(resource),
                mint: mintKey,
                side,
                price: order.uiPrice,
                quantity,
                remaining,
                partiallyFilled: quantity !== null ? remaining < quantity : false,
                updatedAt: now,
                currency: order.currencyMint === QUOTE_USDC_MINT.toBase58() ? 'USDC' : 'ATLAS',
              });
            }

            if (!isTracked) {
              this.passiveOpenOrdersCache.set(mintKey, openOrders.map((order) => ({ ...order })));
            }
          }

          result.push(...openOrders);
        } catch (err) {
          this.logger.warn(`Failed to fetch open orders for ${resource.name}:`, err);
        }
      }),
    );

    const assetOrder = new Map<string, number>();
    for (let i = 0; i < this.config.assetRules.length; i++) {
      const asset = this.config.assetRules[i].asset;
      if (!assetOrder.has(asset)) {
        assetOrder.set(asset, i);
      }
    }

    const sorted = result.sort((a, b) => {
      const aOrder = assetOrder.get(a.asset) ?? Number.MAX_SAFE_INTEGER;
      const bOrder = assetOrder.get(b.asset) ?? Number.MAX_SAFE_INTEGER;
      if (aOrder !== bOrder) {
        return aOrder - bOrder;
      }

      if (a.side !== b.side) {
        return a.side === 'buy' ? -1 : 1;
      }

      return a.id.localeCompare(b.id);
    });

    return await this.annotateMarketLeaders(sorted);
  }

  private buildOpenOrdersSnapshotFromState(resource: ResourceConfig, updatedAt: string): BotOpenOrderStatus[] {
    const mintKey = resource.mint.toBase58();
    const resourceState = ensureResourceState(this.state, mintKey);
    // Structure entries persisted before currency tracking belong to the old ATLAS market.
    const defaultCurrency = STRUCTURE_MINTS.has(mintKey) ? 'ATLAS' : getQuoteSymbolForMint(getQuoteMintForResource(resource));
    const orders: BotOpenOrderStatus[] = [];

    for (const side of ['buy', 'sell'] as AssetRuleSide[]) {
      const sideState = getSideState(resourceState, side);
      for (const [orderId, order] of Object.entries(sideState.openOrders)) {
        const quantity = order.quantity ?? order.remaining;
        orders.push({
          id: orderId,
          asset: getResourceLabel(resource),
          mint: mintKey,
          side,
          price: order.price,
          quantity,
          remaining: order.remaining,
          partiallyFilled: order.remaining < quantity,
          updatedAt: order.updatedAt ?? updatedAt,
          currency: order.currency ?? defaultCurrency,
        });
      }
    }

    return orders;
  }

  private getRelevantBadgeThresholds(): Map<string, { buy: number; sell: number }> {
    const thresholds = new Map<string, { buy: number; sell: number }>();

    if (this.config.assetRules.length > 0) {
      const groupedRules = groupRulesByAsset(this.config.assetRules);
      for (const group of groupedRules.values()) {
        try {
          const resource = resolveResourceForRule(group.rules[0].rule);
          const mintKey = resource.mint.toBase58();
          const current = thresholds.get(mintKey) ?? { buy: 1, sell: 1 };

          const buyRule = group.rules.find((item) => item.rule.side === 'buy')?.rule;
          if (buyRule) {
            current.buy = getRelevantOrderThreshold(buyRule.quantity, this.config.relevantBuyOrderPct);
          }

          const sellRule = group.rules.find((item) => item.rule.side === 'sell')?.rule;
          if (sellRule) {
            current.sell = getRelevantOrderThreshold(sellRule.quantity, this.config.relevantSellOrderPct);
          }

          thresholds.set(mintKey, current);
        } catch {
          continue;
        }
      }

      return thresholds;
    }

    for (const resource of this.legacyResources) {
      thresholds.set(resource.mint.toBase58(), {
        buy: 1,
        sell: getRelevantOrderThreshold(this.config.minSellQuantity, this.config.relevantSellOrderPct),
      });
    }

    return thresholds;
  }

  private async annotateMarketLeaders(orders: BotOpenOrderStatus[]): Promise<BotOpenOrderStatus[]> {
    if (orders.length === 0) {
      return orders;
    }

    const thresholds = this.getRelevantBadgeThresholds();
    const byMarket = new Map<string, BotOpenOrderStatus[]>();
    for (const order of orders) {
      const quoteMint = order.currency === 'USDC' ? QUOTE_USDC_MINT : QUOTE_ATLAS_MINT;
      const key = getMarketLeaderCacheKey(order.mint, quoteMint);
      const bucket = byMarket.get(key) ?? [];
      bucket.push(order);
      byMarket.set(key, bucket);
    }

    await Promise.all(
      Array.from(byMarket.entries()).map(async ([marketKey, mintOrders]) => {
        const [mint, quoteMintRaw] = marketKey.split(':');
        const quoteMint = new PublicKey(quoteMintRaw);
        const currency = getQuoteSymbolForMint(quoteMint);
        try {
          for (const order of mintOrders) delete order.marketLeader;
          let cached = this.running ? undefined : this.marketLeaderCache.get(marketKey);

          if (!cached || Date.now() >= cached.expiresAt) {
            const threshold = thresholds.get(mint) ?? { buy: 1, sell: 1 };
            const bids: number[] = [];
            const asks: number[] = [];
            const consider = (side: OrderSide, price: number, remaining: number) => {
              if (side === OrderSide.Buy && remaining >= threshold.buy) bids.push(price);
              if (side === OrderSide.Sell && remaining >= threshold.sell) asks.push(price);
            };

            if (this.running) {
              const competitors = this.cycleCompetitors.get(mint);
              if (!competitors) return; // Wait for a successful cycle, even on a cold start.
              for (const order of competitors) {
                if (order.currencyMint === quoteMintRaw) consider(order.orderType, order.uiPrice, order.remaining);
              }
              for (const order of mintOrders) consider(getSideOrderType(order.side), order.price, order.remaining);
            } else {
              const marketOrders = await this.diagnostics.load('Market leaders', marketKey, () =>
                this.gm.getOpenOrdersForAsset(this.connection, new PublicKey(mint), GM_PROGRAM_ID));
              for (const order of marketOrders) {
                if (isOrderForQuoteMint(order, quoteMint)) consider(order.orderType, order.uiPrice, getOrderBookQuantity(order));
              }
            }

            cached = {
              expiresAt: Date.now() + MARKET_LEADER_CACHE_TTL_MS,
              bestBuyPrice: bids.length ? Math.max(...bids) : null,
              bestSellPrice: asks.length ? Math.min(...asks) : null,
            };
            if (!this.running) this.marketLeaderCache.set(marketKey, cached);
          } else {
            this.diagnostics.hit('Market leaders');
          }

          for (const order of mintOrders) {
            if (order.side === 'buy' && cached.bestBuyPrice !== null && comparePrices(order.price, cached.bestBuyPrice, currency) === 0) {
              order.marketLeader = 'hb';
            }

            if (order.side === 'sell' && cached.bestSellPrice !== null && comparePrices(order.price, cached.bestSellPrice, currency) === 0) {
              order.marketLeader = 'ba';
            }
          }
        } catch (err) {
          this.logger.warn(`Failed to annotate market leader for ${mint}:`, err);
        }
      }),
    );

    return orders;
  }

  private async readRecentActivity(sinceTimestamp?: string | null): Promise<BotRecentActivity[]> {
    try {
      const raw = await fs.readFile(this.logFilePath, 'utf8');
      const lines = raw
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);

      const sinceMs = sinceTimestamp ? new Date(sinceTimestamp).getTime() : Number.NaN;
      const result: BotRecentActivity[] = [];

      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const parsed = JSON.parse(lines[i]) as Record<string, unknown>;
          const timestamp = typeof parsed.timestamp === 'string' ? parsed.timestamp : new Date().toISOString();
          const timestampMs = new Date(timestamp).getTime();

          if (Number.isFinite(sinceMs) && Number.isFinite(timestampMs) && timestampMs < sinceMs) {
            continue;
          }

          result.push({
            timestamp,
            event: typeof parsed.event === 'string' ? parsed.event : 'LOG',
            side: parsed.side === 'buy' || parsed.side === 'sell' ? parsed.side : undefined,
            asset: typeof parsed.asset === 'string' ? parsed.asset : undefined,
            resource: typeof parsed.resource === 'string' ? parsed.resource : undefined,
            message: typeof parsed.message === 'string' ? parsed.message : undefined,
            price: typeof parsed.price === 'number' ? parsed.price : undefined,
            quantity: typeof parsed.quantity === 'number' ? parsed.quantity : undefined,
            remaining: typeof parsed.remaining === 'number' ? parsed.remaining : undefined,
            tx: typeof parsed.tx === 'string' ? parsed.tx : undefined,
          });
        } catch {
          continue;
        }
      }

      return result;
    } catch {
      return [];
    }
  }

  private buildRuleHealthSnapshot(openOrders: BotOpenOrderStatus[]): BotRuleHealthStatus[] {

    const findActiveOrder = (asset: string, side: AssetRuleSide): BotOpenOrderStatus | undefined =>
      openOrders.find((order) => normalizeAssetKey(order.asset) === normalizeAssetKey(asset) && order.side === side);
    const consumeBestOrder = (
      candidates: BotOpenOrderStatus[],
      rule: AssetRuleConfig,
    ): BotOpenOrderStatus | undefined => {
      if (candidates.length === 0) return undefined;

      let bestIndex = 0;
      let bestScore = Number.POSITIVE_INFINITY;
      candidates.forEach((order, index) => {
        const score =
          Math.abs((order.price ?? 0) - rule.price) +
          Math.abs((order.remaining ?? 0) - rule.quantity) / Math.max(1, rule.quantity);
        if (score < bestScore) {
          bestIndex = index;
          bestScore = score;
        }
      });
      return candidates.splice(bestIndex, 1)[0];
    };

    if (this.config.assetRules.length > 0) {
      const grouped = groupRulesByAsset(this.config.assetRules);
      const result: BotRuleHealthStatus[] = [];

      for (const group of grouped.values()) {
        const buyRules = group.rules.filter((item) => item.rule.side === 'buy');
        const sellRules = group.rules.filter((item) => item.rule.side === 'sell');

        if (buyRules.length > 0) {
          const availableBuyOrders = openOrders
            .filter((order) => normalizeAssetKey(order.asset) === normalizeAssetKey(group.asset) && order.side === 'buy')
            .sort((a, b) => b.price - a.price);

          for (const item of buyRules) {
            const rule = item.rule;
            const openOrder = consumeBestOrder(availableBuyOrders, rule);
            const note = buyRules.length > 1
              ? openOrder
                ? `Buy rule ${item.index} currently tracked`
                : `No active buy order tracked for rule ${item.index}`
              : openOrder
                ? 'Buy order currently tracked'
                : 'No active buy order tracked';

            result.push({
              asset: group.asset,
              side: 'buy',
              configuredQuantity: rule.quantity,
              configuredPrice: rule.price,
              status: openOrder ? 'active' : 'idle',
              openOrderId: openOrder?.id,
              openOrderPrice: openOrder?.price,
              openOrderRemaining: openOrder?.remaining,
              partiallyFilled: openOrder?.partiallyFilled,
              note,
            });
          }
        }

        if (sellRules.length > 1) {
          result.push({
            asset: group.asset,
            side: 'sell',
            configuredQuantity: null,
            configuredPrice: null,
            status: 'duplicate',
            note: `Duplicate sell rules (${sellRules.length})`,
          });
        } else if (sellRules.length === 1) {
          const rule = sellRules[0].rule;
          const openOrder = findActiveOrder(group.asset, 'sell');
          result.push({
            asset: group.asset,
            side: 'sell',
            configuredQuantity: rule.quantity,
            configuredPrice: rule.price,
            status: openOrder ? 'active' : 'idle',
            openOrderId: openOrder?.id,
            openOrderPrice: openOrder?.price,
            openOrderRemaining: openOrder?.remaining,
            partiallyFilled: openOrder?.partiallyFilled,
            note: openOrder ? 'Sell order currently tracked' : 'No active sell order tracked',
          });
        }
      }

      return result;
    }

    return this.trackedResources.map((resource) => {
      const asset = getResourceLabel(resource);
      const openOrder = openOrders.find((order) => order.mint === resource.mint.toBase58() && order.side === 'sell');

      return {
        asset,
        side: 'sell' as AssetRuleSide,
        configuredQuantity: this.config.minSellQuantity,
        configuredPrice: this.config.minPrice,
        status: openOrder ? 'active' : 'idle',
        openOrderId: openOrder?.id,
        openOrderPrice: openOrder?.price,
        openOrderRemaining: openOrder?.remaining,
        partiallyFilled: openOrder?.partiallyFilled,
        note: openOrder ? 'Legacy sell rule currently tracked' : 'No active legacy sell order tracked',
      };
    });
  }

  private async loop(): Promise<void> {
    if (!this.running) {
      return;
    }

    const start = Date.now();
    this.lastCycleStartedAt = new Date(start).toISOString();

    try {
      await trace({ trigger: 'Trading cycle' }, () => this.runCycle());
    } catch (err) {
      this.logger.error('Cycle failed:', err);
      await this.appendLog({ event: 'ERROR', message: (err as Error).message });
    }

    const end = Date.now();
    this.lastCycleCompletedAt = new Date(end).toISOString();
    this.lastCycleDurationMs = end - start;

    if (!this.running) {
      return;
    }

    const elapsed = end - start;
    const delay = calculateNextCycleDelayMs(this.checkIntervalMs, elapsed);
    this.loopTimer = setTimeout(() => {
      void this.loop();
    }, delay);
  }
}
