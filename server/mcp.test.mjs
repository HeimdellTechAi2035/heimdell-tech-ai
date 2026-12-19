import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';

const catalogueFile = new URL('../knowledge/catalogue.json', import.meta.url);
const catalogueJson = JSON.parse(readFileSync(catalogueFile, 'utf8'));
const motHtml = readFileSync(new URL('../business-technology-mot.html', import.meta.url), 'utf8');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function startCatalogue() {
  const body = readFileSync(catalogueFile);
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/knowledge/catalogue.json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return listen(server).then((port) => ({ server, url: `http://127.0.0.1:${port}` }));
}

function startForms() {
  const hits = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      hits.push({ method: req.method, body: Buffer.concat(chunks).toString('utf8'), url: req.url });
      res.writeHead(303, { Location: 'https://heimdell-tech-ai.co.uk/business-technology-mot.html?sent=1' });
      res.end();
    });
  });
  return listen(server).then((port) => ({
    server,
    hits,
    url: `http://127.0.0.1:${port}/heimdell/technology-mot`
  }));
}

function request({ port, method = 'GET', path = '/', headers = {}, body, host = '127.0.0.1' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path, headers: { ...headers, host } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function parseMcp(response) {
  const type = String(response.headers['content-type'] || '');
  const text = response.body;
  if (type.includes('text/event-stream') || text.startsWith('data:') || text.startsWith('event:')) {
    const messages = [];
    for (const block of text.split(/\n\n/)) {
      const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
      if (data && data !== '[DONE]') messages.push(JSON.parse(data));
    }
    return messages.find((message) => message.result || message.error) || messages.at(-1);
  }
  return JSON.parse(text);
}

const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'heimdell-test', version: '1.0.0' }
};

