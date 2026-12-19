// Tool implementations for the public MCP server. Prices, phone and payment
// wording come from knowledge/catalogue.json. The enquiry forward uses the
// same POST the website form and the production smoke test already use.
import { getCatalogue, searchKnowledge } from '../netlify/functions/_lib/knowledge.mjs';

export const ENQUIRY_PAGE = 'https://heimdell-tech-ai.co.uk/business-technology-mot.html#booking';
export const FORMS_ENDPOINT = 'https://forms.heimdell-tech-ai.co.uk/heimdell/technology-mot';
export const ENQUIRY_CONFIRMATION = 'I understand this is an enquiry, not a confirmed appointment';

// Option values from the enquiry form in business-technology-mot.html.
// device-count uses an en dash, matching the <option> text.
export const DEVICE_OPTIONS = ['1–5', '6–10', '11–20', '21+', 'Not sure'];
export const SERVICE_OPTIONS = [
  'Introductory Essential MOT — £199 (subject to availability)',
  'Essential MOT — £349',
  'Business MOT Plus — £549',
  'Business MOT Premium — £749',
  'On-site IT Repairs — £65/hour plus parts',
  'Monthly IT maintenance — from £149/month',
  'AI systems audit',
  'Cyber security assessment',
  'Staff cyber security training',
  'Advice on best package'
];

const enquiryHits = new Map();
const enquiryGlobal = [];

export function resetEnquiryLimits() {
  enquiryHits.clear();
  enquiryGlobal.length = 0;
}

function enquiryIpLimit() {
  const n = Number(process.env.ENQUIRY_RATE_PER_HOUR || 8);
  return Number.isFinite(n) && n > 0 ? n : 8;
}

function enquiryGlobalLimit() {
  const n = Number(process.env.ENQUIRY_GLOBAL_PER_HOUR || 30);
  return Number.isFinite(n) && n > 0 ? n : 30;
}

function recent(list, windowMs) {
  const now = Date.now();
  return list.filter((t) => now - t < windowMs);
}

const HOUR = 60 * 60 * 1000;

function enquiryLimited(ip) {
  const mine = recent(enquiryHits.get(ip) || [], HOUR);
  enquiryHits.set(ip, mine);
  const all = recent(enquiryGlobal, HOUR);
  enquiryGlobal.length = 0;
  enquiryGlobal.push(...all);
  return mine.length >= enquiryIpLimit() || all.length >= enquiryGlobalLimit();
}

function markEnquiry(ip) {
  const now = Date.now();
  const mine = recent(enquiryHits.get(ip) || [], HOUR);
  mine.push(now);
  enquiryHits.set(ip, mine);
  const all = recent(enquiryGlobal, HOUR);
  all.push(now);
  enquiryGlobal.length = 0;
  enquiryGlobal.push(...all);
  if (enquiryHits.size > 10000) enquiryHits.clear();
}

function text(value) {
  if (value == null) return '';
  return String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim();
}

function singleLine(value, max) {
  return text(value).replace(/\s+/g, ' ').slice(0, max);
}

function faq(catalogue, id) {
  return (catalogue.faqs || []).find((entry) => entry.id === id) || null;
}

