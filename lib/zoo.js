/**
 * The three zoo tools, built on the SAME payment core the local shim uses —
 * deep imports from the published `openzoo` package (PayClient, x402 parse,
 * rail pick). This file only adds the hosted concerns: demo-tier caps and
 * graceful quote/unfunded paths.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { config } from 'openzoo/lib/config.js';
import { PayClient, QuoteTooHighError, UnderfundedError } from 'openzoo/lib/pay.js';
import { parse402, pickAccept, railOf, tokenBalance } from 'openzoo/lib/x402.js';
import {
  checkSpend, checkRate, recordSpend, limits,
  checkWalletSpend, recordWalletSpend, walletSpentToday,
} from './caps.js';
import { withNamespace } from 'openzoo/lib/namespace.js';
import { walletsEnabled, mintWalletId, validWalletId, derivedPayClient } from './wallets.js';

/**
 * The house wallet's SIGNED namespace headers — the SAME ones PayClient adds.
 *
 * BIND AND ASK MUST AGREE ON THE TENANT. Contexts are tenant-scoped, and from
 * openzoo 0.50.x PayClient.fetch signs `x-openzoo-namespace` with the paying
 * keypair on every call it makes. zoo_bind does a plain fetch (bind is free,
 * it never goes through PayClient), so without this it would write to the
 * SHARED tenant while every ask reads the house wallet's — and the ask would
 * find nothing.
 *
 * That failure is silent, which is what makes it worth this much comment:
 * leCore fails OPEN, so a context the ask cannot see produces a confident
 * answer with no corpus attached rather than an error. It is the same bug that
 * made an 8.7MB bind look successful while the model answered from nothing.
 *
 * NOTE this changed with the 0.6.0 -> 0.50.17 bump. On 0.6.0 there was no
 * namespace.js at all and both sides were unnamespaced, so they agreed by
 * accident. Adding the signed header to only one side breaks that agreement in
 * either direction — always change both together.
 */
function houseNamespaceHeaders() {
  return withNamespace({}, { keypair: payClient.keypair });
}

const DEFAULT_MODEL = process.env.OPENZOO_DEMO_MODEL || 'nvidia/nemotron-3.5-lightning';
const FOOTER = 'unmetered? run `npx openzoo` locally — keys stay yours';

/** Mainnet USDC. NOT a settlement asset here — kept only so we can detect the
 *  common "funded with USDC, cannot pay" case and say so explicitly. The assets
 *  this resource actually accepts come from the live 402 (see acceptedTokens). */
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

/** One shared PayClient: house wallet, mint cache, RPC connection. */
export const payClient = new PayClient();

function text(obj) {
  return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] };
}

/**
 * Synthetic distinct prose of ~n chars (the zoo dedupes identical chunks, so
 * repeated filler would under-quote). Same idea as the shim demo's bigBody.
 */
export function syntheticCorpus(n) {
  const parts = [];
  let chars = 0;
  let i = 0;
  while (chars < n) {
    const p = `Quote probe ${i}: sector ${i % 977} filed survey ${(i * 7919) % 65536} at hour ${i % 24}; `
      + `archivist note ${(i * 31) % 10007} under shelf ${i % 431}. Nothing unusual on pass ${i}.`;
    parts.push(p);
    chars += p.length + 2;
    i += 1;
  }
  return parts.join('\n\n').slice(0, n);
}

/** POST the body unpaid and return the parsed 402 quote, or null if it ran free.
 *
 * `raw` is kept alongside the parsed quote because parse402() normalises away
 * two things callers need: the full accepts[] list (pickAccept collapses it to
 * one row) and the server's own `help` string, which is where the zoo explains
 * how to obtain a settlement asset. Both are surfaced to users now. */
