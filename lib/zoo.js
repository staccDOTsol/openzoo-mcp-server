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
import { parse402, pickAccept, tokenBalance } from 'openzoo/lib/x402.js';
import {
  checkSpend, recordSpend, limits,
  checkWalletSpend, recordWalletSpend, walletSpentToday,
} from './caps.js';
import { walletsEnabled, mintWalletId, validWalletId, derivedPayClient } from './wallets.js';

const DEFAULT_MODEL = process.env.OPENZOO_DEMO_MODEL || 'nvidia/nemotron-3.5-lightning';
const FOOTER = 'unmetered? run `npx openzoo` locally — keys stay yours';

/** Mainnet USDC — the only currency we ever talk about with users. */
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

/** POST the body unpaid and return the parsed 402 quote, or null if it ran free. */
async function fetchQuote(bodyObj) {
  const r = await fetch(`${config.apiBase}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bodyObj),
  });
  if (r.status !== 402) {
    await r.text().catch(() => {}); // drain
    return { quote: null, status: r.status };
  }
  return { quote: parse402(await r.json()), status: 402 };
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

function chatBody({ prompt, corpus, model, max_tokens }) {
  const content = corpus ? `${corpus}\n\n${prompt}` : prompt;
  return {
    model: model || DEFAULT_MODEL,
    messages: [{ role: 'user', content }],
    max_tokens: max_tokens || 1024,
  };
}

/** Graceful non-error reply: the live quote plus why we didn't pay. */
function gracefulQuoteReply(summary, why) {
  return text({
    paid: false,
    demo_tier: why,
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

/** USDC + SOL balances for a derived wallet (plain USD-speak only). */
async function walletBalances(client) {
  const [usdc, lamports] = await Promise.all([
    tokenBalance(client.connection, client.keypair.publicKey, USDC_MINT),
    client.connection.getBalance(client.keypair.publicKey).catch(() => 0),
  ]);
  return { usdc: usdc.ui ?? 0, sol: lamports / 1e9 };
}

/**
 * Graceful wallet-tier reply — quote is live, payment didn't happen, funds
 * (if any) are untouched. Only ever talks in USDC/USD; the on-chain assets
 * the zoo settles in are internal plumbing and never surface here.
 */
function walletGracefulReply({ summary, why, address, balances }) {
  return text({
    paid: false,
    why,
    wallet: {
      address,
      usdc_balance: balances ? balances.usdc : undefined,
      sol_balance: balances ? balances.sol : undefined,
    },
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
async function walletAsk(walletId, body) {
  const client = derivedPayClient(walletId, payClient.connection);
  const address = client.address;

  // 1) free quote first — the cap decision happens before any value moves
  const { quote, status } = await fetchQuote(body);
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
    const { data, receipt } = await client.chat(body);
    if (receipt?.billedUsd != null) recordWalletSpend(walletId, Number(receipt.billedUsd));
    const usage = data?.usage || {};
    return text({
      answer: data?.choices?.[0]?.message?.content ?? '',
      receipt: receipt ? {
        line: receipt.line,
        billedUsd: receipt.billedUsd,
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
      const balances = await walletBalances(client);
      const why = balances.usdc > 0
        ? `your wallet holds $${balances.usdc} in USDC — the payment flow that spends it directly is completing rollout today. Funds are safe at ${address}; retry shortly`
        : `this wallet is unfunded — send a few cents of USDC (Solana network) to ${address}`;
      return walletGracefulReply({ summary, why, address, balances });
    }
    if (err instanceof QuoteTooHighError) {
      return walletGracefulReply({ summary, why: 'the quote moved above the per-call cap between quote and payment', address });
    }
    throw err;
  }
}

/**
 * Build a per-request McpServer. `clientKey` (IP + session id) scopes the
 * daily spend cap.
 */
export function buildZooServer(clientKey) {
  const server = new McpServer({ name: 'openzoo-hosted', version: '0.2.0' });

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
    const { quote, status } = await fetchQuote(body);
    if (!quote) return text({ note: `zoo answered HTTP ${status} without asking for payment`, billedUsd: 0 });
    const s = quoteSummary(quote);
    return text({
      billedUsd: s.billedUsd,
      pricing: s.pricing,
      directUsd: s.directUsd,
      savesVsDirect: s.savesVsDirect,
      network: s.network,
      corpusCharsQuoted: chars || (prompt ? prompt.length : 0),
      note: 'quotes are free — zoo_ask pays this from the hosted demo wallet (capped), or run `npx openzoo` to pay it yourself',
    });
  });

  server.registerTool('zoo_wallet', {
    description:
      'Your own wallet for paid zoo_ask calls (no shared caps — it\'s your money). '
      + 'Call with NO arguments to create a new wallet: you get a `wallet_id` and a Solana address. '
      + 'SAVE the wallet_id — it IS the account, and it is a bearer secret: anyone who has it can spend '
      + 'that wallet, and there is no recovery if you lose it. Fund the address with a few cents of USDC '
      + '(Solana) and pass the wallet_id to zoo_ask. '
      + 'Call with {wallet_id} to check the wallet: address, USDC/SOL balances, and today\'s spend.',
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
      return text({
        wallet_id: id,
        address: client.address,
        SAVE_THIS: 'wallet_id is the ONLY key to this wallet. Store it now — anyone with it can spend the wallet, and it cannot be recovered.',
        funding: `send a few cents of USDC (Solana network) to ${client.address}, then pass wallet_id to zoo_ask`,
        note: 'keep amounts small — this is a convenience wallet for cents of inference, not a vault',
      });
    }
    if (!validWalletId(wallet_id)) {
      return { ...text('that wallet_id is not one this server issued (check for typos — a wrong id would be a different, empty wallet)'), isError: true };
    }
    const client = derivedPayClient(wallet_id, payClient.connection);
    const balances = await walletBalances(client);
    return text({
      address: client.address,
      usdc_balance: balances.usdc,
      sol_balance: balances.sol,
      spent_today_usd: walletSpentToday(wallet_id),
      funding: balances.usdc > 0 ? undefined : `send a few cents of USDC (Solana network) to ${client.address}`,
    });
  });

  server.registerTool('zoo_ask', {
    description:
      'Ask a question through openzoo.fun. The zoo puts leCore holographic memory in front of every model, '
      + 'so `corpus` can be a huge text body the model itself would refuse — the zoo spills it and the model '
      + 'reads only a few thousand tokens. '
      + 'With `wallet_id` (from zoo_wallet): pays from YOUR wallet — no daily cap, just a '
      + `$${limits.walletMaxUsdPerCall}/call sanity ceiling. `
      + 'Without it: free demo tier paid by a shared house wallet '
      + `(caps: $${limits.maxUsdPerCall}/call, $${limits.clientDailyUsd}/client/day, `
      + `$${limits.globalDailyUsd}/day global, corpus ≤ ${limits.maxCorpusChars.toLocaleString('en-US')} chars). `
      + 'When a cap is hit or a wallet can\'t pay you still get the live quote and instructions, never a hard error.',
    inputSchema: {
      prompt: z.string().describe('The question or instruction.'),
      corpus: z.string().optional().describe('Optional big context body (document dump, logs, book...). Placed before the prompt.'),
      model: z.string().optional().describe(`Model id from zoo_models. Default ${DEFAULT_MODEL}.`),
      max_tokens: z.number().int().positive().optional().describe('Completion cap. Default 1024.'),
      wallet_id: z.string().optional()
        .describe('Your wallet id from zoo_wallet. Pays from that wallet instead of the capped demo tier. Bearer secret — only send it here.'),
    },
  }, async ({ prompt, corpus, model, max_tokens, wallet_id }) => {
    if (wallet_id !== undefined) {
      if (!walletsEnabled()) {
        return { ...text('per-client wallets are not configured on this server right now — retry without wallet_id for the demo tier'), isError: true };
      }
      if (!validWalletId(wallet_id)) {
        return { ...text('that wallet_id is not one this server issued (check for typos, or create one with zoo_wallet)'), isError: true };
      }
      return walletAsk(wallet_id, chatBody({ prompt, corpus, model, max_tokens }));
    }
    if (corpus && corpus.length > limits.maxCorpusChars) {
      return gracefulQuoteReply(null,
        `corpus is ${corpus.length.toLocaleString('en-US')} chars; the hosted demo caps at ${limits.maxCorpusChars.toLocaleString('en-US')}`);
    }
    const body = chatBody({ prompt, corpus, model, max_tokens });

    // 1) free quote first — every guardrail decision is made before value moves
    const { quote, status } = await fetchQuote(body);
    let summary = null;
    if (quote) {
      summary = quoteSummary(quote);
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
      const { data, receipt } = await payClient.chat(body);
      if (receipt?.billedUsd != null) recordSpend(clientKey, Number(receipt.billedUsd));
      const usage = data?.usage || {};
      return text({
        answer: data?.choices?.[0]?.message?.content ?? '',
        receipt: receipt ? {
          line: receipt.line,
          billedUsd: receipt.billedUsd,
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
