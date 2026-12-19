// MCP Server Card (SEP-2127 / ext-server-card). Served at GET /mcp/server-card.
// Identity here must match the McpServer constructor (name and version).
export const MCP_SERVER_NAME = 'uk.co.heimdell-tech-ai/assistant';
export const MCP_SERVER_VERSION = '1.0.0';
export const MCP_ENDPOINT = 'https://agent.heimdell-tech-ai.co.uk/mcp';

// initialize negotiates the legacy list from @modelcontextprotocol/server 2.6.
// 2026-07-28 is spoken on the modern path (server/discover), not via initialize.
export const INITIALIZE_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07'
];
export const SUPPORTED_PROTOCOL_VERSIONS = [
  '2026-07-28',
  ...INITIALIZE_PROTOCOL_VERSIONS
];

export const SERVER_CARD = {
  $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
  name: MCP_SERVER_NAME,
  version: MCP_SERVER_VERSION,
  title: 'Heimdell Tech Ai Assistant',
  description: 'Public, unauthenticated MCP server for Heimdell Tech Ai Ltd. Answers from the published knowledge catalogue and can forward a complete Business Technology MOT enquiry to the existing website form. MCP returns a signed checkout offer with the calendar booking link and Stripe payment links so the customer completes payment on Stripe.',
  websiteUrl: 'https://heimdell-tech-ai.co.uk/',
  remotes: [
    {
      type: 'streamable-http',
      url: MCP_ENDPOINT,
      supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS
    }
  ]
};
