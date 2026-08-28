/**
 * Demo-tier guardrails: USAGE OVER TIME, per client. Not a budget.
 *
 * WHY THERE IS NO GLOBAL DAILY BUDGET ANY MORE. There used to be a
 * GLOBAL_DAILY_USD of $5 across the whole demo tier, and it was the worst thing
 * in this file. A shared budget is a shared fate: one script — or one honest
 * enthusiast — drains it and every other visitor gets "the shared demo tier is
 * exhausted" for the rest of the UTC day. That is a denial-of-service anyone
 * can perform for five dollars, aimed at the exact surface whose whole job is
 * to work the first time a stranger tries it. The demo failing closed for
 * everyone is a far worse outcome than the demo costing more than we planned.
 *
 * WHY NOT A PER-CLIENT DOLLAR BUDGET EITHER. CLIENT_DAILY_USD was $0.10, which
 * sounds like a limit and is really a countdown: a caller sees a number of
 * dollars and spends it as fast as the network allows. What actually protects
 * the wallet is how OFTEN someone may call, because that is the thing an
 * attacker cannot compress. Spend follows from usage; limit the usage.
 *
 * So: three sliding windows on CALL COUNT per client, plus an exponentially
 * growing cooldown for whoever keeps hitting them.
 *
 *   DEMO_RATE_PER_MIN    calls per rolling 60s   (default 6)
 *   DEMO_RATE_PER_HOUR   calls per rolling hour  (default 40)
 *   DEMO_RATE_PER_DAY    calls per rolling day   (default 200)
 *
 * The minute window stops a burst, the hour window stops a patient loop that
 * paces itself just under the minute window, and the day window is the actual
 * ceiling on what one client can cost us. MAX_USD_PER_CALL stays, because it is
 * not a budget — it is what keeps a free question on a cheap model instead of
 * routing it to the most expensive thing in a 400-model catalog.
 *
 * WORST CASE, STATED PLAINLY: one client that behaves perfectly and uses every
 * call it is entitled to costs DEMO_RATE_PER_DAY × MAX_USD_PER_CALL, i.e.
 * 200 × $0.02 = $4/day, and a new IP buys another $4. That is the deliberate
 * trade — unbounded upside on a demo that always works, instead of a $5 ceiling
 * anyone can slam shut. Tune the day window, not a global cap, if that hurts.
 *
 * All limits env-tunable; in-memory (single machine, so no shared store).
 *
 * Per-client WALLET tier (zoo_ask with wallet_id — their own money):
 *   WALLET_MAX_USD_PER_CALL  per-call sanity cap (default 0.50). No daily cap
 *   and no rate gate: it's the caller's wallet and their upstream to pay for.
 *   Wallet spend is tallied per UTC day for zoo_wallet reporting only.
 */
export const limits = {
  maxUsdPerCall: Number(process.env.MAX_USD_PER_CALL || 0.02),
  maxCorpusChars: Number(process.env.MAX_CORPUS_CHARS || 2_000_000),
  walletMaxUsdPerCall: Number(process.env.WALLET_MAX_USD_PER_CALL || 0.50),
  ratePerMin: Number(process.env.DEMO_RATE_PER_MIN || 6),
  ratePerHour: Number(process.env.DEMO_RATE_PER_HOUR || 40),
  ratePerDay: Number(process.env.DEMO_RATE_PER_DAY || 200),
  // Repeat offenders get an exponentially longer cooldown: base × 2^(strikes-1)
  // seconds, capped. One accidental burst costs a couple of seconds and nobody
  // notices; a script that keeps slamming the door is at an hour by the tenth
  // offence and has stopped being worth running.
  penaltyBaseSec: Number(process.env.DEMO_PENALTY_BASE_SEC || 2),
  penaltyMaxSec: Number(process.env.DEMO_PENALTY_MAX_SEC || 3600),
  // Strikes decay, so a client that behaves for this long starts fresh and a
  // lockout is never permanent.
  strikeDecaySec: Number(process.env.DEMO_STRIKE_DECAY_SEC || 900),
};

