/**
 * Bootstrap: materialize the house wallet + env BEFORE the openzoo lib's
 * config.js is imported (it reads process.env at import time), then start
 * the HTTP server. Keep this file dependency-free.
 *
 * WALLET_JSON (Fly secret) holds the house wallet in the shim's v2 format:
 *   { "solana": [64 secret-key bytes], "evm": "0x<32-byte hex>" }
 * It is written to a runtime-only file (never in the repo/image) so
 * openzoo/lib/wallet.js can load it unchanged.
 */
import fs from 'node:fs';
import path from 'node:path';

const walletPath = process.env.OPENZOO_WALLET || '/tmp/openzoo-house-wallet.json';
if (process.env.WALLET_JSON) {
  fs.mkdirSync(path.dirname(walletPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(walletPath, process.env.WALLET_JSON, { mode: 0o600 });
} else if (!fs.existsSync(walletPath)) {
  console.error('openzoo-mcp: WALLET_JSON not set — a throwaway wallet will be generated (unfunded; zoo_ask serves quotes only)');
}
process.env.OPENZOO_WALLET = walletPath;

// Shim-side per-call backstop. Two tiers share one PayClient code path, so
// this is set to the LARGER (wallet-tier) cap; the tighter demo cap is
// enforced by caps.js checkSpend before any demo payment is attempted.
process.env.OPENZOO_MAX_USD_PER_CALL =
  process.env.WALLET_MAX_USD_PER_CALL || '0.50';

// MASTER_SEED (Fly secret) powers deterministic per-client wallets
// (lib/wallets.js). Absent → zoo_wallet degrades gracefully; demo tier
// unaffected. NEVER log or echo its value.
if (!process.env.MASTER_SEED) {
  console.error('openzoo-mcp: MASTER_SEED not set — per-client wallets disabled (zoo_wallet will say so); demo tier still works');
}

await import('./server.js');
