# A2A assistant and MCP server

GitHub Pages cannot run the code in `netlify/functions/`, so both protocols run on the Fasthosts VPS, in one Node process.

- A2A: `https://agent.heimdell-tech-ai.co.uk/a2a/v1` (JSON-RPC 2.0, A2A v1.0), advertised in `/.well-known/agent-card.json` and `/.well-known/agent.json` (those two files are the same card).
- MCP: `https://agent.heimdell-tech-ai.co.uk/mcp` (Streamable HTTP). Server card: `https://agent.heimdell-tech-ai.co.uk/mcp/server-card`.
- Code: `server/assistant-server.mjs` serves both. A2A still uses `netlify/functions/_lib/` (`rpc.mjs`, `skill-faq.mjs`, `knowledge.mjs`). MCP tools are `server/mcp.mjs` and `server/mcp-tools.mjs`.
- SDK: `@modelcontextprotocol/server` 2.6.0 and `@modelcontextprotocol/node` 2.1.3. That is the current official TypeScript SDK (spec revision 2026-07-28, and it still accepts the 2025 Streamable HTTP handshake). The older npm package `@modelcontextprotocol/sdk` is the v1 maintenance line and stops at spec 2025-11-25, so this server does not use it.
- Knowledge: read from `https://heimdell-tech-ai.co.uk/knowledge/catalogue.json`, cached 5 minutes. A catalogue change on the site reaches the assistant within 5 minutes. Prices are not copied into the tool code.
- The process listens on `127.0.0.1:8095`. nginx is the public HTTPS front. No authentication: the tools are public catalogue reads plus an enquiry forward.
- Limits: A2A stays at 30 requests/minute per IP and a 32 KB body. MCP defaults to 120 requests/minute per IP (`MCP_RATE_PER_MINUTE`) and the same 32 KB body. Enquiry forwards default to 8 per hour per connecting IP (`ENQUIRY_RATE_PER_HOUR`) and 30 per hour for the whole process (`ENQUIRY_GLOBAL_PER_HOUR`). Claude and ChatGPT call from their own networks, so one IP is shared by many of their users. Raise the env values if that cap is too low.

## MCP tools

`get_services_and_prices`, `answer_question` and `get_contact_and_booking` read the catalogue. Phone, free-first-call wording and the payment wording (pick a date, then pay on Stripe) come from that file.

`list_mot_options` and `get_mot_checkout_offer` call the AP2 sandbox endpoint (`/ap2`, see `ap2-merchant.mjs`). The offer tool returns a merchant-signed checkout JWT plus the calendar and Stripe links. Neither tool books anything or takes payment.

`submit_mot_enquiry` forwards to the existing forms gateway, `https://forms.heimdell-tech-ai.co.uk/heimdell/technology-mot`, which is the `action` of the MOT form and the target of `.github/workflows/verify-business-technology-mot.yml`. It sends only when it has the same required fields as that form: name, business, email, phone, message, postcode, device count and service. Email alone is not enough, because the form requires both email and phone. Anything missing, invalid, or rejected by the gateway is not described as sent: the tool returns the form URL `https://heimdell-tech-ai.co.uk/business-technology-mot.html#booking` and the catalogue phone number. A 303 back to `business-technology-mot.html?sent=1` is the only success signal (the same one the smoke test checks). Success is an enquiry. It does not confirm an appointment or take payment.

## Local run and tests

Node.js 20 or newer.

```bash
cd server
npm ci
npm test
URL=https://heimdell-tech-ai.co.uk node assistant-server.mjs
```

Then `POST http://127.0.0.1:8095/a2a/v1` and `POST http://127.0.0.1:8095/mcp`. From the repo root the start command is `node server/assistant-server.mjs`, with the working directory set to the repo root so `../netlify/functions/_lib/` resolves.

## Deploy on the VPS

The process imports `../netlify/functions/_lib/rpc.mjs` from `server/assistant-server.mjs`, so the copy on disk has to keep that layout. Node 20 or newer is required. The MCP packages do not run on Node 18.

```text
/opt/assistant/server/assistant-server.mjs
/opt/assistant/server/mcp.mjs
/opt/assistant/server/mcp-tools.mjs
/opt/assistant/server/server-card.mjs
/opt/assistant/server/package.json
/opt/assistant/server/package-lock.json
/opt/assistant/netlify/functions/_lib/rpc.mjs
/opt/assistant/netlify/functions/_lib/skill-faq.mjs
/opt/assistant/netlify/functions/_lib/knowledge.mjs
```

Copy `server/` and `netlify/functions/_lib/` into `/opt/assistant/` so those paths stay intact. Then:

```bash
cd /opt/assistant/server
npm ci --omit=dev
systemctl restart heimdell-assistant
```

`npm ci --omit=dev` installs the locked SDK versions and does not install anything the tests need. Run it again whenever `server/package-lock.json` changes.

