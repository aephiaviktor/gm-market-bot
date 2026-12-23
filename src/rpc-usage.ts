import { AsyncLocalStorage } from 'node:async_hooks';
import type { ConnectionConfig } from '@solana/web3.js';
import fs from 'node:fs/promises';
import path from 'node:path';

type Row = { group: string; label: string; [field: string]: string | number };
type Run = { label: string; actions: number; calls: number; credits: number };
type Scope = { trigger?: string; reasons?: Map<string,string>; run?: Run; retry?: boolean; reloads?: string[] };
const scope = new AsyncLocalStorage<Scope>();
const today = () => new Date().toISOString().slice(0,10);
const days = new Map<string, Map<string,Row>>();
let directory = '';
let warning = '';
let writes = Promise.resolve();
let timer: NodeJS.Timeout | undefined;

export function trace<T>(fields: Scope, fn: () => T): T {
  return scope.run({ ...scope.getStore(), ...fields }, fn);
}

function add(group: string, label: string, values: Record<string,number>) {
  const day = today();
  let rows = days.get(day);
  if (!rows) days.set(day, rows = new Map());
  const key = JSON.stringify([group,label]);
  const row: Row = rows.get(key) ?? {group,label};
  for (const [k,v] of Object.entries(values)) row[k] = Number(row[k] || 0) + v;
  rows.set(key,row);
}

// Observe serialized JSON-RPC requests after admission, including SDK-internal calls.
// Never retain parameters, headers, URLs, wallet addresses or response bodies.
export function observeRpc(provider: string): NonNullable<ConnectionConfig['fetchMiddleware']> {
  return (url, init, next) => {
    try {
      const body = JSON.parse(String(init?.body));
      const ctx = scope.getStore() ?? {};
      for (const item of Array.isArray(body) ? body : [body]) {
        const method = typeof item.method === 'string' && /^[a-zA-Z0-9]{1,64}$/.test(item.method) ? item.method : 'Unknown';
        const credits = method === 'getProgramAccounts' ? 10 : 1;
        const values = {calls:1, credits, retries:Number(!!ctx.retry), fallback:Number(provider === 'Fallback')};
        add('Trigger', ctx.trigger ?? 'Manual / other', values);
        add('Method', method, values);
        const purpose = /^(sendTransaction|getLatestBlockhash|getSignatureStatuses|getBlockHeight|simulateTransaction)$/.test(method)
          ? 'Transaction / confirmation' : /Balance|TokenAccountsByOwner|^getMultipleAccounts$/.test(method) ? 'Balances / inventory'
          : method === 'getProgramAccounts' ? 'Order scans' : method === 'getSlot' ? 'Slot context' : 'Other reads';
        add('Purpose', purpose, values);
        if (ctx.run) {
          ctx.run.calls++;
          ctx.run.credits += credits;
        }
        for (const reason of ctx.reloads ?? []) add('Reload',reason,values);
        if (ctx.reloads?.length) add('Summary','After invalidation', values);
        // Count each indirect request once, even if a status reload also reloads a token.
        if (ctx.trigger !== 'Automatic rerun' && ctx.reloads?.some(r=>r.includes(' · Automatic rerun · '))) {
          add('Summary','Later auto reloads',{laterCalls:1,laterCredits:credits});
        }
      }
    } catch { warning = 'Some requests could not be classified.'; }
    next(url,init);
  };
}

export function autoBatch<T>(signals: unknown, fn: () => T): T {
  const reasons = new Map<string,string>();
  if (Array.isArray(signals)) for (const pair of signals) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string') continue;
    const mask = Number.isInteger(pair[1]) ? pair[1] : 0;
    reasons.set(pair[0].toLowerCase(), ['Inventory','Remaining','Order count'].filter((_,i)=>mask & (1<<i)).join(' + '));
  }
  add('Summary','Automatic batches',{batches:1});
  return trace({trigger:'Automatic rerun',reasons},fn);
}