function bookingUrl(catalogue) {
  const answers = (catalogue.faqs || []).map((entry) => entry.answer || '').join('\n');
  const match = answers.match(/https:\/\/heimdell-tech-ai\.co\.uk\/business-technology-mot\.html#booking/);
  return match ? match[0] : ENQUIRY_PAGE;
}

async function contactFacts() {
  const catalogue = await getCatalogue();
  const org = catalogue.organisation || {};
  const payment = faq(catalogue, 'mot-pay-online');
  const firstCall = faq(catalogue, 'free-first-call');
  const paymentAnswer = payment ? payment.answer : '';
  return {
    catalogueVersion: catalogue.version,
    phone: org.telephone || null,
    email: org.email || null,
    openingHours: org.openingHours || null,
    freeFirstCall: org.freeFirstCall || null,
    freeFirstCallDetail: firstCall ? firstCall.answer : null,
    enquiryFormUrl: bookingUrl(catalogue),
    payment: paymentAnswer || null,
    onlineCheckout: paymentAnswer ? /no online checkout/i.test(paymentAnswer) ? false : /stripe|payment link|pay by card|pay online/i.test(paymentAnswer) ? true : null : null
  };
}

function toolResult(data, isError = false) {
  return { isError, data };
}

export async function getServicesAndPrices() {
  const catalogue = await getCatalogue();
  const facts = await contactFacts();
  const services = (catalogue.services || []).map((service) => ({
    id: service.id,
    name: service.name,
    summary: service.summary,
    pricingModel: service.pricingModel,
    url: service.url
  }));
  return toolResult({
    catalogueVersion: catalogue.version,
    services,
    payment: facts.payment,
    onlineCheckout: facts.onlineCheckout,
    enquiryFormUrl: facts.enquiryFormUrl
  });
}

export async function answerQuestion(question) {
  const query = text(question).slice(0, 500);
  if (!query) return toolResult({ error: 'question is required' }, true);
  const { matches, catalogueVersion } = await searchKnowledge(query, 3);
  if (matches.length === 0) {
    const facts = await contactFacts();
    const reach = [facts.email, facts.phone].filter(Boolean).join(' or ');
    return toolResult({
      catalogueVersion,
      confidence: 'none',
      matches: [],
      answer: reach
        ? `No matching entry in the knowledge catalogue. Contact Heimdell Tech Ai at ${reach}. Enquiry form: ${facts.enquiryFormUrl}.`
        : 'No matching entry in the knowledge catalogue.'
    });
  }
  const [best, ...rest] = matches;
  let answer = best.answer;
  if (rest.length) answer += `\n\nRelated: ${rest.map((match) => match.question).join(' | ')}`;
  const confidence = best.score >= 6 ? 'high' : best.score >= 3 ? 'medium' : 'low';
  return toolResult({ catalogueVersion, confidence, answer, matches });
}

export async function getContactAndBooking() {
  const facts = await contactFacts();
  return toolResult({
    ...facts,
    appointmentConfirmed: false,
    paymentTaken: false,
    note: 'This response does not book an appointment or take payment.'
  });
}

export function normalizeDeviceCount(value) {
  const compact = singleLine(value, 20).replace(/\s+/g, '').replace(/-/g, '–');
  if (compact.toLowerCase() === 'notsure') return 'Not sure';
  return DEVICE_OPTIONS.includes(compact) ? compact : null;
}

export function normalizeService(value) {
  const trimmed = singleLine(value, 160);
  return SERVICE_OPTIONS.find((option) => option === trimmed) || null;
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 160;
}

function validPhone(value) {
  if (value.length > 45 || !/^[0-9+().\-\s]+$/.test(value)) return false;
  const digits = value.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 20;
}

function validPostcode(value) {
  return value.length >= 2 && value.length <= 12 && /^[A-Za-z0-9 ]+$/.test(value);
}

// ip is the connecting address (Claude and ChatGPT share their own egress addresses).
// deps.fetchImpl and deps.endpoint exist so tests never post to the live forms host.
export async function submitMotEnquiry(input, ip, deps = {}) {
  const raw = input || {};
  const name = singleLine(raw.name, 101);
  const business = singleLine(raw.business, 141);
  const email = singleLine(raw.email, 161);
  const phone = singleLine(raw.phone, 46);
  const message = text(raw.message);
  const postcode = singleLine(raw.postcode, 13);
  const deviceCount = normalizeDeviceCount(raw.deviceCount);
  const service = normalizeService(raw.service);

  let facts = null;
  try { facts = await contactFacts(); }
  catch { facts = null; }

  const enquiryFormUrl = facts ? facts.enquiryFormUrl : ENQUIRY_PAGE;
  const base = {
    submitted: false,
    appointmentConfirmed: false,
    paymentTaken: false,
    enquiryFormUrl,
    phone: facts ? facts.phone : null,
    email: facts ? facts.email : null,
    freeFirstCall: facts ? facts.freeFirstCall : null,
    payment: facts ? facts.payment : null,
    onlineCheckout: facts ? facts.onlineCheckout : null
  };

  const errors = [];
  if (!name) errors.push('name is required');
  else if (name.length > 100) errors.push('name is too long');
  if (!business) errors.push('business is required');
  else if (business.length > 140) errors.push('business is too long');
  if (!message.trim()) errors.push('message is required');
  else if (message.length > 1200) errors.push('message is too long');
  if (email && !validEmail(email)) errors.push('email is not a valid email address');
  else if (email.length > 160) errors.push('email is too long');
  if (phone && !validPhone(phone)) errors.push('phone must contain 7 to 20 digits');
  else if (phone.length > 45) errors.push('phone is too long');
  if (postcode.length > 12) errors.push('postcode is too long');
  if (raw.deviceCount != null && String(raw.deviceCount).trim() && !deviceCount) {
    errors.push(`deviceCount must be one of: ${DEVICE_OPTIONS.join(', ')}`);
  }
  if (raw.service != null && String(raw.service).trim() && !service) {
    errors.push('service must be one of the website form option values');
  }
  if (postcode && !validPostcode(postcode)) errors.push('postcode must be 2 to 12 letters, numbers or spaces');
  if (errors.length) return toolResult({ ...base, errors, missing: [] });

  const missing = [];
  if (!email) missing.push('email');
  if (!phone) missing.push('phone');
  if (!postcode) missing.push('postcode');
  if (!deviceCount) missing.push('deviceCount');
  if (!service) missing.push('service');
  if (missing.length) {
    return toolResult({
      ...base,
      missing,
      reason: 'The enquiry was not sent. The website form requires name, business, email, phone, postcode, device count, service and a message. Use the form or the phone number instead, or call this tool again with the missing fields.',
      accepted: { name, business, email: email || null, phone: phone || null, message, postcode: postcode || null, deviceCount, service },
      deviceCountOptions: DEVICE_OPTIONS,
      serviceOptions: SERVICE_OPTIONS
    });
  }

  const address = ip || 'unknown';
  if (enquiryLimited(address)) {
    return toolResult({
      ...base,
      rateLimited: true,
      reason: 'Enquiry limit reached for now, so this one was not sent. Use the form or the phone number.'
    });
  }

  const body = new URLSearchParams({
    'form-name': 'technology-mot',
    name,
    company: business,
    email,
    phone,
    postcode,
    'device-count': deviceCount,
    service,
    notes: message,
    'enquiry-confirmation': ENQUIRY_CONFIRMATION
  });
  const endpoint = deps.endpoint || process.env.ENQUIRY_FORM_URL || FORMS_ENDPOINT;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  markEnquiry(address);

  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(12000),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html,application/json',
        Origin: 'https://heimdell-tech-ai.co.uk'
      },
      body
    });
  } catch (error) {
    console.error('mot enquiry forward failed', error && error.name);
    return toolResult({
      ...base,
      reason: 'The forms gateway could not be reached, so the enquiry was not confirmed as sent. Use the form or the phone number.'
    });
  }

  const location = response.headers.get('location') || '';
  const accepted = response.status === 303 && /business-technology-mot\.html\?sent=1/i.test(location);
  if (!accepted) {
    console.error('mot enquiry gateway status', response.status);
    return toolResult({
      ...base,
      gatewayStatus: response.status,
      reason: 'The forms gateway did not confirm the enquiry, so treat it as not sent. Use the form or the phone number.'
    });
  }

  return toolResult({
    ...base,
    submitted: true,
    reason: facts && facts.payment
      ? `The enquiry was accepted by the forms gateway. It is not a confirmed appointment and no payment was taken. ${facts.payment}`
      : 'The enquiry was accepted by the forms gateway. It is not a confirmed appointment and no payment was taken.',
    gatewayStatus: response.status
  });
}

