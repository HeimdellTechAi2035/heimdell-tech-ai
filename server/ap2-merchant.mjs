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

const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(obj, null, 2)); };
const readBody = (req) => new Promise((ok, no) => { let d = ''; req.on('data', (c) => { d += c; if (d.length > 20000) { no(new Error('too large')); req.destroy(); } }); req.on('end', () => ok(d)); });

export const server = http.createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://x').pathname.replace(/\/+$/, '') || '/';
    if (req.method === 'OPTIONS') return send(res, 204, {});
    if (path === BASE && req.method === 'GET') return send(res, 200, {
      name: 'Heimdell Tech Ai AP2 merchant endpoint', status: 'sandbox', specVersion: 'AP2 v0.2',
      notice: 'Signs a merchant checkout offer for the Business Technology MOT. Payment is NOT taken through AP2; the customer pays on Stripe using the link in the receipt.',
      endpoints: { catalog: `${BASE}/catalog`, checkout: `POST ${BASE}/checkout`, complete: `POST ${BASE}/complete`, jwks: `${BASE}/.well-known/jwks.json` },
      humanSteps: 'https://heimdell-tech-ai.co.uk/agent-booking.html' });
    if (path === `${BASE}/.well-known/jwks.json`) return send(res, 200, { keys: [jwk] });
    if (path === `${BASE}/catalog`) return send(res, 200, { merchant: MERCHANT, currency: 'GBP', priceUnit: 'pence', items: CATALOG.map(({ link, ...i }) => i) });
    if (path === `${BASE}/checkout` && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const item = CATALOG.find((i) => i.id === body.cart_id);
      if (!item) return send(res, 400, { error: 'unknown_cart_id', valid: CATALOG.map((i) => i.id) });
      const checkout_jwt = signJwt(checkoutFor(item));
      return send(res, 200, { 'ap2.checkout': { cart_id: item.id, checkout_jwt, checkout_hash: sha256b64u(checkout_jwt), amount_cents: item.price, currency: 'GBP' }, jwks: `${BASE}/.well-known/jwks.json` });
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
    return send(res, 404, { error: 'not_found' });
  } catch (e) {
    return send(res, 400, { error: 'bad_request', detail: String(e.message || e).slice(0, 120) });
  }
});

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  server.listen(PORT, '127.0.0.1', () => console.log(`AP2 sandbox merchant on 127.0.0.1:${PORT}${BASE}`));
}
