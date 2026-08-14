/**
 * Deterministic per-client wallets — no database.
 *
 * Every wallet is derived on the fly from ONE master secret:
 *
 *   MASTER_SEED (Fly secret)  --HKDF-SHA256-->  per-wallet keys
 *     ikm  = MASTER_SEED bytes
 *     salt = "openzoo-mcp-wallets-v1"
 *     info = "sol|<wallet_id>"  -> 32-byte ed25519 seed  -> Solana Keypair
 *     info = "evm|<wallet_id>"  -> 32-byte secp256k1 key -> EVM private key
 *
 * `wallet_id` is an opaque bearer token minted server-side:
 *   base58( 18 random bytes || first 4 bytes of HMAC-SHA256(MASTER_SEED, payload) )
 * ≈ 30 chars. The keyed checksum means (a) typo'd / made-up ids are rejected
 * instead of silently deriving a phantom wallet someone could fund and lose,
 * and (b) ids can't be minted offline by third parties.
 *
 * SECURITY MODEL — read before touching:
 *   - wallet_id IS the account. Anyone holding it can spend that wallet.
 *     It is a bearer secret; treat it like an API key in every log/copy path.
 *   - Loss of MASTER_SEED = loss of ALL custodial funds (every derived key
 *     becomes uncomputable). Back it up before any rotation.
 *   - Rotating MASTER_SEED strands every previously-funded wallet AND
 *     invalidates every issued wallet_id (keyed checksum). If rotation is
 *     ever needed, sweep funds out of derived wallets first.
 *   - Keep amounts small in all user-facing copy: these are custodial
 *     convenience wallets for cents, not a vault.
 */
import crypto from 'node:crypto';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { PayClient } from 'openzoo/lib/pay.js';

const SALT = 'openzoo-mcp-wallets-v1';
const ID_PAYLOAD_BYTES = 18;
const ID_CHECK_BYTES = 4;

const masterSeed = process.env.MASTER_SEED
  ? Buffer.from(process.env.MASTER_SEED, 'utf8')
  : null;

/** Per-client wallets are only available when the Fly secret is set. */
export function walletsEnabled() {
  return masterSeed !== null;
}

function checksum(payload) {
  return crypto.createHmac('sha256', masterSeed)
    .update('openzoo-wallet-id-check')
    .update(payload)
    .digest()
    .subarray(0, ID_CHECK_BYTES);
}

/** Mint a NEW opaque wallet_id (bearer secret — the caller must save it). */
export function mintWalletId() {
  if (!walletsEnabled()) throw new Error('MASTER_SEED not configured');
  const payload = crypto.randomBytes(ID_PAYLOAD_BYTES);
  return bs58.encode(Buffer.concat([payload, checksum(payload)]));
}

/**
 * Validate a caller-supplied wallet_id. Returns true only for ids this
 * server minted (constant-time checksum compare).
 */
export function validWalletId(id) {
  if (!walletsEnabled() || typeof id !== 'string') return false;
  let bytes;
  try {
    bytes = Buffer.from(bs58.decode(id.trim()));
  } catch {
    return false;
  }
  if (bytes.length !== ID_PAYLOAD_BYTES + ID_CHECK_BYTES) return false;
  const payload = bytes.subarray(0, ID_PAYLOAD_BYTES);
  const check = bytes.subarray(ID_PAYLOAD_BYTES);
  return crypto.timingSafeEqual(check, checksum(payload));
}

function hkdf32(info) {
  return Buffer.from(crypto.hkdfSync('sha256', masterSeed, SALT, info, 32));
}

/** Derive the (Solana keypair, EVM key) pair for a wallet_id. Pure function of MASTER_SEED. */
export function deriveWallet(walletId) {
  const keypair = Keypair.fromSeed(hkdf32(`sol|${walletId}`));
  const evmPrivateKey = `0x${hkdf32(`evm|${walletId}`).toString('hex')}`;
  return { keypair, evmPrivateKey };
}

/**
 * A PayClient bound to a derived keypair, sharing the singleton's RPC
 * connection. Built with Object.create so the PayClient constructor's
 * loadOrCreateWallet() (house-wallet disk read) never runs — the derived
 * key exists only in memory, never on disk.
 */
export function derivedPayClient(walletId, sharedConnection) {
  const { keypair, evmPrivateKey } = deriveWallet(walletId);
  const client = Object.create(PayClient.prototype);
  client.keypair = keypair;
  client.evmPrivateKey = evmPrivateKey;
  client.walletCreated = false;
  client.walletPath = null;
  client.connection = sharedConnection;
  client.receipts = [];
  client.allowRH = process.env.OPENZOO_ENABLE_RH === '1';
  return client;
}