systemd, if the unit is not already pointed at this layout:

```ini
WorkingDirectory=/opt/assistant
ExecStart=/usr/bin/node server/assistant-server.mjs
Environment=HOST=127.0.0.1
Environment=PORT=8095
Environment=TRUSTED_PROXY=1
Environment=URL=https://heimdell-tech-ai.co.uk
```

`TRUSTED_PROXY=1` makes the rate limit use the last address in `X-Forwarded-For`, which is the address nginx appended. Leave `ENQUIRY_FORM_URL` unset in production so enquiries go to `https://forms.heimdell-tech-ai.co.uk/heimdell/technology-mot`.

Check from the VPS:

```bash
curl -fsS http://127.0.0.1:8095/healthz
curl -fsS -D- http://127.0.0.1:8095/mcp/server-card -o /dev/null
```

The server card response should be `200` and `content-type: application/mcp-server-card+json`.

### nginx

Add this inside the `agent.heimdell-tech-ai.co.uk` HTTPS server. `proxy_buffering off` is what lets Streamable HTTP flush an SSE response instead of holding it. If every location is already proxied to port 8095, this more specific `location /mcp` still needs the buffering lines.

```nginx
location /mcp {
    proxy_pass http://127.0.0.1:8095;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_cache off;
    gzip off;
    proxy_read_timeout 120s;
}
```

Then `nginx -t` and reload nginx. From outside the VPS:

```bash
curl -fsS https://agent.heimdell-tech-ai.co.uk/mcp/server-card
```

The GitHub Pages files (`/.well-known/agent-card.json`, `/.well-known/agent.json`, `/.well-known/ai-catalog.json`, `llms.txt`, `llms-full.txt`, `robots.txt`) go out with the site. The `/mcp` URL stays 404 until this VPS restart and the nginx location are in place. There is no `/.well-known/mcp.json`: the server-card spec (SEP-2127) reserves `GET <streamable-http-url>/server-card` and uses `/.well-known/ai-catalog.json` for domain discovery. The catalogue entry of type `application/mcp-server-card+json` points at the server card.

## Add it in Claude

Confirmed from Claude's docs: [Add a connector that isn't in the directory](https://claude.com/docs/connectors/custom/add-unlisted) and [Get started with custom connectors using remote MCP](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp). Claude connects from Anthropic's network to port 443. The URL is `https://agent.heimdell-tech-ai.co.uk/mcp`. Choose **No sign-in**. This server has no OAuth and no API key.

Free, Pro, Max and Ultra (the docs name the Connectors directory; the help centre says "the connectors page"):

1. Open the Connectors directory, or go to the connectors page.
2. Select Add, then Add custom connector. On Pro and Max the help centre's label is "+ Add" then "Add custom connector".
3. Enter `https://agent.heimdell-tech-ai.co.uk/mcp` and continue.
4. Check the name. Under the sign-in method, choose **No sign-in**.
5. Add the connector. In a chat, open the + menu and turn the connector on under Connectors.

Team and Enterprise: an Owner adds it under **Organization settings > Connectors** (Add, then Custom / Web), same URL, **No sign-in**. Members then find it in their connectors and click Connect. Free plans can add one custom connector.

The help centre does not use the exact label "Settings > Connectors" for an individual account. Organization settings > Connectors is the settings path it does document for Team and Enterprise.

## Add it in ChatGPT

Confirmed from [Connecting custom MCP servers in ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) and the [Apps SDK quickstart](https://developers.openai.com/plugins/build/app-quickstart). That help article says custom MCP connections are for ChatGPT Business and Enterprise/Edu on the web, and that the current Plugins screen does not require Developer Mode to be turned on first.

1. Go to Plugins.
2. Select the plus button, then **Add custom MCP server**.
3. Enter a name and, if you want, a description.
4. Under Connection, enter `https://agent.heimdell-tech-ai.co.uk/mcp`.
5. Configure authentication. This server does not check a token, so leave credentials empty or choose the no-authentication option the form shows.
6. Read the risk warning, tick the acknowledgement, and select **Create as a plugin**.
7. Review the tools it lists.

OpenAI's [App Security Whitepaper](https://cdn.openai.com/business-guides-and-resources/app-security-whitepaper.pdf) still says workspace owners or admins add an MCP custom app in Developer Mode on Enterprise/Business. If the workspace shows that control instead of the Plugins flow above, an admin uses Developer Mode and adds the same URL. The whitepaper does not list a different URL or auth step.

## AP2 sandbox endpoint and second service

`server/ap2-merchant.mjs` is a separate service (`ap2-merchant.service`, port 8791, route `/ap2`). The MCP server runs as its own `heimdell-mcp.service` (port 8096, route `/mcp`) from `/opt/assistant-mcp`, beside the original assistant, which is unchanged. Tests: `node --test` in `server/` and `node server/test-ap2.mjs`.
