/**
 * Streamable HTTP MCP endpoint for openzoo.fun — https://mcp.openzoo.fun/mcp
 *
 * Stateless mode: each POST builds a fresh McpServer + transport (the
 * pattern claude.ai custom connectors and other remote MCP clients expect
 * from a no-auth server). The PayClient underneath is a singleton, so the
 * house wallet, RPC connection, and mint cache are shared.
 */
import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildZooServer, payClient } from './lib/zoo.js';
import { capsSnapshot } from './lib/caps.js';
import { walletsEnabled } from './lib/wallets.js';

const app = express();
app.set('trust proxy', true); // Fly edge sets X-Forwarded-For
app.use(express.json({ limit: '8mb' })); // corpus cap is 2M chars; 8mb leaves JSON headroom

/**
 * Per-client cap key: originating IP ONLY.
 *
 * This used to be `ip|mcp-session-id`, and the session id is a header the
 * CLIENT chooses. Rotating it produced a brand new $0.10 budget on every
 * request, so a single machine could drain the whole $5/day shared tier in
 * about fifty calls without doing anything clever. A budget key has to be
 * something the spender cannot mint.
 *
 * IP is not perfect — NAT shares it, a determined abuser rents addresses — but
 * it costs something to rotate, which is the entire property that was missing.
 */
function clientKey(req) {
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
  return ip;
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, wallet: payClient.address, perClientWallets: walletsEnabled(), caps: capsSnapshot() });
});

app.post('/mcp', async (req, res) => {
  const server = buildZooServer(clientKey(req));
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    enableJsonResponse: true,
  });
  res.on('close', () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('mcp request failed:', err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'internal server error' },
        id: null,
      });
    }
  }
});

// Stateless server: no SSE stream to resume, no session to delete.
for (const method of ['get', 'delete']) {
  app[method]('/mcp', (_req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed: stateless server, POST /mcp only' },
      id: null,
    });
  });
}

app.get('/', (_req, res) => {
  res.json({
    name: 'openzoo hosted MCP',
    endpoint: 'POST /mcp (Streamable HTTP)',
    tools: ['zoo_models', 'zoo_quote', 'zoo_payment_tokens', 'zoo_wallet', 'zoo_ask'],
    docs: 'https://openzoo.fun · https://www.npmjs.com/package/openzoo',
    note: 'zoo_payment_tokens lists every asset accepted for payment (USDC always works); '
      + 'zoo_wallet gives you your own wallet for uncapped zoo_ask; '
      + 'without a wallet_id, zoo_ask runs on the capped house-wallet demo tier. '
      + 'Unmetered: `npx openzoo` locally, keys stay yours.',
  });
});

const port = Number(process.env.PORT || 8080);
app.listen(port, '0.0.0.0', () => {
  console.log(`openzoo-mcp listening on :${port} — house wallet ${payClient.address} — zoo ${process.env.OPENZOO_API_BASE || 'https://x402-tokens.fly.dev'}`);
});
