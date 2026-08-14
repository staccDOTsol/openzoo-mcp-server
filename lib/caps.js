/**
 * Demo-tier spend guardrails. All limits env-tunable; in-memory with UTC-day
 * rollover (single machine, so no shared store needed).
 *
 *   MAX_USD_PER_CALL   refuse any single quote above this        (default 0.02)
 *   CLIENT_DAILY_USD   per-client (IP + MCP session id) per day  (default 0.10)
 *   GLOBAL_DAILY_USD   whole demo tier per day                   (default 5)
 *   MAX_CORPUS_CHARS   corpus size ceiling                       (default 2_000_000)
 *
 * Per-client WALLET tier (zoo_ask with wallet_id — their own money):
 *   WALLET_MAX_USD_PER_CALL  per-call sanity cap (default 0.50). No daily
 *   cap: it's the caller's wallet. Wallet spend is still tallied per UTC day
 *   for zoo_wallet reporting (in-memory, best-effort across restarts).
 */
export const limits = {
  maxUsdPerCall: Number(process.env.MAX_USD_PER_CALL || 0.02),
  clientDailyUsd: Number(process.env.CLIENT_DAILY_USD || 0.10),
  globalDailyUsd: Number(process.env.GLOBAL_DAILY_USD || 5),
  maxCorpusChars: Number(process.env.MAX_CORPUS_CHARS || 2_000_000),
  walletMaxUsdPerCall: Number(process.env.WALLET_MAX_USD_PER_CALL || 0.50),
};

let day = utcDay();
let globalSpent = 0;
const clientSpent = new Map(); // clientKey -> usd spent today
const walletSpent = new Map(); // wallet_id -> usd spent today (reporting only)

function utcDay() {
  return new Date().toISOString().slice(0, 10);
}

function rollover() {
  const now = utcDay();
  if (now !== day) {
    day = now;
    globalSpent = 0;
    clientSpent.clear();
    walletSpent.clear();
  }
}

/**
 * Can `clientKey` spend `usd` right now? Returns { ok: true } or
 * { ok: false, reason } — reason is a human sentence for the graceful path.
 */
export function checkSpend(clientKey, usd) {
  rollover();
  if (!Number.isFinite(usd) || usd < 0) return { ok: false, reason: 'quote had no readable USD price' };
  if (usd > limits.maxUsdPerCall) {
    return { ok: false, reason: `this call quotes $${usd.toFixed(6)}, above the demo per-call cap of $${limits.maxUsdPerCall}` };
  }
  const mine = clientSpent.get(clientKey) || 0;
  if (mine + usd > limits.clientDailyUsd) {
    return { ok: false, reason: `your demo budget for today ($${limits.clientDailyUsd}) is used up` };
  }
  if (globalSpent + usd > limits.globalDailyUsd) {
    return { ok: false, reason: `the shared demo tier for today ($${limits.globalDailyUsd}) is exhausted` };
  }
  return { ok: true };
}

/** Record an actually-paid amount against the caps. */
export function recordSpend(clientKey, usd) {
  rollover();
  if (!Number.isFinite(usd) || usd <= 0) return;
  clientSpent.set(clientKey, (clientSpent.get(clientKey) || 0) + usd);
  globalSpent += usd;
}

/** Wallet tier: only a per-call sanity cap — it's the caller's own money. */
export function checkWalletSpend(usd) {
  if (!Number.isFinite(usd) || usd < 0) return { ok: false, reason: 'quote had no readable USD price' };
  if (usd > limits.walletMaxUsdPerCall) {
    return { ok: false, reason: `this call quotes $${usd.toFixed(6)}, above the per-call cap of $${limits.walletMaxUsdPerCall} (raise WALLET_MAX_USD_PER_CALL server-side if this is ever too low)` };
  }
  return { ok: true };
}

/** Tally a paid wallet-tier call for zoo_wallet's "spent today" readout. */
export function recordWalletSpend(walletId, usd) {
  rollover();
  if (!Number.isFinite(usd) || usd <= 0) return;
  walletSpent.set(walletId, (walletSpent.get(walletId) || 0) + usd);
}

/** Today's tallied spend for one wallet (in-memory, best-effort). */
export function walletSpentToday(walletId) {
  rollover();
  return Number((walletSpent.get(walletId) || 0).toFixed(6));
}

/** For /health and debugging. */
export function capsSnapshot() {
  rollover();
  return { day, globalSpentUsd: Number(globalSpent.toFixed(6)), clients: clientSpent.size, limits };
}
