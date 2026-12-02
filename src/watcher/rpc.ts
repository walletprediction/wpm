/* minimal Solana JSON-RPC client with a token bucket and 429 backoff */
export type SigInfo = { signature: string; slot: number; err: unknown; blockTime: number | null; transactionIndex?: number };

export class Rpc {
  url: string;
  private gap: number;
  private next = 0;
  calls = 0;
  throttled = 0;
  constructor(url: string, rps: number) { this.url = url; this.gap = 1000 / Math.max(0.2, rps); }

  private async slot() {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + this.gap;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
  }

  async call<T>(method: string, params: unknown[]): Promise<T> {
    let wait = 1200;
    for (let attempt = 0; attempt < 6; attempt++) {
      await this.slot();
      this.calls++;
      let res: Response;
      try {
        res = await fetch(this.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: this.calls, method, params }),
          signal: AbortSignal.timeout(20000),
        });
      } catch (e) {
        if (attempt === 5) throw e;
        await new Promise((r) => setTimeout(r, wait)); wait *= 2; continue;
      }
      if (res.status === 429 || res.status >= 500) {
        this.throttled++;
        await new Promise((r) => setTimeout(r, wait)); wait *= 2; continue;
      }
      const j = await res.json() as { result?: T; error?: { code: number; message: string } };
      if (j.error) {
        if (j.error.code === 429 || j.error.code === -32429) { this.throttled++; await new Promise((r) => setTimeout(r, wait)); wait *= 2; continue; }
        throw new Error(`${method}: ${j.error.message}`);
      }
      return j.result as T;
    }
    throw new Error(`${method}: gave up after retries`);
  }

  signatures(address: string, opts: { limit?: number; before?: string; until?: string } = {}) {
    return this.call<SigInfo[]>("getSignaturesForAddress", [address, { limit: 100, commitment: "finalized", ...opts }]);
  }

  /* up to 100 accounts per call; null for accounts that do not exist */
  multipleAccounts(addresses: string[]) {
    return this.call<{ context: { slot: number }; value: ({ owner: string; data: unknown; lamports: number } | null)[] }>("getMultipleAccounts", [addresses, { encoding: "jsonParsed", commitment: "finalized" }]);
  }

  transaction(signature: string): Promise<any> {
    return this.call("getTransaction", [signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "finalized" }]);
  }
}