export function assetRun<T>(asset: string, fn: () => Promise<T>): Promise<T> {
  const reasons = scope.getStore()?.reasons;
  if (!reasons) return fn();
  const run = {label: asset.slice(0,100) + ' · ' + (reasons.get(asset.toLowerCase()) || 'Unknown'), actions:0,calls:0,credits:0};
  return trace({run},async () => {
    let failed = true;
    try {
      const result = await fn();
      failed = false;
      return result;
    } finally {
      const idle = !failed && run.actions === 0;
      add('Rerun',run.label,{runs:1,actions:run.actions,noAction:Number(idle),errors:Number(failed),
        calls:run.calls,credits:run.credits,idleCalls:idle ? run.calls : 0,idleCredits:idle ? run.credits : 0});
    }
  });
}

export function confirmedAction() {
  const run = scope.getStore()?.run;
  if (run) run.actions++;
}

// Keep a single marker for each evicted entry. A forced read supersedes it.
// Attribution describes the next load, not a guarantee of avoidable traffic.
export class CacheTrace {
  private pending = new Map<string,string>();
  evict(name:string, key:string, reason:string, expires?:number) {
    const label = [name,scope.getStore()?.trigger ?? 'Manual / other',reason].join(' · ');
    const remaining = expires === undefined ? 0 : Math.max(0,expires-Date.now());
    add('Cache',name,{evicted:1});
    add('Invalidation',label,{evicted:1,timed:Number(expires!==undefined),remainingMs:remaining});
    this.pending.set(name+':'+key,label);
  }
  hit(name:string) { add('Cache',name,{hits:1}); }
  load<T>(name:string,key:string,fn:()=>T,forced=false):T {
    const id = name+':'+key;
    const label = this.pending.get(id);
    this.pending.delete(id);
    add('Cache',name,forced ? {forced:1} : {misses:1});
    if (forced || !label) return fn();
    return trace({reloads:[...(scope.getStore()?.reloads ?? []),label]},fn);
  }
}

function file(day:string) { return path.join(directory,day+'.jsonl'); }
export function startUsage(root:string) {
  if (timer) return;
  directory = path.join(root,'rpc-usage');
  timer = setInterval(()=>void flushUsage(),30000);
  timer.unref();
}

// Append aggregated deltas on a serialized background queue. A storage error
// must never reject a bot operation or cause the same batch to be replayed.
export function flushUsage() {
  if (!directory || !days.size) return writes;
  const batches = [...days].map(([day,rows])=>[day,JSON.stringify([...rows.values()])] as const);
  days.clear();
  writes = writes.then(async()=>{
    await fs.mkdir(directory,{recursive:true});
    for (const [day,data] of batches) await fs.appendFile(file(day),data+'\n','utf8');
  }).catch(()=>{ warning = 'Local history write failed. Some intervals are missing.'; });
  return writes;
}

export async function readUsage(requested?:string) {
  const day = typeof requested === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : today();
  await flushUsage();
  const totals = new Map<string,Row>();
  const dates = new Set([today()]);
  try {
    for (const f of await fs.readdir(directory)) if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)) dates.add(f.slice(0,10));
    if (dates.has(day)) {
      for (const line of (await fs.readFile(file(day),'utf8')).split('\n')) {
        if (!line) continue;
        try {
          for (const row of JSON.parse(line)) {
            const {group,label} = row;
            const key = JSON.stringify([group,label]);
            const sum:Row = totals.get(key) ?? {group,label};
            for (const [k,v] of Object.entries(row)) if (typeof v === 'number' && /^[a-zA-Z]+$/.test(k)) sum[k]=Number(sum[k]||0)+v;
            totals.set(key,sum);
          }
        } catch { warning = 'An incomplete history record was skipped.'; }
      }
    }
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') warning = 'Local history could not be read.'; }
  return {day,dates:[...dates].sort().reverse(),rows:[...totals.values()],warning};
}
