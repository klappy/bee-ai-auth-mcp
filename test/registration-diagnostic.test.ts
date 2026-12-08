// Local synthetic regression for /register on the production entry (src/hosted.ts).
// Kitchen ticket rail/2-cooking/2026-12-08-bee-chatgpt-authorization. Synthetic values only.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const calls = vi.hoisted(() => ({ auth: vi.fn(), api: vi.fn(), reserve: vi.fn() }));
vi.mock('cloudflare:workers', () => ({ WorkerEntrypoint: class {} }));
vi.mock('@cloudflare/containers', () => ({ getContainer: vi.fn() }));
vi.mock('../src/bridge', () => ({ BeeBridge: class {} }));
vi.mock('../src/bee-auth', () => ({ BeeAuthHandler: { fetch: calls.auth } }));
vi.mock('../src/mcp-api', () => ({ McpApiHandler: { fetch: calls.api } }));
import production, { BeeBridge } from '../src/hosted';

const origin = 'https://production.example.test';
const redirect = 'https://client.example.test/cb';
const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
function fixture(): any {
  const data = new Map<string, any>();
  const txn = { get: async (key: string) => structuredClone(data.get(key)), put: async (key: string, value: unknown) => { data.set(key, structuredClone(value)); } };
  const bridge: any = Object.create(BeeBridge.prototype);
  const env: any = { BEE_ENVIRONMENT: 'production', SIGNUP_ENABLED: 'true', CONSENT_SIGNING_SECRET: 'synthetic-signing', GITHUB_CLIENT_SECRET: 'synthetic-hmac', ALLOWED_GITHUB_LOGIN: 'existing-login',
    BEE_BRIDGE: { idFromName: (name: string) => name, get: () => bridge },
    OAUTH_KV: { get: async (key: string, type?: string | { type: string }) => { const value = data.get('kv:' + key); return value === undefined ? null : (typeof type === 'object' ? type.type : type) === 'json' ? JSON.parse(value) : value; }, put: async (key: string, value: string) => { data.set('kv:' + key, value); }, delete: async (key: string) => { data.delete('kv:' + key); }, list: async () => ({ keys: [], list_complete: true }) } };
  bridge.env = env; bridge.ctx = { storage: { transaction: async (fn: Function) => fn(txn) } }; bridge.reserveValidationRequest = calls.reserve;
  return { env, data };
}
const register = (env: any, body: string, contentType = 'application/json') =>
  production.fetch(new Request(origin + '/register', { method: 'POST', headers: { 'Content-Type': contentType }, body }), env, ctx);
const cases = [
  { name: 'malformed JSON', body: '{"redirect_uris": [', status: 400, error: 'invalid_client_metadata', category: 'malformed_json', bee: true },
  { name: 'invalid redirect metadata', body: JSON.stringify({ redirect_uris: ['http://client.example.test/cb'] }), status: 400, error: 'invalid_redirect_uri', category: 'invalid_metadata', bee: true },
  { name: 'non-JSON content type', body: JSON.stringify({ redirect_uris: [redirect] }), contentType: 'text/plain', status: 400, error: 'invalid_client_metadata', category: 'unclassified', bee: true },
  { name: 'provider-rejected metadata', body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'synthetic-unsupported' }), status: 400, error: 'invalid_client_metadata', category: 'unclassified', bee: false },
] as const;

let log: ReturnType<typeof vi.spyOn>; let warn: ReturnType<typeof vi.spyOn>; let error: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks(); calls.reserve.mockResolvedValue(false); calls.api.mockResolvedValue(new Response('mcp'));
  log = vi.spyOn(console, 'log').mockImplementation(() => {}); warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); error = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

it.each(cases)('keeps the $name rejection response unchanged and stores no client', async c => {
  const { env, data } = fixture();
  const response = await register(env, c.body, 'contentType' in c ? c.contentType : undefined);
  expect(response.status).toBe(c.status);
  const body = await response.json() as Record<string, unknown>;
  expect(body.error).toBe(c.error);
  if (c.bee) { expect(body).toEqual({ error: c.error }); expect(response.headers.get('Cache-Control')).toBe('no-store'); }
  expect([...data.keys()].filter(k => k.startsWith('kv:client:'))).toEqual([]);
});

it.each(cases)('emits exactly one fixed allowlisted record for $name', async c => {
  const { env } = fixture();
  await register(env, c.body, 'contentType' in c ? c.contentType : undefined);
  expect(log.mock.calls).toEqual([[JSON.stringify({ event: 'registration_rejected', category: c.category })]]);
  // The provider's own pre-existing console.warn on its rejections is not this diagnostic and is unchanged.
  expect(warn).toHaveBeenCalledTimes(c.bee ? 0 : 1); expect(error).not.toHaveBeenCalled();
  const record = JSON.parse(log.mock.calls[0][0] as string);
  expect(Object.keys(record)).toEqual(['event', 'category']);
  expect(['malformed_json', 'invalid_metadata', 'unclassified']).toContain(record.category);
  for (const leak of [origin, 'client.example.test', 'synthetic', 'redirect_uris', '/register']) expect(log.mock.calls[0][0]).not.toContain(leak);
});

it('keeps successful registration and authorization unchanged, emitting nothing', async () => {
  const { env } = fixture();
  const reg = await register(env, JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' }));
  expect(reg.status).toBe(201);
  const client = await reg.json() as any;
  expect(client.client_id).toMatch(/\S/); expect(client.redirect_uris).toEqual([redirect]); expect(client.client_secret).toBeUndefined();
  const verifier = 'synthetic-registration-diagnostic-verifier-0123456789';
  const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
  calls.auth.mockImplementationOnce(async (_request: Request, authEnv: any) => {
    const grant = await authEnv.OAUTH_PROVIDER.completeAuthorization({ request: { responseType: 'code', clientId: client.client_id, redirectUri: redirect, scope: ['bee_read'], state: 'synthetic', codeChallenge: challenge, codeChallengeMethod: 'S256', resource: origin + '/mcp' }, userId: 'existing-login', metadata: {}, scope: ['bee_read'], props: { login: 'existing-login', beeToken: 'synthetic-bee' } });
    return Response.redirect(grant.redirectTo);
  });
  const authorize = await production.fetch(new Request(origin + '/authorize?' + new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'synthetic' })), env, ctx);
  expect(authorize.status).toBe(302);
  const location = new URL(authorize.headers.get('Location')!);
  expect(location.origin + location.pathname).toBe(redirect); expect(location.searchParams.get('state')).toBe('synthetic');
  const issued = await production.fetch(new Request(origin + '/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: client.client_id, grant_type: 'authorization_code', code: location.searchParams.get('code')!, code_verifier: verifier, redirect_uri: redirect }) }), env, ctx);
  expect(issued.status).toBe(200);
  const tokens = await issued.json() as any;
  expect((await production.fetch(new Request(origin + '/mcp', { headers: { Authorization: 'Bearer ' + tokens.access_token } }), env, ctx)).status).toBe(200);
  expect(log).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled(); expect(error).not.toHaveBeenCalled();
});