// ---- AP2 sandbox helpers (no money moves; the customer pays on Stripe)
export const AP2_BASE = process.env.AP2_BASE_URL || 'https://agent.heimdell-tech-ai.co.uk/ap2';
export const MOT_OPTION_IDS = ['mot-essential-intro', 'mot-essential', 'mot-plus', 'mot-premium'];

export async function listMotOptions(deps = {}) {
  const f = deps.fetch || fetch;
  const res = await f(`${AP2_BASE}/catalog`, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) return toolResult({ error: 'The option list is unavailable. See https://heimdell-tech-ai.co.uk/agent-booking.html' }, true);
  const body = await res.json();
  return toolResult({
    currency: 'GBP',
    options: (body.items || []).map((i) => ({ id: i.id, title: i.title, priceGBP: i.price / 100 })),
    note: 'Pass an option id to get_mot_checkout_offer. Nothing is booked or charged by this tool.',
    paymentTaken: false
  });
}

export async function getMotCheckoutOffer(optionId, deps = {}) {
  const id = text(optionId);
  if (!MOT_OPTION_IDS.includes(id)) return toolResult({ error: `option must be one of: ${MOT_OPTION_IDS.join(', ')}` }, true);
  const f = deps.fetch || fetch;
  const res = await f(`${AP2_BASE}/checkout`, { method: 'POST', body: JSON.stringify({ cart_id: id }), signal: AbortSignal.timeout(8000) });
  if (!res.ok) return toolResult({ error: 'The checkout offer is unavailable. See https://heimdell-tech-ai.co.uk/agent-booking.html' }, true);
  const body = await res.json();
  const offer = body['ap2.checkout'] || {};
  return toolResult({
    offer: { optionId: offer.cart_id, amountPence: offer.amount_cents, currency: offer.currency, checkoutJwt: offer.checkout_jwt, checkoutHash: offer.checkout_hash, publicKeys: body.jwks },
    nextSteps: body.nextSteps,
    forTheCustomer: 'Step 1: pick a date in the calendar link. Step 2: pay on the Stripe link. An onboarding call with our team follows payment. The customer enters their own payment details on Stripe.',
    status: 'sandbox: signed offer only. AP2 payment is not accepted; this tool books nothing and takes no payment.',
    appointmentConfirmed: false,
    paymentTaken: false
  });
}
