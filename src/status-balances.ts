import type { Connection, PublicKey } from '@solana/web3.js';
import { unpackAccount, unpackMint } from '@solana/spl-token';

type Result = { value: { amount: string; decimals: number } };
type Request = {
  ata: PublicKey;
  mint: PublicKey;
  program: PublicKey;
  resolve: (value: Result | PromiseLike<Result>) => void;
  reject: (error: unknown) => void;
};

// One reader per status section. Only cache misses enter this queue.
// Mint data supplies decimals for both SPL and Token-2022, without a mint cache.
export function statusBalanceReader(connection: Connection, wallet: PublicKey) {
  const pending: Request[] = [];

  async function single(request: Request) {
    try {
      request.resolve(await connection.getTokenAccountBalance(request.ata));
    } catch (error) {
      request.reject(error);
    }
  }

  async function flush() {
    // At most 100 keys per RPC, including the mints.
    for (const group = pending.splice(0); group.length;) {
      const chunk = group.splice(0, 50);
      if (chunk.length === 1) {
        await single(chunk[0]);
        continue;
      }
      let infos;
      try {
        infos = await connection.getMultipleAccountsInfo(chunk.flatMap(r => [r.ata, r.mint]));
        if (infos.length !== chunk.length * 2) throw new Error('Incomplete balance response');
      } catch {
        for (const request of chunk) await single(request);
        continue;
      }
      for (const [index, request] of chunk.entries()) {
        const { ata, mint, program } = request;
        const info = infos[index * 2];
        if (info === null) {
          // A missing associated token account has the same zero balance as a single read.
          request.resolve({ value: { amount: '0', decimals: 0 } });
          continue;
        }
        try {
          const account = unpackAccount(ata, info, program);
          const metadata = unpackMint(mint, infos[index * 2 + 1], program);
          if (!account.isInitialized || !metadata.isInitialized ||
              !account.mint.equals(mint) || !account.owner.equals(wallet)) {
            throw new Error('Unexpected token account');
          }
          request.resolve({ value: { amount: account.amount.toString(), decimals: metadata.decimals } });
        } catch {
          await single(request);
        }
      }
    }
  }

  return (ata: PublicKey, mint: PublicKey, program: PublicKey) =>
    new Promise<Result>((resolve, reject) => {
      pending.push({ ata, mint, program, resolve, reject });
      if (pending.length === 1) setImmediate(flush);
    });
}
