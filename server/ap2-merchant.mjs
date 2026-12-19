// Heimdell Tech Ai: AP2 merchant endpoint (SANDBOX).
// Signs a merchant Checkout JWT (ES256) for the Business Technology MOT, publishes the public key,
// and returns a signed receipt. It does NOT take payment through AP2: payment is completed by the
// customer on the Stripe payment link. Written against AP2 spec v0.2 (checked 2026-12-19); sample code
// and key-publication details are non-normative, so this is clearly labelled sandbox.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';

const PORT = Number(process.env.AP2_PORT || 8791);
const BASE = process.env.AP2_BASE || '/ap2';
const KEY_PATH = process.env.AP2_SIGNING_KEY_PATH || './ap2-signing-key.pem';
const KID = 'heimdell-merchant-1';
const ISS = 'https://heimdell-tech-ai.co.uk';
const CAL = 'https://calendar.app.google/E9pkh4r8XczvniGCA';

const MERCHANT = { id: 'heimdell-tech-ai-ltd', name: 'Heimdell Tech Ai Ltd', website: 'https://heimdell-tech-ai.co.uk' };
// Prices in pence (minor units), matching pricing.json. £199 is the introductory price (first 10 bookings).
const CATALOG = [
  { id: 'mot-essential-intro', title: 'Business Technology MOT: Essential (introductory, first 10 bookings)', price: 19900, link: 'https://buy.stripe.com/eVq8wIaOpeRG6OufIicZa00' },
  { id: 'mot-essential', title: 'Business Technology MOT: Essential', price: 34900, link: 'https://buy.stripe.com/00w9AMcWxcJy8WC2VwcZa01' },
  { id: 'mot-plus', title: 'Business Technology MOT: Plus', price: 54900, link: 'https://buy.stripe.com/cNi6oA09LcJy2yebs2cZa02' },
  { id: 'mot-premium', title: 'Business Technology MOT: Premium', price: 74900, link: 'https://buy.stripe.com/14A5kw3lXaBq4GmdAacZa03' },
];

const b64u = (b) => Buffer.from(b).toString('base64url');
const sha256b64u = (s) => crypto.createHash('sha256').update(s).digest('base64url');

