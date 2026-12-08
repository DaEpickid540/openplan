// index.js — the OpenPlan MCP server, a Cloudflare Worker.
//
// workers-oauth-provider is the OAuth 2.1 server Claude's custom connectors
// require (dynamic client registration, PKCE, refresh tokens); it guards
// /mcp and hands each request the connected account in ctx.props.
// Everything else — the authorisation step — is connect.js.
//
// The MCP side is stateless: a fresh server per request, no Durable Objects,
// because nothing here needs a session — every tool call reads the planner
// as it stands.

import OAuthProvider from '@cloudflare/workers-oauth-provider';
import { createMcpHandler } from 'agents/mcp';
import { buildServer } from './tools.js';
import { handleConnect } from './connect.js';

const ORIGIN = 'https://openplan-mcp.openplan.workers.dev';

const mcpApi = {
  fetch(request, env, ctx) {
    const handler = createMcpHandler(() => buildServer(env, ctx.props), { route: '/mcp' });
    return handler(request, env, ctx);
  },
};

export default new OAuthProvider({
  apiRoute: '/mcp',
  apiHandler: mcpApi,
  defaultHandler: { fetch: handleConnect },
  authorizeEndpoint: '/authorize',
  tokenEndpoint: '/token',
  clientRegistrationEndpoint: '/register',
  // Claude may identify itself by a client ID metadata document instead of
  // registering; both are accepted, and connect.js checks the redirect either way.
  clientIdMetadataDocumentEnabled: true,
  scopesSupported: ['planner'],
  // RFC 9728: what Claude reads first to find out who issues tokens for /mcp.
  resourceMetadata: {
    resource: `${ORIGIN}/mcp`,
    authorization_servers: [ORIGIN],
    resource_name: 'OpenPlan',
  },
  accessTokenTTL: 60 * 60 * 24 * 7,
  refreshTokenTTL: 60 * 60 * 24 * 180,
});
