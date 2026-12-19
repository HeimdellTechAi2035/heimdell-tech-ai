// Streamable HTTP MCP endpoint for the assistant process.
// Current spec (2026-07-28, with stateless 2025 fallback) via the official
// v2 SDK: @modelcontextprotocol/server. The v1 package @modelcontextprotocol/sdk
// only implements the spec through 2025-11-25.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { hostHeaderValidation, toNodeHandler } from '@modelcontextprotocol/node';
import * as z from 'zod/v4';
import {
  answerQuestion,
  DEVICE_OPTIONS,
  getContactAndBooking,
  getMotCheckoutOffer,
  getServicesAndPrices,
  listMotOptions,
  MOT_OPTION_IDS,
  SERVICE_OPTIONS,
  submitMotEnquiry
} from './mcp-tools.mjs';
import { MCP_SERVER_NAME, MCP_SERVER_VERSION, SERVER_CARD } from './server-card.mjs';

const MAX_BODY = 32 * 1024;
const requestStore = new AsyncLocalStorage();
const hits = new Map();

const CARD_BODY = JSON.stringify(SERVER_CARD);
const CARD_ETAG = `"${createHash('sha256').update(CARD_BODY).digest('hex').slice(0, 32)}"`;

const MCP_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, MCP-Protocol-Version',
  'Access-Control-Max-Age': '86400',
  'X-Content-Type-Options': 'nosniff'
};

const CARD_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
  'X-Content-Type-Options': 'nosniff'
};

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const ENQUIRY = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const optionalText = (max) => z.string().trim().max(max).nullish();

function buildServer() {
  const server = new McpServer({
    name: MCP_SERVER_NAME,
    title: 'Heimdell Tech Ai Assistant',
    version: MCP_SERVER_VERSION
  });

  server.registerTool('get_services_and_prices', {
    title: 'Get services and prices',
    description: 'Return Heimdell Tech Ai services and the pricing text published in the knowledge catalogue. Also returns how Business Technology MOT payment works. Use this instead of guessing a price.',
    annotations: READ
  }, async () => run(() => getServicesAndPrices()));

  server.registerTool('answer_question', {
    title: 'Answer a question',
    description: 'Answer one question about Heimdell Tech Ai from the published knowledge catalogue. Returns the matching catalogue text and source URL.',
    inputSchema: z.object({ question: z.string().trim().min(1).max(500) }),
    annotations: READ
  }, async ({ question }) => run(() => answerQuestion(question)));

  server.registerTool('get_contact_and_booking', {
    title: 'Get contact and booking details',
    description: 'Return the published phone number, email, opening hours, free first-call wording, Business Technology MOT enquiry form URL, and how payment works. This does not book an appointment or take payment.',
    annotations: READ
  }, async () => run(() => getContactAndBooking()));

  server.registerTool('list_mot_options', {
    title: 'List Business Technology MOT options',
    description: 'List the four Business Technology MOT options with ids and prices in GBP (introductory GBP 199 for the first 10 bookings, then 349, 549, 749). Read-only. Books and charges nothing.',
    annotations: READ
  }, async () => run(() => listMotOptions()));

  server.registerTool('get_mot_checkout_offer', {
    title: 'Get a signed MOT checkout offer and payment steps',
    description: 'Return a merchant-signed checkout offer (AP2 v0.2 sandbox, ES256) for one MOT option, plus the calendar link (customer picks a date first) and the Stripe payment link (customer pays second). It books nothing and takes no payment: AP2 payment is not accepted yet and the customer pays on Stripe themselves.',
    inputSchema: z.object({ optionId: z.enum(MOT_OPTION_IDS) }),
    annotations: READ
  }, async ({ optionId }) => run(() => getMotCheckoutOffer(optionId)));

  server.registerTool('submit_mot_enquiry', {
    title: 'Submit a Business Technology MOT enquiry',
    description: [
      'Forward a Business Technology MOT enquiry to Heimdell\'s existing website form.',
      'Nothing is sent unless name, business, email, phone, message, postcode, deviceCount and service are all present and valid.',
      'The website form requires both email and phone.',
      `deviceCount must be one of: ${DEVICE_OPTIONS.join(', ')}.`,
      `service must be exactly one of: ${SERVICE_OPTIONS.join(' | ')}.`,
      'A successful send is an enquiry only. It does not confirm an appointment, start maintenance, or take payment. The MCP server cannot take payment. For an MOT the customer picks a date in the calendar (https://calendar.app.google/E9pkh4r8XczvniGCA) and then pays by card with the Stripe link on https://heimdell-tech-ai.co.uk/business-technology-mot.html.',
      'If the enquiry cannot be sent, the result includes the form URL and phone number. Do not put passwords or card numbers in the message.'
    ].join(' '),
    inputSchema: z.object({
      name: z.string().trim().min(1).max(100),
      business: z.string().trim().min(1).max(140),
      email: optionalText(160),
      phone: optionalText(45),
      message: z.string().trim().min(1).max(1200),
      postcode: optionalText(12),
      deviceCount: optionalText(20),
      service: optionalText(160)
    }),
    annotations: ENQUIRY
  }, async (args) => run(() => submitMotEnquiry(blankToNull(args), requestStore.getStore()?.ip || 'unknown')));

  return server;
}