function loadKey() {
  if (!fs.existsSync(KEY_PATH)) {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    fs.writeFileSync(KEY_PATH, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  }
  const privateKey = crypto.createPrivateKey(fs.readFileSync(KEY_PATH));
  return { privateKey, publicKey: crypto.createPublicKey(privateKey) };
}
const { privateKey, publicKey } = loadKey();

function signJwt(payload) {
  const head = b64u(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: KID }));
  const body = b64u(JSON.stringify(payload));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${b64u(sig)}`;
}
export function verifyJwt(jwt) {
  const [h, p, s] = String(jwt || '').split('.');
  if (!h || !p || !s) return null;
  const ok = crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'));
  if (!ok) return null;
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
  if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
}

const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'ES256', use: 'sig' };

function checkoutFor(item) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: ISS, iat: now, exp: now + 3600,
    order_id: 'hts-' + crypto.randomBytes(6).toString('hex'),
    merchant: MERCHANT,
    line_items: [{ id: item.id, product: { id: item.id, title: item.title, price: item.price, currency: 'GBP' }, quantity: 1 }],
    total_price: item.price, currency: 'GBP',
    vat: 'Not VAT registered; no VAT added.',
    return_policy: 'Full refund if cancelled before the onboarding call. https://heimdell-tech-ai.co.uk/terms-of-service.html#mot-booking-and-payment',
    fulfilment: 'Customer picks a date at ' + CAL + ' then pays on Stripe; onboarding call with our team follows payment.',
  };
}

function receipt(reference, status, extra) {
  return signJwt({ iss: ISS, iat: Math.floor(Date.now() / 1000), status, reference, ...extra });
}

// ---- A2A (JSON-RPC 2.0, message/send) wrapper. Extension URI and data-part keys follow Google's AP2
// sample code (non-normative; may change). Sandbox: no payment is taken.
const AP2_EXT = 'https://github.com/google-agentic-commerce/ap2/v1';
const PUBLIC = process.env.AP2_PUBLIC_URL || 'https://agent.heimdell-tech-ai.co.uk/ap2';
function agentCard() {
  return {
    protocolVersion: '0.3.0', name: 'Heimdell Tech Ai AP2 merchant (sandbox)',
    description: 'Sandbox AP2 merchant agent for the Business Technology MOT. Returns a signed checkout offer and receipt. It does not take payment through AP2; the customer pays on Stripe.',
    url: `${PUBLIC}/a2a`, preferredTransport: 'JSONRPC', version: '0.1.0-sandbox',
    provider: { organization: 'Heimdell Tech Ai Ltd', url: 'https://heimdell-tech-ai.co.uk' },
    documentationUrl: 'https://heimdell-tech-ai.co.uk/agent-booking.html',
    capabilities: { streaming: false, pushNotifications: false, extensions: [{ uri: AP2_EXT, description: 'Supports the Agent Payments Protocol (sandbox, merchant role, checkout offer and receipt only).', required: false }] },
    defaultInputModes: ['application/json', 'text/plain'], defaultOutputModes: ['application/json'],
    skills: [
      { id: 'search_catalog', name: 'Search catalogue', description: 'List the Business Technology MOT options and prices (GBP, pence).', tags: ['catalogue'], examples: ['What MOTs do you offer?'] },
      { id: 'create_checkout', name: 'Create checkout', description: 'Send a data part {"cart_id": "mot-essential"} to receive a signed merchant checkout JWT.', tags: ['ap2', 'checkout'] },
      { id: 'complete_checkout', name: 'Complete checkout', description: 'Send {"checkout_jwt": "..."} to receive a signed receipt. Payment is not accepted via AP2; the receipt points to the Stripe link.', tags: ['ap2', 'receipt'] },
    ],
  };
}
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
function taskResult(id, parts, name) {
  const ctx = crypto.randomUUID();
  return { jsonrpc: '2.0', id, result: { kind: 'task', id: crypto.randomUUID(), contextId: ctx, status: { state: 'completed', timestamp: new Date().toISOString() }, artifacts: [{ artifactId: crypto.randomUUID(), name, parts: parts.map((data) => ({ kind: 'data', data })) }] } };
}
function failedTask(id, message) {
  return { jsonrpc: '2.0', id, result: { kind: 'task', id: crypto.randomUUID(), contextId: crypto.randomUUID(), status: { state: 'failed', timestamp: new Date().toISOString(), message: { kind: 'message', role: 'agent', messageId: crypto.randomUUID(), parts: [{ kind: 'text', text: message }] } } } };
}
function handleRpc(rpc) {
  const id = rpc && rpc.id;
  if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') return rpcError(id, -32600, 'Invalid Request');
  if (rpc.method !== 'message/send') return rpcError(id, -32601, 'Method not found: only message/send is supported');
  const parts = (rpc.params && rpc.params.message && rpc.params.message.parts) || [];
  const data = Object.assign({}, ...parts.filter((p) => p && p.kind === 'data' && p.data && typeof p.data === 'object').map((p) => p.data));
  const text = parts.filter((p) => p && p.kind === 'text').map((p) => String(p.text || '')).join(' ');
  const jwt = data.checkout_jwt || (data['ap2.checkout'] && data['ap2.checkout'].checkout_jwt);
  if (jwt) {
    const reference = sha256b64u(String(jwt));
    const payload = verifyJwt(jwt);
    if (!payload) return taskResult(id, [{ 'ap2.Receipt': receipt(reference, 'Error', { error: 'invalid_or_expired_checkout', error_description: 'checkout_jwt not issued by us, altered, or expired. Request a new one with a cart_id.' }) }], 'receipt');
    if (data.checkout_hash && data.checkout_hash !== reference) return taskResult(id, [{ 'ap2.Receipt': receipt(reference, 'Error', { error: 'checkout_hash_mismatch', error_description: 'checkout_hash does not match checkout_jwt.' }) }], 'receipt');
    const item = CATALOG.find((i) => i.id === (payload.line_items && payload.line_items[0] && payload.line_items[0].id));
    return taskResult(id, [{ 'ap2.Receipt': receipt(reference, 'Error', { order_id: payload.order_id, error: 'ap2_payment_not_supported', error_description: 'AP2 payment is not live for this merchant yet. The offer is valid. The customer completes booking by picking a date then paying on Stripe.' }), nextSteps: { pickDate: CAL, pay: item && item.link, instructions: 'https://heimdell-tech-ai.co.uk/agent-booking.html' } }], 'receipt');
  }
  if (data.cart_id) {
    const item = CATALOG.find((i) => i.id === data.cart_id);
    if (!item) return failedTask(id, 'unknown cart_id. Valid: ' + CATALOG.map((i) => i.id).join(', '));
    const checkout_jwt = signJwt(checkoutFor(item));
    return taskResult(id, [{ 'ap2.checkout': { cart_id: item.id, checkout_jwt, checkout_hash: sha256b64u(checkout_jwt), amount_cents: item.price, currency: 'GBP' }, jwks: `${PUBLIC}/.well-known/jwks.json`, nextSteps: { pickDate: CAL, pay: item.link, instructions: 'https://heimdell-tech-ai.co.uk/agent-booking.html' } }], 'checkout');
  }
  if (data.catalog_search !== undefined || text || !Object.keys(data).length) {
    return taskResult(id, [{ merchant: MERCHANT, currency: 'GBP', priceUnit: 'pence', items: CATALOG.map(({ link, ...i }) => i), next: 'Send a data part {"cart_id": "<id>"} to get a signed checkout offer.' }], 'catalog');
  }
  return failedTask(id, 'Send a data part with cart_id (create checkout), checkout_jwt (get receipt), or ask for the catalogue.');
}

const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(obj, null, 2)); };
const readBody = (req) => new Promise((ok, no) => { let d = ''; req.on('data', (c) => { d += c; if (d.length > 20000) { no(new Error('too large')); req.destroy(); } }); req.on('end', () => ok(d)); });

export const server = http.createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://x').pathname.replace(/\/+$/, '') || '/';
    if (req.method === 'OPTIONS') return send(res, 204, {});
    if (path === BASE && req.method === 'GET') return send(res, 200, {
      name: 'Heimdell Tech Ai AP2 merchant endpoint', status: 'sandbox', specVersion: 'AP2 v0.2',
      notice: 'Signs a merchant checkout offer for the Business Technology MOT. Payment is NOT taken through AP2; the customer pays on Stripe using the link in the receipt.',
      endpoints: { catalog: `${BASE}/catalog`, checkout: `POST ${BASE}/checkout`, complete: `POST ${BASE}/complete`, jwks: `${BASE}/.well-known/jwks.json`, a2a: `POST ${BASE}/a2a (JSON-RPC message/send)`, agentCard: `${BASE}/.well-known/agent-card.json` },
      humanSteps: 'https://heimdell-tech-ai.co.uk/agent-booking.html' });
    if (path === `${BASE}/.well-known/jwks.json`) return send(res, 200, { keys: [jwk] });
    if (path === `${BASE}/catalog`) return send(res, 200, { merchant: MERCHANT, currency: 'GBP', priceUnit: 'pence', items: CATALOG.map(({ link, ...i }) => i) });
    if (path === `${BASE}/checkout` && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const item = CATALOG.find((i) => i.id === body.cart_id);
      if (!item) return send(res, 400, { error: 'unknown_cart_id', valid: CATALOG.map((i) => i.id) });
      const checkout_jwt = signJwt(checkoutFor(item));
      return send(res, 200, { 'ap2.checkout': { cart_id: item.id, checkout_jwt, checkout_hash: sha256b64u(checkout_jwt), amount_cents: item.price, currency: 'GBP' }, jwks: `${BASE}/.well-known/jwks.json`, nextSteps: { pickDate: CAL, pay: item.link, instructions: 'https://heimdell-tech-ai.co.uk/agent-booking.html' } });
    }
    if (path === `${BASE}/complete` && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const jwt = body.checkout_jwt;
      const reference = sha256b64u(String(jwt || ''));
      const payload = verifyJwt(jwt);
      if (!payload) return send(res, 400, { receipt: receipt(reference, 'Error', { error: 'invalid_or_expired_checkout', error_description: 'checkout_jwt not issued by us, altered, or expired. Request a new one from /checkout.' }) });
      if (body.checkout_hash && body.checkout_hash !== reference) return send(res, 400, { receipt: receipt(reference, 'Error', { error: 'checkout_hash_mismatch', error_description: 'checkout_hash does not match checkout_jwt.' }) });
      const item = CATALOG.find((i) => i.id === payload.line_items?.[0]?.id);
      return send(res, 200, { receipt: receipt(reference, 'Error', { order_id: payload.order_id, error: 'ap2_payment_not_supported', error_description: 'AP2 payment is not live for this merchant yet. The offer is valid. The customer completes booking by picking a date then paying on Stripe.' }), nextSteps: { pickDate: CAL, pay: item && item.link, instructions: 'https://heimdell-tech-ai.co.uk/agent-booking.html' } });
    }
    if (path === `${BASE}/.well-known/agent-card.json` && req.method === 'GET') return send(res, 200, agentCard());
    if (path === `${BASE}/a2a` && req.method === 'POST') {
      let rpc; try { rpc = JSON.parse((await readBody(req)) || '{}'); } catch { return send(res, 200, rpcError(null, -32700, 'Parse error')); }
      return send(res, 200, handleRpc(rpc));
    }
    return send(res, 404, { error: 'not_found' });
  } catch (e) {
    return send(res, 400, { error: 'bad_request', detail: String(e.message || e).slice(0, 120) });
  }
});

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  server.listen(PORT, '127.0.0.1', () => console.log(`AP2 sandbox merchant on 127.0.0.1:${PORT}${BASE}`));
}