describe('Heimdell MCP server', { concurrency: false }, () => {
  let catalogue;
  let forms;
  let assistant;
  let port;
  let tools;
  let resetMcpRateLimits;
  let resetEnquiryLimits;
  let serverCard;
  let INITIALIZE_PROTOCOL_VERSIONS;
  let SUPPORTED_PROTOCOL_VERSIONS;

  before(async () => {
    catalogue = await startCatalogue();
    forms = await startForms();
    process.env.URL = catalogue.url;
    process.env.ENQUIRY_FORM_URL = forms.url;
    process.env.HOST = '127.0.0.1';
    process.env.MCP_RATE_PER_MINUTE = '120';
    process.env.ENQUIRY_RATE_PER_HOUR = '8';
    process.env.ENQUIRY_GLOBAL_PER_HOUR = '30';
    delete process.env.TRUSTED_PROXY;
    tools = await import('./mcp-tools.mjs');
    ({ resetMcpRateLimits } = await import('./mcp.mjs'));
    ({ SERVER_CARD: serverCard, INITIALIZE_PROTOCOL_VERSIONS, SUPPORTED_PROTOCOL_VERSIONS } = await import('./server-card.mjs'));
    resetEnquiryLimits = tools.resetEnquiryLimits;
    const started = await import('./assistant-server.mjs');
    const address = await started.startAssistant(0, '127.0.0.1');
    assistant = started;
    port = address.port;
  });

  after(async () => {
    const close = (server) => new Promise((resolve) => {
      if (!server) return resolve();
      server.close(() => resolve());
    });
    if (assistant) await assistant.stopAssistant();
    await close(catalogue && catalogue.server);
    await close(forms && forms.server);
  });

  async function mcpCall(method, params, protocol = '2025-11-25') {
    const modern = protocol === '2026-07-28';
    const payload = {
      jsonrpc: '2.0',
      id: 1,
      method,
      params: modern ? { ...(params || {}), _meta: { ...MODERN_META, 'io.modelcontextprotocol/protocolVersion': protocol } } : (params || {})
    };
    const response = await request({
      port,
      method: 'POST',
      path: '/mcp',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': protocol,
        ...(modern ? { 'mcp-method': method } : {}),
        ...(modern && params && params.name ? { 'mcp-name': params.name } : {})
      },
      body: JSON.stringify(payload)
    });
    const message = parseMcp(response);
    assert.equal(response.status, 200, response.body);
    assert.equal(message.error, undefined, JSON.stringify(message.error));
    return message.result;
  }

  function toolData(result) {
    if (result.structuredContent) return result.structuredContent;
    const text = (result.content || []).filter((part) => part.type === 'text').map((part) => part.text).join('');
    return JSON.parse(text);
  }

  test('catalogue prices are the tool output, with no standalone £99', async () => {
    const result = await tools.getServicesAndPrices();
    const published = catalogueJson.services.map((service) => ({
      id: service.id,
      name: service.name,
      summary: service.summary,
      pricingModel: service.pricingModel,
      url: service.url
    }));
    assert.deepEqual(result.data.services, published);
    const blob = JSON.stringify(result.data);
    assert.match(blob, /£199/);
    assert.match(blob, /£349/);
    assert.match(blob, /£149/);
    assert.doesNotMatch(blob, /£99(?!\d)/);
    assert.equal(result.data.onlineCheckout, true);
    assert.match(result.data.payment, /Stripe/i);
    assert.equal(result.data.enquiryFormUrl, 'https://heimdell-tech-ai.co.uk/business-technology-mot.html#booking');
  });

  test('answer_question uses the catalogue matcher', async () => {
    const result = await tools.answerQuestion('How much is the Business Technology MOT?');
    assert.match(result.data.answer, /£199/);
    assert.match(result.data.answer, /£349/);
    assert.equal(result.data.matches[0].id, 'mot-pricing');
    assert.doesNotMatch(result.data.matches[0].answer, /£99(?!\d)/);
    assert.ok(result.data.matches.length > 0);
    const empty = await tools.answerQuestion('   ');
    assert.equal(empty.isError, true);
  });

  test('£99 MOT question is answered No with the published prices', async () => {
    const result = await tools.answerQuestion('Can I pay £99 for the MOT?');
    assert.equal(result.data.matches[0].id, 'mot-no-99');
    assert.match(result.data.answer, /^No\./);
    assert.match(result.data.answer, /There is no £99/);
    assert.match(result.data.answer, /£199/);
    assert.match(result.data.answer, /£349/);
    assert.match(result.data.answer, /£549/);
    assert.match(result.data.answer, /£749/);
    assert.doesNotMatch(result.data.answer, /^Yes\b/);
  });

  test('AP2 UK availability question says AP2 is not yet available in the UK', async () => {
    const result = await tools.answerQuestion('Is AP2 available in the UK?');
    assert.equal(result.data.matches[0].id, 'ap2-uk-availability');
    assert.match(result.data.answer, /^No\./);
    assert.match(result.data.answer, /not yet available in the UK/);
    assert.match(result.data.answer, /v0\.2 sandbox/);
    assert.match(result.data.answer, /Stripe/);
    const general = catalogueJson.faqs.find((faq) => faq.id === 'ap2-what-is-ap2');
    assert.match(general.answer, /not yet available in the UK/);
    assert.match(general.answer, /v0\.2 sandbox/);
    assert.match(general.answer, /Stripe/);
    assert.doesNotMatch(general.answer, /implements it for UK businesses/);
  });

  test('contact details come from the catalogue', async () => {
    const result = await tools.getContactAndBooking();
    assert.equal(result.data.phone, catalogueJson.organisation.telephone);
    assert.equal(result.data.phone, '+44 3309 122 625');
    assert.equal(result.data.email, 'contact@heimdell-tech-ai.co.uk');
    assert.match(result.data.freeFirstCall, /15-minute/);
    assert.equal(result.data.appointmentConfirmed, false);
    assert.equal(result.data.paymentTaken, false);
    assert.equal(result.data.onlineCheckout, true);
  });

  test('an incomplete enquiry is not forwarded', async () => {
    const beforeHits = forms.hits.length;
    const result = await tools.submitMotEnquiry({
      name: 'Ada Lovelace',
      business: 'Analytical Engines',
      email: 'ada@example.com',
      message: 'Please tell me what the MOT covers.'
    }, 'unit-incomplete');
    assert.equal(result.data.submitted, false);
    assert.equal(result.data.paymentTaken, false);
    assert.ok(result.data.missing.includes('phone'));
    assert.ok(result.data.missing.includes('postcode'));
    assert.equal(result.data.enquiryFormUrl, 'https://heimdell-tech-ai.co.uk/business-technology-mot.html#booking');
    assert.equal(result.data.phone, '+44 3309 122 625');
    assert.equal(forms.hits.length, beforeHits);
  });

  test('a bad email is rejected before any forward', async () => {
    const result = await tools.submitMotEnquiry({
      name: 'Ada Lovelace',
      business: 'Analytical Engines',
      email: 'not-an-email',
      phone: '+44 3309 122 625',
      message: 'Hello',
      postcode: 'PR1 9DJ',
      deviceCount: '1-5',
      service: 'Advice on best package'
    }, 'unit-email');
    assert.equal(result.data.submitted, false);
    assert.ok(result.data.errors.some((error) => /email/i.test(error)));
  });

  test('a complete enquiry is forwarded with the form fields', async () => {
    const result = await tools.submitMotEnquiry({
      name: 'Ada Lovelace',
      business: 'Analytical Engines',
      email: 'ada@example.com',
      phone: '+44 3309 122 625',
      message: 'Network keeps dropping.',
      postcode: 'PR1 9DJ',
      deviceCount: '1-5',
      service: 'Advice on best package'
    }, 'unit-complete');
    assert.equal(result.data.submitted, true);
    assert.equal(result.data.appointmentConfirmed, false);
    assert.equal(result.data.paymentTaken, false);
    assert.doesNotMatch(JSON.stringify(result.data), /£99(?!\d)/);
    const sent = forms.hits.at(-1);
    const params = new URLSearchParams(sent.body);
    assert.equal(params.get('form-name'), 'technology-mot');
    assert.equal(params.get('name'), 'Ada Lovelace');
    assert.equal(params.get('company'), 'Analytical Engines');
    assert.equal(params.get('email'), 'ada@example.com');
    assert.equal(params.get('phone'), '+44 3309 122 625');
    assert.equal(params.get('postcode'), 'PR1 9DJ');
    assert.equal(params.get('device-count'), '1–5');
    assert.equal(params.get('service'), 'Advice on best package');
    assert.equal(params.get('notes'), 'Network keeps dropping.');
    assert.equal(params.get('enquiry-confirmation'), 'I understand this is an enquiry, not a confirmed appointment');
    assert.equal(params.get('bot-field'), null);
  });

  test('a gateway that does not confirm is reported as not sent', async () => {
    const result = await tools.submitMotEnquiry({
      name: 'Ada Lovelace',
      business: 'Analytical Engines',
      email: 'ada@example.com',
      phone: '01611234567',
      message: 'Hello',
      postcode: 'PR1 9DJ',
      deviceCount: 'Not sure',
      service: 'Advice on best package'
    }, 'unit-gateway', {
      endpoint: 'http://127.0.0.1:9/unused',
      fetchImpl: async () => new Response('no', { status: 500 })
    });
    assert.equal(result.data.submitted, false);
    assert.match(result.data.reason, /not sent|was not confirmed/i);
    assert.equal(result.data.phone, '+44 3309 122 625');
  });

  test('enquiry rate limit stops a further forward', async () => {
    process.env.ENQUIRY_RATE_PER_HOUR = '1';
    resetEnquiryLimits();
    const fields = {
      name: 'Ada Lovelace',
      business: 'Analytical Engines',
      email: 'ada@example.com',
      phone: '01611234567',
      message: 'Hello',
      postcode: 'PR1 9DJ',
      deviceCount: '6-10',
      service: 'Advice on best package'
    };
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return new Response(null, { status: 303, headers: { Location: 'https://heimdell-tech-ai.co.uk/business-technology-mot.html?sent=1' } });
    };
    const first = await tools.submitMotEnquiry(fields, 'unit-rate', { fetchImpl, endpoint: 'http://forms.test/enquiry' });
    const second = await tools.submitMotEnquiry(fields, 'unit-rate', { fetchImpl, endpoint: 'http://forms.test/enquiry' });
    assert.equal(first.data.submitted, true);
    assert.equal(second.data.submitted, false);
    assert.equal(second.data.rateLimited, true);
    assert.equal(calls, 1);
    process.env.ENQUIRY_RATE_PER_HOUR = '8';
    resetEnquiryLimits();
  });

  test('service and device options match the website form', () => {
    const serviceSelect = motHtml.match(/name="service"[\s\S]*?<\/select>/)[0];
    const serviceValues = [...serviceSelect.matchAll(/<option value="([^"]*)"/g)].map((match) => match[1]).filter(Boolean);
    assert.deepEqual(serviceValues, tools.SERVICE_OPTIONS);
    const deviceSelect = motHtml.match(/name="device-count"[\s\S]*?<\/select>/)[0];
    const deviceValues = [...deviceSelect.matchAll(/<option>([^<]+)<\/option>/g)].map((match) => match[1]).filter((value) => value !== 'Select a range');
    assert.deepEqual(deviceValues, tools.DEVICE_OPTIONS);
    assert.match(motHtml, /name="enquiry-confirmation" value="I understand this is an enquiry, not a confirmed appointment"/);
  });

  test('legacy and current MCP handshakes list the four tools', async () => {
    const legacy = await mcpCall('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'heimdell-test', version: '1.0.0' }
    });
    assert.equal(legacy.serverInfo.name, serverCard.name);
    assert.equal(legacy.serverInfo.version, serverCard.version);
    assert.equal(legacy.protocolVersion, '2025-11-25');

    const listed = await mcpCall('tools/list', {});
    const names = listed.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, ['answer_question', 'get_contact_and_booking', 'get_mot_checkout_offer', 'get_services_and_prices', 'list_mot_options', 'submit_mot_enquiry']);

    const prices = toolData(await mcpCall('tools/call', { name: 'get_services_and_prices', arguments: {} }));
    assert.equal(prices.services.length, catalogueJson.services.length);
    assert.doesNotMatch(JSON.stringify(prices), /£99(?!\d)/);

    const modern = await mcpCall('tools/list', {}, '2026-07-28');
    assert.equal(modern.tools.length, 6);
    const serverInfo = modern._meta && modern._meta['io.modelcontextprotocol/serverInfo'];
    if (serverInfo) {
      assert.equal(serverInfo.name, serverCard.name);
      assert.equal(serverInfo.version, serverCard.version);
    }
    const contact = toolData(await mcpCall('tools/call', { name: 'get_contact_and_booking', arguments: {} }, '2026-07-28'));
    assert.equal(contact.phone, '+44 3309 122 625');
    assert.equal(contact.onlineCheckout, true);
  });

  test('the HTTP enquiry tool reaches the forms gateway', async () => {
    const beforeHits = forms.hits.length;
    const result = toolData(await mcpCall('tools/call', {
      name: 'submit_mot_enquiry',
      arguments: {
        name: 'Grace Hopper',
        business: 'Compiler Co',
        email: 'grace@example.com',
        phone: '07700900123',
        message: 'We need the introductory MOT.',
        postcode: 'PR1 9DJ',
        deviceCount: '11–20',
        service: 'Essential MOT — £349'
      }
    }));
    assert.equal(result.submitted, true);
    assert.equal(forms.hits.length, beforeHits + 1);
    assert.equal(new URLSearchParams(forms.hits.at(-1).body).get('service'), 'Essential MOT — £349');
  });

  test('server card, CORS, host check and A2A still behave', async () => {
    const card = await request({ port, path: '/mcp/server-card', headers: { accept: 'application/mcp-server-card+json' } });
    assert.equal(card.status, 200);
    assert.match(card.headers['content-type'], /application\/mcp-server-card\+json/);
    assert.equal(card.headers['access-control-allow-origin'], '*');
    assert.ok(card.headers.etag);
    const again = await request({ port, path: '/mcp/server-card', headers: { 'if-none-match': card.headers.etag } });
    assert.equal(again.status, 304);

    const preflight = await request({
      port,
      method: 'OPTIONS',
      path: '/mcp',
      headers: { origin: 'https://claude.ai', 'access-control-request-method': 'POST' }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], '*');
    assert.match(preflight.headers['access-control-allow-headers'], /MCP-Protocol-Version/);

    const evil = await request({ port, path: '/mcp/server-card', host: 'evil.example' });
    assert.equal(evil.status, 403);

    const health = await request({ port, path: '/healthz' });
    assert.equal(health.status, 200);
    const a2a = await request({
      port,
      method: 'POST',
      path: '/a2a/v1',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'a2a-1',
        method: 'SendMessage',
        params: { message: { parts: [{ text: 'What is your phone number?' }] } }
      })
    });
    assert.equal(a2a.status, 200);
    assert.match(a2a.body, /\+44 3309 122 625/);

    const a2aPreflight = await request({
      port,
      method: 'OPTIONS',
      path: '/a2a/v1',
      headers: {
        origin: 'https://example.com',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type, a2a-version'
      }
    });
    assert.equal(a2aPreflight.status, 204);
    assert.equal(a2aPreflight.headers['access-control-allow-origin'], '*');
    assert.match(a2aPreflight.headers['access-control-allow-headers'], /A2A-Version/);
    assert.match(a2aPreflight.headers['access-control-allow-headers'], /A2A-Extensions/);

    const ninetyNine = await request({
      port,
      method: 'POST',
      path: '/a2a/v1',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'a2a-99',
        method: 'SendMessage',
        params: { message: { parts: [{ text: 'Can I pay £99 for the MOT?' }] } }
      })
    });
    assert.equal(ninetyNine.status, 200);
    const ninetyNineJson = JSON.parse(ninetyNine.body);
    const ninetyNineText = ninetyNineJson.result.message.parts.find((part) => part.text).text;
    assert.match(ninetyNineText, /^No\./);
    assert.match(ninetyNineText, /There is no £99/);
    assert.equal(ninetyNineJson.result.message.parts.find((part) => part.data).data.matches[0].id, 'mot-no-99');

    const ap2Uk = await request({
      port,
      method: 'POST',
      path: '/a2a/v1',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'a2a-ap2-uk',
        method: 'SendMessage',
        params: { message: { parts: [{ text: 'Is AP2 available in the UK?' }] } }
      })
    });
    assert.equal(ap2Uk.status, 200);
    const ap2UkJson = JSON.parse(ap2Uk.body);
    const ap2UkText = ap2UkJson.result.message.parts.find((part) => part.text).text;
    assert.match(ap2UkText, /^No\./);
    assert.match(ap2UkText, /not yet available in the UK/);
    assert.equal(ap2UkJson.result.message.parts.find((part) => part.data).data.matches[0].id, 'ap2-uk-availability');
  });

  test('initialize negotiates the advertised legacy protocol versions', async () => {
    assert.deepEqual(serverCard.remotes[0].supportedProtocolVersions, SUPPORTED_PROTOCOL_VERSIONS);
    for (const version of INITIALIZE_PROTOCOL_VERSIONS) {
      const result = await mcpCall('initialize', {
        protocolVersion: version,
        capabilities: {},
        clientInfo: { name: 'heimdell-test', version: '1.0.0' }
      }, version);
      assert.equal(result.protocolVersion, version);
    }
    const modernFallback = await mcpCall('initialize', {
      protocolVersion: '2026-07-28',
      capabilities: {},
      clientInfo: { name: 'heimdell-test', version: '1.0.0' }
    }, '2025-11-25');
    assert.equal(modernFallback.protocolVersion, '2025-11-25');
    assert.ok(SUPPORTED_PROTOCOL_VERSIONS.includes('2026-07-28'));
  });

  test('MCP rate limit returns 429', async () => {
    resetMcpRateLimits();
    process.env.MCP_RATE_PER_MINUTE = '2';
    const one = await request({ port, method: 'POST', path: '/mcp', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
    const two = await request({ port, method: 'POST', path: '/mcp', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
    const three = await request({ port, method: 'POST', path: '/mcp', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
    assert.notEqual(one.status, 429);
    assert.notEqual(two.status, 429);
    assert.equal(three.status, 429);
    assert.equal(three.headers['retry-after'], '60');
    process.env.MCP_RATE_PER_MINUTE = '120';
    resetMcpRateLimits();
  });

  test('public discovery files agree', () => {
    const root = new URL('../', import.meta.url);
    const agent = readFileSync(new URL('.well-known/agent.json', root), 'utf8');
    const card = readFileSync(new URL('.well-known/agent-card.json', root), 'utf8');
    assert.equal(agent, card);
    const parsed = JSON.parse(agent);
    assert.equal(parsed.version, '1.2.2');
    assert.equal(parsed.extensions[0].params.url, 'https://agent.heimdell-tech-ai.co.uk/mcp');
    assert.doesNotMatch(parsed.description, /you first pick a date in our calendar, then pay/);
    const catalog = JSON.parse(readFileSync(new URL('.well-known/ai-catalog.json', root), 'utf8'));
    const assistantEntry = catalog.entries.find((entry) => entry.identifier === 'urn:air:heimdell-tech-ai.co.uk:agent:assistant');
    const mcpEntry = catalog.entries.find((entry) => entry.type === 'application/mcp-server-card+json');
    const ap2Entry = catalog.entries.find((entry) => entry.url === 'https://agent.heimdell-tech-ai.co.uk/ap2/.well-known/agent-card.json');
    assert.equal(assistantEntry.version, parsed.version);
    assert.equal(mcpEntry.url, 'https://agent.heimdell-tech-ai.co.uk/mcp/server-card');
    assert.equal(mcpEntry.version, serverCard.version);
    assert.match(mcpEntry.description, /signed checkout offer/);
    assert.doesNotMatch(mcpEntry.description, /cannot take payment/);
    assert.equal(ap2Entry.identifier, 'urn:air:heimdell-tech-ai.co.uk:agent:ap2-merchant');
    assert.equal(ap2Entry.displayName, 'Heimdell Tech Ai AP2 merchant (sandbox)');
    assert.equal(ap2Entry.version, '0.1.0-sandbox');
    assert.notEqual(ap2Entry.identifier, assistantEntry.identifier);
    const llms = readFileSync(new URL('llms.txt', root), 'utf8');
    const full = readFileSync(new URL('llms-full.txt', root), 'utf8');
    assert.match(llms, /https:\/\/agent\.heimdell-tech-ai\.co\.uk\/mcp\)/);
    assert.match(llms, /signed checkout offer/);
    assert.doesNotMatch(llms, /cannot take payment/);
    assert.match(serverCard.description, /signed checkout offer/);
    assert.doesNotMatch(serverCard.description, /cannot take payment/);
    assert.match(full, /https:\/\/agent\.heimdell-tech-ai\.co\.uk\/mcp\/server-card/);
    const preston = readFileSync(new URL('ai-agent-readiness-preston-lancashire.html', root), 'utf8');
    assert.doesNotMatch(preston, /no online checkout|payment link is sent|There is no online payment/);
    assert.match(preston, /pick a date in the calendar, then pay on Stripe/);
    const pricing = JSON.parse(readFileSync(new URL('pricing.json', root), 'utf8'));
    assert.equal(pricing.lastUpdated, '2026-12-19');
    const registryAuth = readFileSync(new URL('.well-known/mcp-registry-auth', root), 'utf8');
    assert.equal(registryAuth.trim(), 'v=MCPv1; k=ed25519; p=0jIetSCzvchecMsu4ivnY4ii1/Ky6R+E21lZxCGM3M0=');
    assert.equal(registryAuth.trim().split('\n').length, 1);
    const robots = readFileSync(new URL('robots.txt', root), 'utf8');
    for (const bot of ['OAI-SearchBot', 'ChatGPT-User', 'GPTBot', 'ClaudeBot', 'Claude-User', 'Claude-SearchBot', 'PerplexityBot', 'Perplexity-User', 'Google-Extended', 'Googlebot', 'Bingbot', 'Applebot', 'Applebot-Extended', 'Amazonbot', 'CCBot']) {
      assert.match(robots, new RegExp(`User-agent: ${bot}\\r?\\nAllow: /`));
    }
    assert.match(robots, /Disallow: \/404\.html/);
    assert.match(robots, /Sitemap: https:\/\/heimdell-tech-ai\.co\.uk\/sitemap\.xml/);
    const sources = ['mcp.mjs', 'mcp-tools.mjs', 'server-card.mjs'].map((name) => readFileSync(new URL(name, import.meta.url), 'utf8')).join('\n');
    assert.doesNotMatch(sources, /£99(?!\d)/);
  });
});

import { getMotCheckoutOffer, listMotOptions } from './mcp-tools.mjs';

test('list_mot_options returns prices in pounds and takes no payment', async () => {
  const fake = async () => ({ ok: true, json: async () => ({ items: [{ id: 'mot-essential', title: 'Essential', price: 34900 }] }) });
  const out = await listMotOptions({ fetch: fake });
  assert.equal(out.data.options[0].priceGBP, 349);
  assert.equal(out.data.paymentTaken, false);
});

test('get_mot_checkout_offer returns a signed offer, links and books nothing', async () => {
  const fake = async (url, init) => ({ ok: true, json: async () => ({ 'ap2.checkout': { cart_id: JSON.parse(init.body).cart_id, checkout_jwt: 'a.b.c', checkout_hash: 'h', amount_cents: 54900, currency: 'GBP' }, jwks: 'https://x/jwks', nextSteps: { pickDate: 'https://calendar.app.google/E9pkh4r8XczvniGCA', pay: 'https://buy.stripe.com/cNi6oA09LcJy2yebs2cZa02' } }) });
  const out = await getMotCheckoutOffer('mot-plus', { fetch: fake });
  assert.equal(out.isError, false);
  assert.equal(out.data.offer.amountPence, 54900);
  assert.match(out.data.nextSteps.pay, /^https:\/\/buy\.stripe\.com\//);
  assert.equal(out.data.paymentTaken, false);
  assert.equal(out.data.appointmentConfirmed, false);
});

test('get_mot_checkout_offer rejects unknown options and survives an outage', async () => {
  const bad = await getMotCheckoutOffer('free-money', { fetch: async () => { throw new Error('should not call'); } });
  assert.equal(bad.isError, true);
  const down = await getMotCheckoutOffer('mot-plus', { fetch: async () => ({ ok: false }) });
  assert.equal(down.isError, true);
});