const WINDOWS = [
  { ms: 60_000, of: 'ratePerMin', label: 'a minute' },
  { ms: 3_600_000, of: 'ratePerHour', label: 'an hour' },
  { ms: 86_400_000, of: 'ratePerDay', label: 'a day' },
];

let day = utcDay();
let globalSpent = 0;            // tallied for /health only — NOT a gate
const clientSpent = new Map();  // clientKey -> usd spent today (reporting only)
const walletSpent = new Map();  // wallet_id -> usd spent today (reporting only)
// clientKey -> { hits: number[], strikes: number, until: number, last: number }
const rate = new Map();

/**
 * The gate. Sliding windows on call count, with an exponentially growing
 * cooldown for whoever keeps tripping them.
 *
 * Sliding, not bucketed: a fixed UTC-minute bucket lets a caller fire its whole
 * allowance at :59.9 and the next allowance at :00.1, which is double the rate
 * we said we allow, at the worst possible moment.
 */
export function checkRate(clientKey, now = Date.now()) {
  const r = rate.get(clientKey) || { hits: [], strikes: 0, until: 0, last: now };
  if (now - r.last > limits.strikeDecaySec * 1000) r.strikes = 0;
  r.last = now;

  if (now < r.until) {
    rate.set(clientKey, r);
    return { ok: false, reason: `slow down — try again in ${Math.ceil((r.until - now) / 1000)}s` };
  }

  // Prune to the widest window; the narrower ones filter this same array.
  const widest = WINDOWS[WINDOWS.length - 1].ms;
  r.hits = r.hits.filter((t) => now - t < widest);

  for (const w of WINDOWS) {
    const allowed = limits[w.of];
    if (r.hits.filter((t) => now - t < w.ms).length < allowed) continue;
    r.strikes += 1;
    const wait = Math.min(limits.penaltyBaseSec * 2 ** (r.strikes - 1), limits.penaltyMaxSec);
    r.until = now + wait * 1000;
    rate.set(clientKey, r);
    return {
      ok: false,
      reason: `demo tier allows ${allowed} calls ${w.label} — try again in ${wait}s, `
        + 'or pass your own wallet_id to zoo_ask and this limit does not apply',
    };
  }

  r.hits.push(now);
  rate.set(clientKey, r);
  return { ok: true };
}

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
 * Is this ONE quote acceptable? Returns { ok: true } or { ok: false, reason } —
 * reason is a human sentence for the graceful path.
 *
 * This is deliberately the only dollar check left: a per-call ceiling, not a
 * budget. There is no per-client daily total and no global daily total; how
 * much a client may consume is decided by checkRate, in calls per unit time.
 * See the note at the top of this file for why a shared budget was worse than
 * no budget.
 */
export function checkSpend(clientKey, usd) {
  rollover();
  if (!Number.isFinite(usd) || usd < 0) return { ok: false, reason: 'quote had no readable USD price' };
  if (usd > limits.maxUsdPerCall) {
    return { ok: false, reason: `this call quotes $${usd.toFixed(6)}, above the demo per-call ceiling of $${limits.maxUsdPerCall} — pick a cheaper model, or pass your own wallet_id and any model in the catalog is available` };
  }
  return { ok: true };
}

/** Tally an actually-paid amount. Reporting only — nothing gates on this. */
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

/** For /health and debugging. globalSpentUsd is observability, never a gate. */
export function capsSnapshot() {
  rollover();
  const now = Date.now();
  let throttled = 0;
  for (const r of rate.values()) if (now < r.until) throttled += 1;
  return {
    day,
    globalSpentUsd: Number(globalSpent.toFixed(6)),
    clients: clientSpent.size,
    tracked: rate.size,
    throttled,
    limits,
  };
}