function blankToNull(args) {
  const out = { ...args };
  for (const key of ['email', 'phone', 'postcode', 'deviceCount', 'service']) {
    if (out[key] == null || String(out[key]).trim() === '') delete out[key];
  }
  return out;
}

function callResult(result) {
  return {
    content: [{ type: 'text', text: JSON.stringify(result.data) }],
    structuredContent: result.data,
    ...(result.isError ? { isError: true } : {})
  };
}

async function run(fn) {
  try {
    return callResult(await fn());
  } catch (error) {
    console.error('mcp tool failed', error && error.message);
    return callResult({ isError: true, data: { error: 'The knowledge catalogue could not be loaded.' } });
  }
}

const handler = createMcpHandler(buildServer, {
  maxRequestBodySize: MAX_BODY,
  onerror: (error) => console.error('mcp', error && error.message)
});

const nodeHandler = toNodeHandler({
  fetch: async (request, options) => {
    const response = await handler.fetch(request, options);
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(MCP_CORS)) headers.set(key, value);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}, {
  maxRequestBodySize: MAX_BODY,
  onerror: (error) => console.error('mcp', error && error.message)
});

export function resetMcpRateLimits() {
  hits.clear();
}

function mcpLimit() {
  const n = Number(process.env.MCP_RATE_PER_MINUTE || 120);
  return Number.isFinite(n) && n > 0 ? n : 120;
}

function limited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  if (recent.length >= mcpLimit()) { hits.set(ip, recent); return true; }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 10000) hits.clear();
  return false;
}

function clientIp(req) {
  if (process.env.TRUSTED_PROXY === '1') {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) return String(forwarded).split(',').pop().trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function allowedHosts() {
  const extra = String(process.env.MCP_ALLOWED_HOSTS || '').split(',').map((item) => item.trim()).filter(Boolean);
  return ['localhost', '127.0.0.1', '[::1]', 'agent.heimdell-tech-ai.co.uk', ...extra];
}

function etagMatches(header) {
  if (!header) return false;
  return String(header).split(',').some((part) => part.trim() === CARD_ETAG);
}

function serveCard(req, res, ip) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CARD_CORS);
    res.end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...CARD_CORS, Allow: 'GET, HEAD, OPTIONS' });
    res.end();
    return;
  }
  if (limited(ip)) {
    const body = JSON.stringify({ error: 'Rate limit exceeded' });
    res.writeHead(429, { ...CARD_CORS, 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '60', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }
  const headers = { ...CARD_CORS, ETag: CARD_ETAG, 'Cache-Control': 'public, max-age=3600' };
  if (etagMatches(req.headers['if-none-match'])) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, {
    ...headers,
    'Content-Type': 'application/mcp-server-card+json; charset=utf-8',
    'Content-Length': Buffer.byteLength(CARD_BODY)
  });
  res.end(req.method === 'HEAD' ? undefined : CARD_BODY);
}

export function handleMcp(req, res, path) {
  if (!hostHeaderValidation(allowedHosts())(req, res)) return;
  const ip = clientIp(req);
  if (path === '/mcp/server-card') return serveCard(req, res, ip);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, MCP_CORS);
    res.end();
    return;
  }
  if (limited(ip)) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Rate limit exceeded' } });
    res.writeHead(429, {
      ...MCP_CORS,
      'Content-Type': 'application/json; charset=utf-8',
      'Retry-After': '60',
      'Content-Length': Buffer.byteLength(body)
    });
    res.end(body);
    return;
  }
  return requestStore.run({ ip }, () => nodeHandler(req, res));
}