async function fetchQuote(bodyObj, extraHeaders) {
  const r = await fetch(`${config.apiBase}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(extraHeaders || {}) },
    body: JSON.stringify(bodyObj),
  });
  if (r.status !== 402) {
    await r.text().catch(() => {}); // drain
    return { quote: null, raw: null, status: r.status };
  }
  const raw = await r.json();
  return { quote: parse402(raw), raw, status: 402 };
}

function quoteSummary(quote) {
  const accept = pickAccept(quote, config.token);
  const x = accept.extra || {};
  return {
    billedUsd: x.billedUsd != null ? Number(x.billedUsd) : null,
    symbol: x.symbol ?? null,
    pricing: x.pricing ?? null,
    directUsd: x.directUsd != null ? Number(x.directUsd) : null,
    savesVsDirect: x.savesVsDirect != null ? Number(x.savesVsDirect) : null,
    network: accept.network,
    mint: accept.asset,
    amountRaw: accept.maxAmountRequired,
    accept,
  };
}

/**
 * EVERY asset this resource will settle in, straight from the live 402.
 *
 * pickAccept() deliberately collapses accepts[] to the one row the client will
 * pay with, which is right for paying and wrong for TELLING SOMEONE HOW TO
 * FUND. A wallet funded with an asset that is not on this list cannot pay, so
 * the full list has to reach the user before they send anything.
 *
 * `approxUiAmount` is derived (billedUsd / tokenUsd) rather than decoded from
 * maxAmountRequired, because raw units need the mint's decimals which are not
 * in the 402. It is labelled approximate for that reason.
 */
function acceptedTokens(raw) {
  const rows = Array.isArray(raw?.accepts) ? raw.accepts : [];
  return rows
    .filter((a) => a?.scheme === 'exact')
    .map((a) => {
      const x = a.extra || {};
      const tokenUsd = x.tokenUsd != null ? Number(x.tokenUsd) : null;
      const billedUsd = x.billedUsd != null ? Number(x.billedUsd) : null;
      return {
        symbol: x.symbol ?? null,
        mint: a.asset,
        network: a.network,
        rail: railOf(a),
        payTo: a.payTo,
        tokenUsd,
        approxUiAmount: (tokenUsd && billedUsd != null && tokenUsd > 0)
          ? billedUsd / tokenUsd : null,
        amountRaw: a.maxAmountRequired,
      };
    });
}

/** Funding instruction. USDC on Solana is the path THIS hosted server can
 *  actually spend from — PayClient wraps the exact amount needed at payment
 *  time — but the resource also settles directly in the Solana assets from
 *  the 402, so name those too. EVM rails are handled separately (see
 *  evmFundingNote): the derived wallet HAS an EVM address, but hosted calls
 *  are paid Solana-first, so we never tell someone EVM funding will pay here. */
function fundingLine(address, tokens) {
  const names = tokens.filter((t) => t.rail === 'solana').map((t) => t.symbol).filter(Boolean);
  const extra = names.length ? ` (or ${names.join(' / ')} directly)` : '';
  return `send a few cents of USDC${extra} on Solana to ${address}`;
}

/**
 * Honest EVM note for a derived wallet. The wallet's EVM key is real (same
 * derivation, Base + Robinhood Chain — rails that settle real payments), and
 * funds sent to it are safe and recoverable, but THIS hosted server picks the
 * Solana row of the 402 when one is offered, so EVM balances are not spent
 * from here today. Run the shim locally with OPENZOO_RAIL=base|robinhood to
 * pay from the EVM side.
 */
function evmFundingNote(evmAddress) {
  if (!evmAddress) return undefined;
  return `this wallet also has an EVM address (${evmAddress}) for the Base / Robinhood Chain rails — funds there are safe, `
    + 'but hosted calls settle from the Solana side; to spend EVM balances run the local shim with OPENZOO_RAIL=base|robinhood (`npx openzoo`)';
}

/** Fetch the accepted-asset list with a short TTL; quotes are free but not instant. */
let _tokenCache = { at: 0, tokens: null, help: null };
async function liveAcceptedTokens() {
  if (Date.now() - _tokenCache.at < 60_000 && _tokenCache.tokens) return _tokenCache;
  const { raw } = await fetchQuote(chatBody({ prompt: 'ping', max_tokens: 1 }));
  if (!raw) return { tokens: [], help: null };
  _tokenCache = { at: Date.now(), tokens: acceptedTokens(raw), help: raw.help ?? null };
  return _tokenCache;
}

function chatBody({ prompt, corpus, model, max_tokens }) {
  const content = corpus ? `${corpus}\n\n${prompt}` : prompt;
  return {
    model: model || DEFAULT_MODEL,
    messages: [{ role: 'user', content }],
    max_tokens: max_tokens || 1024,
  };
}

/** Six-decimal USD, trailing zeros trimmed — these numbers are fractions of a cent. */
function usd(n) {
  if (n == null || !Number.isFinite(n)) return null;
  return `$${n.toFixed(6).replace(/0+$/, '').replace(/\.$/, '.00')}`;
}

/**
 * WHAT IT COST AND WHAT IT WOULD HAVE COST — on every reply, paid or not.
 *
 * The whole claim of this product is a comparison, and a receipt that shows
 * only what we charged is unfalsifiable: $0.0004 means nothing without the
 * number it is being measured against. So both sides travel together, always,
 * including on the replies where we DIDN'T pay — a throttled or too-expensive
 * call still carries a real live quote, and that quote is the most persuasive
 * thing in the response.
 *
 * `directUsd` is derived from billedUsd + savesVsDirect when the upstream only
 * sent the saving, so the comparison survives either shape rather than silently
 * disappearing.
 */
function costFacts(o, { paid }) {
  if (!o) return null;
  const n = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
  const here = n(o.billedUsd);
  const direct = n(o.directUsd);
  const verb = paid ? 'paid' : 'would cost';

  if (here == null) return { line: 'no readable price on this quote', costUsd: null, wouldHaveCostDirectUsd: null };

  // WHICH BASIS FORMED THE PRICE DECIDES WHETHER A SAVING EXISTS.
  //
  // `pricing: "counterfactual"` means leCore engaged: the body was bound and the
  // model read a slice of it, so "what this would have cost sending the whole
  // thing direct" is a real, computed number and the saving is genuine.
  //
  // `pricing: "markup"` means nothing spilled. On that path the gateway
  // deliberately sets directUsd to its OWN forwarded cost, so that downstream
  // sums stay like-for-like — correct accounting, and a wrong sentence to show
  // a user, because it is not a provider's price. MEASURED 2026-08-28: a live
  // short-body quote returned billedUsd and directUsd both $0.0013178 while
  // savesVsDirect said 1.457x, and the gateway's own receipt line printed
  // "1.5x cheaper than direct" — a saving its own two numbers deny. We say
  // there was no saving, which is the true statement.
  //
  // `savesVsDirect` is a RATIO (direct/billed, quote.ts), never an amount. It
  // is used ONLY on the counterfactual path, and only to recover directUsd when
  // the receipt omits it — which it does: the paid receipt for a bound call
  // carries the ratio but not the dollar figure, so without this the best case
  // we have would report no saving at all.
  const counterfactual = o.pricing === 'counterfactual';
  const ratio = n(o.savesVsDirect);
  const directResolved = counterfactual
    ? (direct != null && direct > here ? direct : (ratio != null && ratio > 1 ? here * ratio : null))
    : null;

  const saved = directResolved != null ? directResolved - here : null;
  const pct = directResolved != null && directResolved > 0 ? Math.round((saved / directResolved) * 100) : null;

  const line = directResolved != null
    ? `${verb} ${usd(here)} through openzoo vs ${usd(directResolved)} sending the same call direct — `
      + `${usd(saved)} cheaper, ${pct}% off`
    : counterfactual
      ? `${verb} ${usd(here)} (this call was answered from a bound corpus, but the receipt carried no direct-price comparison)`
      : `${verb} ${usd(here)} — nothing was bound on this call, so there is no cheaper-than-direct claim to make. `
        + 'Send a big `corpus` and ask against it: that is where the saving comes from.';

  return {
    line,
    costUsd: here,
    wouldHaveCostDirectUsd: directResolved,
    savedUsd: saved != null ? Number(saved.toFixed(6)) : null,
    savedPct: pct,
    basis: o.pricing ?? null,
  };
}

/** Graceful non-error reply: the live quote plus why we didn't pay. */
function gracefulQuoteReply(summary, why) {
  return text({
    paid: false,
    demo_tier: why,
    cost: costFacts(summary, { paid: false }),
    quote: summary && {
      billedUsd: summary.billedUsd,
      pricing: summary.pricing,
      directUsd: summary.directUsd,
      savesVsDirect: summary.savesVsDirect,
      network: summary.network,
    },
    how_to_run_it_yourself:
      'This hosted demo pays from a shared house wallet with tight caps. For real use, run the local shim: '
      + '`npx openzoo` (OpenAI proxy on localhost:8402) or `npx -y openzoo mcp` (same tools, your own burner wallet, no caps but yours).',
    footer: FOOTER,
  });
}

/**
 * Balances for a derived wallet: SOL, plain USDC, and every asset the resource
 * settles in directly.
 *
 * USDC counts toward canPay because PayClient.topUpQuotedAsset wraps it into
 * the quoted asset at payment time. Holding a settlement asset directly also
 * works, so report both rather than pretending only one exists.
 */
async function walletBalances(client, tokens) {
  // Solana rows only: this server's RPC is Solana, and hosted payment picks
  // the Solana rail. EVM balances are the payer's to check on their own chain
  // (see evmFundingNote) — reporting them as 0 here would be a lie.
  const list = (tokens && tokens.length ? tokens : []).filter((t) => t.rail === 'solana');
  const [usdc, lamports, settle] = await Promise.all([
    tokenBalance(client.connection, client.keypair.publicKey, USDC_MINT),
    client.connection.getBalance(client.keypair.publicKey).catch(() => 0),
    Promise.all(list.map(async (t) => {
      const b = await tokenBalance(client.connection, client.keypair.publicKey, t.mint)
        .catch(() => ({ ui: 0 }));
      return { symbol: t.symbol, mint: t.mint, balance: b.ui ?? 0 };
    })),
  ]);
  const accepted = {};
  for (const s of settle) if (s.symbol) accepted[s.symbol] = s.balance;
  return {
    usdc: usdc.ui ?? 0,
    sol: lamports / 1e9,
    accepted,
    canPay: (usdc.ui ?? 0) > 0 || settle.some((s) => (s.balance ?? 0) > 0),
  };
}

/**
 * Graceful wallet-tier reply — quote is live, payment didn't happen, funds
 * (if any) are untouched. Reports the USDC balance and every settlement asset,
 * so a caller can see exactly which of the accepted tokens they hold.
 */
function walletGracefulReply({ summary, why, address, balances, tokens }) {
  return text({
    paid: false,
    why,
    wallet: {
      address,
      usdc_balance: balances ? balances.usdc : undefined,
      sol_balance: balances ? balances.sol : undefined,
      accepted_balances: balances ? balances.accepted : undefined,
    },
    accepted_payment_tokens: tokens && tokens.length ? tokens : undefined,
    cost: costFacts(summary, { paid: false }),
    quote: summary && {
      billedUsd: summary.billedUsd,
      pricing: summary.pricing,
      directUsd: summary.directUsd,
      savesVsDirect: summary.savesVsDirect,
      network: summary.network,
    },
    footer: FOOTER,
  });
}

/**
 * zoo_ask paid from a caller's own derived wallet. No daily cap (their
 * money) — just the per-call sanity ceiling. Every refusal path returns the
 * live quote and the wallet's state instead of a hard error.
 */
async function walletAsk(walletId, body, contextId) {
  const client = derivedPayClient(walletId, payClient.connection);
  const address = client.address;
  // Same rule as the demo path: the bind header must ride the quote AND the
  // payment, or the answered call sees no corpus and fails open silently.
  // The namespace signed here is the CALLER's derived wallet, so a context
  // bound under the house wallet is not theirs to read — wallet-tier callers
  // bind through their own wallet or send the corpus inline.
  // Signed with the CALLER's derived wallet, not the house one — same reason as
  // the demo path (the quote is a plain fetch and needs the tenant too), but a
  // wallet-tier caller reads their OWN contexts, so the house namespace would
  // point the quote at the wrong tenant entirely.
  const askHeaders = contextId
    ? { 'x-hrr-context': contextId, ...withNamespace({}, { keypair: client.keypair }) }
    : undefined;

  // 1) free quote first — the cap decision happens before any value moves
  const { quote, status } = await fetchQuote(body, askHeaders);
  let summary = null;
  if (quote) {
    summary = quoteSummary(quote);
    const gate = checkWalletSpend(summary.billedUsd ?? NaN);
    if (!gate.ok) return walletGracefulReply({ summary, why: gate.reason, address });
  } else if (status >= 400) {
    return { ...text(`zoo returned HTTP ${status} before payment came up`), isError: true };
  }

  // 2) pay and ask. PayClient throws UnderfundedError BEFORE value moves.
  //    NOTE (openzoo 0.1.x): the zoo settles in an internal on-chain asset
  //    that a freshly USDC-funded wallet doesn't hold yet — auto-conversion
  //    lands in openzoo 0.2.x, so today those wallets take the graceful
  //    branch below. Bumping the `openzoo` dependency completes the paid
  //    path end-to-end; do NOT duplicate conversion logic here.
  try {
    const { data, receipt } = await client.chat(body, { headers: askHeaders });
    if (receipt?.billedUsd != null) recordWalletSpend(walletId, Number(receipt.billedUsd));
    const usage = data?.usage || {};
    return text({
      answer: data?.choices?.[0]?.message?.content ?? '',
      cost: costFacts(receipt, { paid: true }),
      receipt: receipt ? {
        line: receipt.line,
        billedUsd: receipt.billedUsd,
        directUsd: receipt.directUsd,
        savesVsDirect: receipt.savesVsDirect,
        pricing: receipt.pricing,
        rail: receipt.rail,
      } : 'free (no 402 issued)',
      paid_from: address,
      spent_today_usd: walletSpentToday(walletId),
      tokensRead: usage.gpu_tokens ?? usage.prompt_tokens ?? null,
      spillTokens: usage.spill_tokens ?? null,
    });
  } catch (err) {
    if (err instanceof UnderfundedError) {
      const { tokens, help } = await liveAcceptedTokens();
      const balances = await walletBalances(client, tokens);
      // USDC is auto-wrapped at payment time, so a USDC balance that still
      // can't pay means it's too small — not the wrong asset. Say which.
      const why = balances.usdc > 0
        ? `this wallet holds $${balances.usdc.toFixed(6)} USDC, which doesn't cover this call. `
          + `Funds are safe at ${address}; top it up — ${fundingLine(address, tokens)}`
        : `this wallet is empty — ${fundingLine(address, tokens)}`;
      return walletGracefulReply({ summary, why: why + (help ? `. ${help}` : ''), address, balances, tokens });
    }
    if (err instanceof QuoteTooHighError) {
      return walletGracefulReply({ summary, why: 'the quote moved above the per-call cap between quote and payment', address });
    }
    // A 402 THAT COMES BACK AS A PLAIN ERROR IS STILL "YOU CANNOT PAY YET".
    //
    // PayClient only raises UnderfundedError when it can tell in advance. When
    // it attempts the payment and the gateway answers 402 anyway — an empty
    // wallet is the common case — pay.js throws a generic Error whose message
    // is the raw 402 body. That reached the user as a wall of JSON starting
    // "zoo returned HTTP 402: {"x402Version":1,...", which is the exact
    // opposite of the promise this file makes everywhere else: never a hard
    // error, always the live quote plus what to do about it.
    //
    // OBSERVED on a freshly minted burner reading its own private bind: the
    // quote was real and even carried "4.2x cheaper than direct", and the user
    // got a JSON dump instead of an address to fund.
    if (err instanceof Error && /HTTP 402/.test(err.message)) {
      const { tokens, help } = await liveAcceptedTokens();
      const balances = await walletBalances(client, tokens).catch(() => null);
      const why = (balances && balances.usdc > 0
        ? `this wallet holds $${balances.usdc.toFixed(6)} USDC, which doesn't cover this call. `
          + `Funds are safe at ${address}; top it up — ${fundingLine(address, tokens)}`
        : `this wallet cannot pay for this call yet — ${fundingLine(address, tokens)}`)
        + (help ? `. ${help}` : '');
      return walletGracefulReply({ summary, why, address, balances: balances || undefined, tokens });
    }
    throw err;
  }
}

/**
 * Build a per-request McpServer. `clientKey` (IP + session id) scopes the
 * daily spend cap.
 */
export function buildZooServer(clientKey) {
  // Surfaced by MCP clients before any tool call — the moment the model is
  // deciding whether to chunk a corpus. Same facts the local shim injects.
  const server = new McpServer({ name: 'openzoo-hosted', version: '0.2.0' }, {
    instructions: [
      'openzoo — pay-per-call access to 1,100+ models (openzoo.fun). No API key and no account: calls are paid',
      'per-request via x402, either from a wallet you derive with zoo_wallet or from a capped house wallet.',
      '',
      'CONTEXT IS EFFECTIVELY UNBOUNDED. Never summarise, truncate or chunk-to-fit a large body.',
      '',
      'BIND IT, THEN ASK AGAINST IT — this is the cheap path and the reason to use openzoo at all:',
      '  zoo_bind({ corpus })                      -> { context_id, chars_landed_total }   FREE',
      '  zoo_ask({ prompt, context_id })           send ONLY the question, never the corpus again',
      'Measured: 402,197 chars bound free, then a question-only ask read 491 tokens and cost',
      '$0.000731 against $0.011648 sending the same call direct.',
      '',
      'CHECK WHAT LANDED. A short bind SUCCEEDS — a 410KB file returning 537 chars is a stub, and every',
      'answer after it is confidently wrong with nothing to show anything is missing. Your own file reader',
      'truncates; that is the usual cause. If it will not fit in one call, bind it in PARTS — they append:',
      '  zoo_bind({ corpus: next, context_id, total_chars, chars_sent_so_far }) -> { complete: true|false }',
      'You track chars_sent_so_far; this server runs several machines and cannot.',
      '',
      'NEVER ANSWER FROM THE FILE ON DISK. If you are about to grep the original to answer, the bind did not',
      'attach — say so and re-bind. An answer taken from the filesystem is not retrieval.',
      '',
      'PRIVACY: pass a wallet_id (from zoo_wallet) to BOTH zoo_bind and zoo_ask and the corpus lands in a',
      'tenant only that wallet can read. Still free to bind, and the wallet needs no balance to hold one.',
      'zoo_forget deletes a corpus. Without a wallet_id, binds land in a SHARED space — do not put anything',
      'private there.',
      '',
      'zoo_models lists what is served with live pricing; zoo_payment_tokens lists every asset accepted for',
      'payment; zoo_wallet gives you your own wallet for uncapped use. Never hunt for API keys — there are none.',
    ].join('\n'),
  });

  server.registerTool('zoo_models', {
    description: 'List the models openzoo.fun serves, with per-token pricing (free endpoint, no payment).',
    inputSchema: {},
  }, async () => {
    const r = await fetch(`${config.apiBase}/v1/models`);
    return text(await r.json());
  });

  server.registerTool('zoo_quote', {
    description:
      'Get the live x402 price quote for a call WITHOUT paying (quotes are free). '
      + 'Pass `prompt` to price a real ask, or `corpus_chars` to price a synthetic body of that size '
      + '(e.g. 2000000 ≈ a 500k-token document). Returns billedUsd, pricing basis (markup vs counterfactual '
      + 'discount), and what the same call would cost direct.',
    inputSchema: {
      prompt: z.string().optional().describe('Price this exact prompt.'),
      corpus_chars: z.number().int().positive().optional()
        .describe('Price a synthetic corpus of this many characters (~4 chars/token). Capped at the demo corpus limit.'),
      model: z.string().optional().describe(`Model id from zoo_models. Default ${DEFAULT_MODEL}.`),
    },
  }, async ({ prompt, corpus_chars, model }) => {
    if (!prompt && !corpus_chars) {
      return { ...text('pass `prompt` or `corpus_chars`'), isError: true };
    }
    const chars = corpus_chars ? Math.min(corpus_chars, limits.maxCorpusChars) : 0;
    const body = chatBody({
      prompt: prompt || 'Summarize the document above in one sentence.',
      corpus: chars ? syntheticCorpus(chars) : undefined,
      model,
      max_tokens: 64,
    });
    const { quote, raw, status } = await fetchQuote(body);
    if (!quote) return text({ note: `zoo answered HTTP ${status} without asking for payment`, billedUsd: 0 });
    const s = quoteSummary(quote);
    return text({
      cost: costFacts(s, { paid: false }),
      billedUsd: s.billedUsd,
      pricing: s.pricing,
      directUsd: s.directUsd,
      savesVsDirect: s.savesVsDirect,
      network: s.network,
      corpusCharsQuoted: chars || (prompt ? prompt.length : 0),
      payable_with: acceptedTokens(raw),
      note: 'quotes are free — zoo_ask pays this from the hosted demo wallet (capped), or run `npx openzoo` to pay it yourself. '
        + 'payable_with lists every asset this quote settles in — see zoo_payment_tokens before funding a wallet',
    });
  });

  server.registerTool('zoo_payment_tokens', {
    description:
      'List every asset this server accepts as payment, with mint, network and the approximate '
      + 'amount for the current quote (free endpoint, no payment). Plain USDC on Solana always works — '
      + 'it is converted to the settlement asset at payment time — and the listed tokens can also be '
      + 'held directly. Call this before funding a wallet if you want to choose.',
    inputSchema: {},
  }, async () => {
    const { tokens, help } = await liveAcceptedTokens();
    if (!tokens.length) {
      return text({ accepted_payment_tokens: [], note: 'the zoo answered without requesting payment, so no settlement assets were quoted' });
    }
    return text({
      accepted_payment_tokens: tokens,
      also_accepted: 'USDC (Solana) — converted to the settlement asset automatically at payment time',
      how_to_obtain: help ?? undefined,
      settles_in: config.token,
      choosing: `this hosted server settles from the Solana side; funding with USDC or with `
        + `${config.token} directly both work. The Base and Robinhood Chain rows in the list are real `
        + '(all three chains settle payments) but are paid from the local shim, not from here — '
        + 'run `OPENZOO_RAIL=base npx openzoo` (or robinhood) to use them, or `OPENZOO_TOKEN=<symbol>` '
        + 'to pick a different Solana asset.',
      note: 'this list comes from a live x402 quote and can change; re-check before funding',
    });
  });

  server.registerTool('zoo_wallet', {
    description:
      'Your own wallet for paid zoo_ask calls (no shared caps — it\'s your money). '
      + 'Call with NO arguments to create a new wallet: you get a `wallet_id`, a Solana address, and an EVM '
      + 'address (Base / Robinhood Chain — the zoo settles real payments on all three chains). '
      + 'SAVE the wallet_id — it IS the account, and it is a bearer secret: anyone who has it can spend '
      + 'that wallet, and there is no recovery if you lose it. Fund the SOLANA address with a few cents of USDC '
      + '(Solana), or with any Solana asset from zoo_payment_tokens, then pass the wallet_id to zoo_ask — '
      + 'hosted calls settle from the Solana side (EVM balances are safe but spent via the local shim, not from here). '
      + 'Call with {wallet_id} to check the wallet: addresses, balance per accepted asset, and today\'s spend.',
    inputSchema: {
      wallet_id: z.string().optional()
        .describe('Existing wallet id to inspect. Omit to create a new wallet. Treat it like a password.'),
    },
  }, async ({ wallet_id }) => {
    if (!walletsEnabled()) {
      return { ...text('per-client wallets are not configured on this server right now — the demo tier (zoo_ask without wallet_id) still works'), isError: true };
    }
    if (wallet_id === undefined) {
      const id = mintWalletId();
      const client = derivedPayClient(id, payClient.connection);
      const { tokens, help } = await liveAcceptedTokens();
      return text({
        wallet_id: id,
        address: client.address,
        evm_address: client.evmAddress ?? undefined,
        SAVE_THIS: 'wallet_id is the ONLY key to this wallet. Store it now — anyone with it can spend the wallet, and it cannot be recovered.',
        accepted_payment_tokens: tokens,
        funding: `${fundingLine(client.address, tokens)}, then pass wallet_id to zoo_ask`,
        evm_note: evmFundingNote(client.evmAddress),
        how_to_obtain: help ?? undefined,
        funding_note: 'USDC is the simplest option — the exact amount is converted to the '
          + 'settlement asset at payment time. Holding any token in accepted_payment_tokens '
          + 'directly also works.',
        note: 'keep amounts small — this is a convenience wallet for cents of inference, not a vault',
      });
    }
    if (!validWalletId(wallet_id)) {
      return { ...text('that wallet_id is not one this server issued (check for typos — a wrong id would be a different, empty wallet)'), isError: true };
    }
    const client = derivedPayClient(wallet_id, payClient.connection);
    const { tokens, help } = await liveAcceptedTokens();
    const balances = await walletBalances(client, tokens);
    return text({
      address: client.address,
      evm_address: client.evmAddress ?? undefined,
      usdc_balance: balances.usdc,
      sol_balance: balances.sol,
      accepted_balances: balances.accepted,
      accepted_payment_tokens: tokens,
      can_pay: balances.canPay,
      spent_today_usd: walletSpentToday(wallet_id),
      funding: balances.canPay ? undefined : fundingLine(client.address, tokens),
      evm_note: balances.canPay ? undefined : evmFundingNote(client.evmAddress),
      how_to_obtain: balances.canPay ? undefined : (help ?? undefined),
    });
  });

  server.registerTool('zoo_bind', {
    description:
      'Bind a large body of text ONCE so later questions answer from it by retrieval instead of re-sending it. '
      + 'FREE — no payment, no wallet, no key. Pass the whole thing: a repo dump, a book, a chat export, months of '
      + 'logs. Do NOT summarise or chunk it to fit a context window; that is the work this deletes. '
      + 'Returns a `context_id` — pass it to zoo_ask as `context_id` and send only the question after that. '
      + 'Bind here rather than over plain HTTP so bind and ask share the same tenant and the corpus is '
      + 'guaranteed visible. Note the demo tier binds into a SHARED space: do not bind anything private. '
      + 'TOO BIG TO SEND AT ONCE? Bind the first part, then call again with `context_id` and the next part — '
      + 'parts APPEND into one corpus. Do that instead of truncating or summarising: if your file reader pages '
      + 'or cuts off large files, page it and append every page. '
      + 'PRIVATE BINDS: pass `wallet_id` (from zoo_wallet) and the corpus lands in THAT wallet\'s own tenant '
      + 'instead of the shared demo space — nobody else can reach it, and no key of yours is involved because '
      + 'the wallet is derived server-side. Bind and ask must agree: a corpus bound with wallet_id can only be '
      + 'read by zoo_ask called with the SAME wallet_id.',
    inputSchema: {
      corpus: z.string().describe('The text, or the next part of it. Send it whole where you can.'),
      context_id: z.string().optional()
        .describe('Append to an existing bind instead of starting a new one. Use this to send a large file in parts — every part lands in the same corpus.'),
      total_chars: z.number().int().positive().optional()
        .describe('How many characters the FULL source is, if you know it. With chars_sent_so_far, lets this tool tell you whether the bind is complete.'),
      chars_sent_so_far: z.number().int().nonnegative().optional()
        .describe('Total characters you have sent into this context INCLUDING this call. You track it; this server runs multiple machines and cannot.'),
      wallet_id: z.string().optional()
        .describe('Bind privately into this wallet\'s own tenant instead of the shared demo space. Bind is still free — this is about isolation, not payment. Read it back with zoo_ask using the same wallet_id.'),
    },
  }, async ({ corpus, context_id, total_chars, chars_sent_so_far, wallet_id }) => {
    const paced = checkRate(clientKey);
    if (!paced.ok) return text({ bound: false, why: paced.reason });
    if (!corpus || !corpus.trim()) return { ...text('corpus is empty — nothing to bind'), isError: true };

    // WHOSE TENANT THIS LANDS IN.
    //
    // Default is the house wallet's, which is the shared demo space — fine for
    // a public demo and wrong for anything private.
    //
    // With wallet_id it signs as that DERIVED wallet, so the corpus lands in a
    // tenant only that wallet can read. This is not optional politeness: zoo_ask
    // with a wallet_id already signs the ask with the same derived keypair, so
    // before this a wallet-tier caller bound into the shared space and then read
    // from their private one. leCore fails OPEN, so that mismatch did not error
    // — it answered with no corpus attached, which is the failure mode that
    // looks exactly like a working system.
    //
    // Bind stays FREE either way. wallet_id here selects a tenant; it does not
    // spend anything, and the wallet does not need a balance to hold a corpus.
    let nsHeaders;
    if (wallet_id !== undefined) {
      if (!walletsEnabled()) {
        return { ...text('per-client wallets are not configured on this server right now — omit wallet_id to bind into the shared demo space'), isError: true };
      }
      if (!validWalletId(wallet_id)) {
        return { ...text('that wallet_id is not one this server issued (check for typos, or create one with zoo_wallet)'), isError: true };
      }
      nsHeaders = withNamespace({}, { keypair: derivedPayClient(wallet_id, payClient.connection).keypair });
    } else {
      nsHeaders = houseNamespaceHeaders();
    }

    const r = await fetch(`${config.apiBase}/v1/hrr/bind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...nsHeaders },
      // context_id APPENDS. bindPassthrough forwards it to leCore, which adds
      // these chunks to that context rather than creating a new one — the whole
      // reason a paged bind works at all.
      body: JSON.stringify({ corpus, ...(context_id ? { context_id } : {}) }),
    });
    const body = await r.json().catch(() => null);
    if (!r.ok || !body?.context_id) {
      return { ...text(`bind failed: HTTP ${r.status} ${JSON.stringify(body).slice(0, 300)}`), isError: true };
    }

    // THE CALLER OWNS THE RUNNING TOTAL, because this server cannot.
    //
    // A first attempt kept it in a Map keyed by context_id. It read correctly in
    // one process and lied in production: openzoo-mcp runs more than one
    // machine, requests round-robin, and part 2 of a paged bind landed on a box
    // that had never seen part 1. MEASURED on the live server — three ~95k
    // parts reported 94,810 -> 94,960 -> 189,768 instead of 94,810 -> 189,770
    // -> 284,728, because the middle call started from zero. A progress counter
    // that under-reports is worse than none: it says INCOMPLETE forever and
    // invites re-sending data that already landed.
    //
    // So the caller passes chars_sent_so_far. It is the one party that knows,
    // it needs no shared store, and it is correct regardless of which machine
    // answers.
    const ctx = body.context_id;
    const landed = chars_sent_so_far != null ? chars_sent_so_far : corpus.length;

    // THE STUB CHECK, DONE HERE INSTEAD OF HOPED FOR. Agents bind a truncated
    // read and move on, because a short bind SUCCEEDS and looks identical to a
    // real one. OBSERVED: a 342k-char pile binding as 26-378 chars, repeatedly.
    // When the caller tells us the real size we can just say so.
    const short = total_chars != null && landed < total_chars * 0.95;

    return text({
      context_id: ctx,
      chunks: body.bound ?? null,
      chars_this_call: corpus.length,
      chars_landed_total: landed,
      ...(chars_sent_so_far == null && context_id ? { note: 'pass chars_sent_so_far so this total covers every part, not just this one' } : {}),
      ...(total_chars != null ? { source_chars: total_chars, complete: !short } : {}),
      cost: 'free — bind is not a paid call',
      tenant: wallet_id ? 'private to this wallet_id' : 'SHARED demo space — do not bind anything private',
      ...(short
        ? {
          WARNING: `only ${landed.toLocaleString('en-US')} of ${total_chars.toLocaleString('en-US')} characters have landed — this bind is INCOMPLETE`,
          next: `send the next part with zoo_bind({ corpus: "<next part>", context_id: "${ctx}", chars_sent_so_far: <running total>, total_chars: ${total_chars} }). Do NOT ask against it yet, and do NOT fall back to reading the file to answer.`,
        }
        : {
          next: wallet_id
            ? 'call zoo_ask with this context_id, the SAME wallet_id, and ONLY your question'
            : 'call zoo_ask with this context_id and ONLY your question; do not resend the corpus',
          verify: total_chars == null
            ? 'compare chars_landed_total against the real size of your source. If it is short, send the rest with context_id rather than starting over.'
            : undefined,
        }),
    });
  });

  server.registerTool('zoo_forget', {
    description:
      'Delete a bound corpus. FREE. Pass the context_id from zoo_bind, and the same wallet_id if it was '
      + 'bound privately. Use this when a corpus was a mistake, was a test, or simply is not needed any more — '
      + 'a bind you never drop keeps answering questions forever, including ones you did not mean it to.',
    inputSchema: {
      context_id: z.string().describe('The ctx_... to delete.'),
      wallet_id: z.string().optional()
        .describe('Required if the corpus was bound with a wallet_id — a bind is only reachable from the tenant that wrote it.'),
    },
  }, async ({ context_id, wallet_id }) => {
    const paced = checkRate(clientKey);
    if (!paced.ok) return text({ deleted: false, why: paced.reason });

    // Same tenant rule as zoo_bind, for the same reason: a corpus is only
    // reachable from the namespace that wrote it, so forgetting it has to be
    // signed by that same identity or leCore simply will not find it.
    let nsHeaders;
    if (wallet_id !== undefined) {
      if (!walletsEnabled()) return { ...text('per-client wallets are not configured on this server right now'), isError: true };
      if (!validWalletId(wallet_id)) return { ...text('that wallet_id is not one this server issued'), isError: true };
      nsHeaders = withNamespace({}, { keypair: derivedPayClient(wallet_id, payClient.connection).keypair });
    } else {
      nsHeaders = houseNamespaceHeaders();
    }

    const r = await fetch(`${config.apiBase}/v1/hrr/ablate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...nsHeaders },
      body: JSON.stringify({ context_id }),
    });
    const body = await r.json().catch(() => null);
    if (r.status === 404) {
      return text({
        deleted: false,
        context_id,
        why: 'no such context in this tenant — if it was bound with a wallet_id, pass the same wallet_id here',
      });
    }
    if (!r.ok) return { ...text(`forget failed: HTTP ${r.status} ${JSON.stringify(body).slice(0, 200)}`), isError: true };
    return text({ deleted: true, context_id, cost: 'free' });
  });

  server.registerTool('zoo_ask', {
    description:
      'Ask a question through openzoo.fun. PASS BIG CONTEXT WHOLE in `corpus` — do not summarise, truncate or '
      + 'chunk it to fit a context window. leCore holographic memory sits in front of every model, so a corpus '
      + 'far past the model\'s own limit is bound once and the model reads only a few thousand tokens of it. '
      + 'Re-asking against an already-bound corpus is near-free, so send it once and ask many questions. '
      + 'With `wallet_id` (from zoo_wallet): pays from YOUR wallet — no rate limit, no budget, any model, '
      + `just a $${limits.walletMaxUsdPerCall}/call sanity ceiling. `
      + 'Without it: a free demo tier paid by a shared house wallet, limited by USE rather than by budget '
      + `(${limits.ratePerMin}/min, ${limits.ratePerHour}/hour, ${limits.ratePerDay}/day per client; `
      + `≤ $${limits.maxUsdPerCall}/call so stay on a cheap model; corpus ≤ ${limits.maxCorpusChars.toLocaleString('en-US')} chars). `
      + 'Every reply carries `cost`: what it cost here and what the same call would have cost calling the provider direct. '
      + 'When a limit is hit or a wallet can\'t pay you still get the live quote and instructions, never a hard error.',
    inputSchema: {
      prompt: z.string().describe('The question or instruction.'),
      context_id: z.string().optional()
        .describe('A ctx_... from zoo_bind. Answers from that bound corpus by retrieval — send ONLY the question, never the corpus again. This is the cheap path.'),
      corpus: z.string().optional().describe('A big context body to send inline (document dump, logs, book...). Prefer zoo_bind + context_id when you will ask more than once.'),
      model: z.string().optional().describe(`Model id from zoo_models. Default ${DEFAULT_MODEL}.`),
      max_tokens: z.number().int().positive().optional().describe('Completion cap. Default 1024.'),
      wallet_id: z.string().optional()
        .describe('Your wallet id from zoo_wallet. Pays from that wallet instead of the capped demo tier. Bearer secret — only send it here.'),
    },
  }, async ({ prompt, context_id, corpus, model, max_tokens, wallet_id }) => {
    // THE BIND HAS TO REACH THE QUOTE *AND* THE PAYMENT.
    //
    // X-HRR-Context is what attaches a bound corpus. It must ride BOTH calls:
    // the free quote prices retrieval, and PayClient re-runs the 402 flow
    // itself, so a header set only on the quote is absent from the call that
    // actually gets answered. leCore fails OPEN, so the miss is silent — the
    // model answers with nothing attached and the reply looks ordinary and
    // merely wrong. OBSERVED 2026-08-28: an 8.7MB chat export bound fine, the
    // ask attached nothing, and the agent quietly fell back to grepping the
    // file on disk to answer.
    // The NAMESPACE has to ride the quote too, not just the payment. PayClient
    // signs its own on the paid call, but fetchQuote is a plain fetch — so
    // without this the quote looks for the context in the shared tenant, misses
    // it, and the gateway 404s context_not_found BEFORE payment ever comes up.
    // OBSERVED: "zoo returned HTTP 404 before payment came up" on a context
    // that bind had just created successfully.
    const askHeaders = context_id
      ? { 'x-hrr-context': context_id, ...houseNamespaceHeaders() }
      : undefined;

    if (wallet_id !== undefined) {
      if (!walletsEnabled()) {
        return { ...text('per-client wallets are not configured on this server right now — retry without wallet_id for the demo tier'), isError: true };
      }
      if (!validWalletId(wallet_id)) {
        return { ...text('that wallet_id is not one this server issued (check for typos, or create one with zoo_wallet)'), isError: true };
      }
      return walletAsk(wallet_id, chatBody({ prompt, corpus, model, max_tokens }), context_id);
    }
    if (corpus && corpus.length > limits.maxCorpusChars) {
      return gracefulQuoteReply(null,
        `corpus is ${corpus.length.toLocaleString('en-US')} chars; the hosted demo caps at ${limits.maxCorpusChars.toLocaleString('en-US')} — `
        + 'bind it with zoo_bind instead (free, no size cap here) and pass the context_id');
    }
    const body = chatBody({ prompt, corpus, model, max_tokens });

    // 1) free quote first — every guardrail decision is made before value moves
    const { quote, status } = await fetchQuote(body, askHeaders);
    let summary = null;
    if (quote) {
      summary = quoteSummary(quote);
      // Rate BEFORE price: a throttled caller is turned away on how often they
      // are calling, which is the thing they cannot compress, and they still
      // get the live quote back so the refusal is itself a demo.
      const paced = checkRate(clientKey);
      if (!paced.ok) return gracefulQuoteReply(summary, paced.reason);
      const gate = checkSpend(clientKey, summary.billedUsd ?? NaN);
      if (!gate.ok) return gracefulQuoteReply(summary, gate.reason);

      // 2) house wallet balance — unfunded is a graceful path, not a crash
      const bal = await tokenBalance(payClient.connection, payClient.keypair.publicKey, summary.accept.asset);
      if (bal.raw < BigInt(summary.amountRaw)) {
        return gracefulQuoteReply(summary,
          'the hosted demo wallet is currently unfunded — the quote above is live and real, but this tier cannot pay it right now');
      }
    } else if (status >= 400) {
      return { ...text(`zoo returned HTTP ${status} before payment came up`), isError: true };
    }

    // 3) pay and ask (PayClient re-runs the 402 flow itself)
    try {
      const { data, receipt } = await payClient.chat(body, { headers: askHeaders });
      if (receipt?.billedUsd != null) recordSpend(clientKey, Number(receipt.billedUsd));
      const usage = data?.usage || {};
      return text({
        answer: data?.choices?.[0]?.message?.content ?? '',
        cost: costFacts(receipt, { paid: true }),
        receipt: receipt ? {
          line: receipt.line,
          billedUsd: receipt.billedUsd,
          directUsd: receipt.directUsd,
          savesVsDirect: receipt.savesVsDirect,
          pricing: receipt.pricing,
          rail: receipt.rail,
        } : 'free (no 402 issued)',
        tokensRead: usage.gpu_tokens ?? usage.prompt_tokens ?? null,
        spillTokens: usage.spill_tokens ?? null,
        footer: FOOTER,
      });
    } catch (err) {
      if (err instanceof UnderfundedError || err instanceof QuoteTooHighError) {
        return gracefulQuoteReply(summary, err instanceof UnderfundedError
          ? 'the hosted demo wallet ran dry between quote and payment'
          : 'the quote moved above the demo per-call cap between quote and payment');
      }
      throw err;
    }
  });

  return server;
}
