import { beforeEach, expect, it, vi } from 'vitest';
const calls = vi.hoisted(() => ({ tools: new Map<string, Function>(), container: vi.fn(), runtime: vi.fn(), verify: vi.fn() }));
vi.mock('cloudflare:workers', () => ({ WorkerEntrypoint: class {} }));
vi.mock('../src/bridge', () => ({ BeeBridge: class {} }));
vi.mock('../src/access', () => ({ verifyAccessJwt: calls.verify }));
vi.mock('@cloudflare/containers', () => ({ getContainer: calls.container }));
vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({ McpServer: class { registerTool(name: string, _config: unknown, fn: Function) { calls.tools.set(name, fn); } } }));
vi.mock('agents/mcp', () => ({ createMcpHandler: () => async () => new Response('protocol ready') }));
import { BeeBridge } from '../src/staging';
import { McpApiHandler } from '../src/mcp-api';
import { signupHandler } from '../src/signup';
import { meteredRead, quotaWeek, type QuotaState } from '../src/quota';

function fixture(limit = '2') {
  const data = new Map<string, unknown>(); let tail = Promise.resolve();
  const txn = { get: async (key: string) => structuredClone(data.get(key)), put: async (key: string, value: unknown) => { data.set(key, structuredClone(value)); } };
  const bridge: any = Object.create(BeeBridge.prototype);
  const env: any = { BEE_ENVIRONMENT: 'staging', SIGNUP_ENABLED: 'true', SELF_SERVICE_ENABLED: 'true', SELF_SERVICE_READ_LIMIT: limit, SELF_SERVICE_POLICY_VERSION: 'monthly-v1', CONSENT_SIGNING_SECRET: 'synthetic-signing', BEE_BRIDGE: { idFromName: (n: string) => n, get: () => bridge } };
  bridge.env = env; bridge.ctx = { storage: { ...txn, transaction: (fn: Function) => { const p = tail.then(() => fn(txn)); tail = p.then(() => {}, () => {}); return p; } } };
  bridge.reserveValidationRequest = calls.runtime;
  return { env, bridge, data };
}
const email = 'synthetic@example.test';
beforeEach(() => { vi.clearAllMocks(); calls.tools.clear(); vi.useFakeTimers(); vi.setSystemTime(Date.parse('2026-09-10T16:00:00Z')); calls.runtime.mockResolvedValue(true); calls.verify.mockResolvedValue({ email }); });
async function connected(env: any, bridge: any, login = email) {
  const record = await bridge.admission('enroll', { email: login });
  const props = { login, beeToken: 'synthetic-token', admissionEpoch: record.epoch };
  const request = new Request('https://staging.example.test/mcp');
  expect((await McpApiHandler.fetch(request, env, { props } as any)).status).toBe(200);
  return record;
}
const text = (r: any) => JSON.parse(r.content[0].text);
it('actual DO serializes last-credit concurrency and a second client shares stored accounting', async () => {
  const { env, bridge, data } = fixture('1'); const r = await bridge.admission('enroll', { email });
  const read = vi.fn(async () => ({ ok: true }));
  const results = await Promise.all(Array.from({ length: 10 }, () => meteredRead(env, email, r.epoch, read)));
  expect(results.filter(x => 'result' in x)).toHaveLength(1); expect(read).toHaveBeenCalledOnce();
  const otherClientEnv = { ...env, SELF_SERVICE_READ_LIMIT: '20', SELF_SERVICE_POLICY_VERSION: 'changed' };
  expect(await meteredRead(otherClientEnv, email, r.epoch, read)).toMatchObject({ error: 'allowance_exhausted' });
  expect((await bridge.quota('usage', { email, epoch: r.epoch })).used).toBe(1);
  expect(data.has(`quota:account:${r.id}`)).toBe(true);
});
it('actual MCP read charges success/pages, refunds failures, docs/setup cost zero, exhaustion preserves protocol', async () => {
  const { env, bridge } = fixture('3'); await connected(env, bridge);
  const fetch = vi.fn(async () => Response.json({ conversation: { id: 'synthetic', transcriptions: [{ utterances: Array.from({ length: 4 }, (_, id) => ({ id, text: 'synthetic '.repeat(900) })) }] } }));
  calls.container.mockReturnValue({ fetch });
  await calls.tools.get('bee_docs')!({}); expect(text(await calls.tools.get('bee_usage')!({})).used).toBe(0);
  const first = text(await calls.tools.get('bee_read')!({ path: '/v1/conversations/synthetic', chunk: 2 }));
  expect(first.body.conversation.transcriptions[0].utterances).toHaveLength(2);
  const second = text(await calls.tools.get('bee_read')!({ path: '/v1/conversations/synthetic', cursor: first.body.utterance_paging.next_cursor, chunk: 2 }));
  expect(second.body.conversation.transcriptions[0].utterances).toHaveLength(2);
  expect(text(await calls.tools.get('bee_usage')!({}))).toMatchObject({ used: 2, remaining: 1 });
  fetch.mockImplementationOnce(async () => new Response('synthetic failure', { status: 500 }));
  expect((await calls.tools.get('bee_read')!({ path: '/v1/facts' })).isError).toBe(true);
  expect(text(await calls.tools.get('bee_usage')!({}))).toMatchObject({ used: 2, remaining: 1 });
  fetch.mockImplementationOnce(async () => Response.json({ facts: [] }) as any);
  await calls.tools.get('bee_read')!({ path: '/v1/facts' });
  const exhausted = await calls.tools.get('bee_read')!({ path: '/v1/facts' });
  expect(text(exhausted)).toMatchObject({ error: 'allowance_exhausted', renewsAt: '2026-09-14T00:00:00.000Z' });
  expect(fetch).toHaveBeenCalledTimes(4); await connected(env, bridge); expect(calls.tools.has('bee_docs')).toBe(true);
});
it('usage and docs remain available after runtime expiry without Container calls', async () => {
  const { env, bridge } = fixture(); calls.runtime.mockResolvedValue(false); await connected(env, bridge);
  expect(text(await calls.tools.get('bee_usage')!({}))).toMatchObject({ ok: true, used: 0 });
  await calls.tools.get('bee_docs')!({}); expect(calls.runtime).not.toHaveBeenCalled(); expect(calls.container).not.toHaveBeenCalled();
  expect((await calls.tools.get('bee_read')!({ path: '/v1/facts' })).isError).toBe(true);
  expect((await calls.tools.get('whoami')!({})).isError).toBe(true); expect(calls.container).not.toHaveBeenCalled();
});
it('verified signup has own usage and disabled rollback does not silently approve', async () => {
  const { env, bridge } = fixture();
  const page = await signupHandler(new Request('https://staging.example.test/signup'), env);
  expect(await page!.text()).toContain('Connect your Bee');
  const r = await bridge.admission('status', { email }); expect(r.status).toBe('pending');
  env.SELF_SERVICE_ENABLED = 'false';
  const response = await McpApiHandler.fetch(new Request('https://staging.example.test/mcp'), env, { props: { login: email, beeToken: 'synthetic', admissionEpoch: r.epoch } } as any);
  expect(response.status).toBe(403); expect(calls.container).not.toHaveBeenCalled();
});
it('owner first approval preserves saved MCP grant, rejects old denial form with409, and later denial invalidates it', async () => {
  const { env, bridge } = fixture(); const r = await connected(env, bridge);
  env.STAGING_PREVIEW_AUD = 'synthetic-owner-aud'; env.STAGING_OWNER_EMAIL = 'owner@example.test';
  calls.verify.mockResolvedValue({ email: env.STAGING_OWNER_EMAIL });
  const nonce = await bridge.admission('nonce', { email: env.STAGING_OWNER_EMAIL });
  const decide = (status: string, value: string) => signupHandler(new Request('https://staging.example.test/admin/decision', { method: 'POST', headers: { Origin: 'https://staging.example.test', 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ id: r.id, status, nonce: value }) }), env);
  expect((await decide('approved', nonce[r.id + ':approved']))?.status).toBe(303);
  expect((await decide('denied', nonce[r.id + ':denied']))?.status).toBe(409);
  const request = new Request('https://staging.example.test/mcp');
  const saved = { props: { login: email, beeToken: 'synthetic-token', admissionEpoch: r.epoch } } as any;
  expect((await McpApiHandler.fetch(request, env, saved)).status).toBe(200);
  env.SELF_SERVICE_ENABLED = 'false';
  expect((await McpApiHandler.fetch(request, env, saved)).status).toBe(200);
  const fresh = await bridge.admission('nonce', { email: env.STAGING_OWNER_EMAIL });
  expect((await decide('denied', fresh[r.id + ':denied']))?.status).toBe(303);
  expect((await McpApiHandler.fetch(request, env, saved)).status).toBe(403);
  const reapprove = await bridge.admission('nonce', { email: env.STAGING_OWNER_EMAIL });
  expect((await decide('approved', reapprove[r.id + ':approved']))?.status).toBe(303);
  expect((await McpApiHandler.fetch(request, env, saved)).status).toBe(403);
});
it('denial while upstream is running discards successful data; exception refunds once', async () => {
  const { env, bridge } = fixture(); const r = await connected(env, bridge);
  const result = await meteredRead(env, email, r.epoch, async () => {
    const nonce = await bridge.admission('nonce', { email: 'owner@example.test', id: r.id, status: 'denied' });
    await bridge.admission('decision', { email: 'owner@example.test', id: r.id, status: 'denied', nonce });
    return { ok: true, body: 'synthetic data' };
  });
  expect(result).toEqual({ error: 'unavailable' });
  const another = await bridge.admission('enroll', { email: 'other@example.test' });
  expect(await meteredRead(env, another.email, another.epoch, async () => { throw new Error('private synthetic diagnostic'); })).toEqual({ error: 'unavailable' });
  expect(await bridge.quota('usage', { email: another.email, epoch: another.epoch })).toMatchObject({ used: 0, reserved: 0 });
});

async function quotaClient(env: any, bridge: any, login: string) {
  const record = await connected(env, bridge, login);
  const read = calls.tools.get('bee_read')!;
  const usage = calls.tools.get('bee_usage')!;
  return {
    record,
    read: async () => text(await read({ path: '/v1/facts' })),
    usage: async () => text(await usage({})),
  };
}

it('only the bound owner gets the fixed supplement through the hosted MCP tools and renews in UTC', async () => {
  const { env, bridge, data } = fixture('1');
  env.STAGING_OWNER_EMAIL = '  SYNTHETIC@EXAMPLE.TEST  ';
  const owner = await quotaClient(env, bridge, email);
  const peer = await quotaClient(env, bridge, 'peer@example.test');
  const fetch = vi.fn(async () => Response.json({ facts: [] }));
  calls.container.mockReturnValue({ fetch });

  for (const client of [owner, peer]) {
    expect(await client.read()).toMatchObject({ status: 200 });
    expect(await client.read()).toMatchObject({ error: 'allowance_exhausted' });
  }
  const declaration = `${owner.record.id}:${owner.record.epoch}`;
  env.BEE_OWNER_WEEKLY_SUPPLEMENT = declaration;
  expect(await owner.usage()).toMatchObject({ limit: 701, used: 1, remaining: 700, renewsAt: '2026-09-14T00:00:00.000Z' });
  expect(await owner.read()).toMatchObject({ status: 200 });
  env.BEE_OWNER_WEEKLY_SUPPLEMENT = declaration;
  expect(await owner.usage()).toMatchObject({ limit: 701, used: 2, remaining: 699 });
  expect(await peer.read()).toMatchObject({ error: 'allowance_exhausted' });
  expect(await peer.usage()).toMatchObject({ limit: 1, used: 1, remaining: 0 });

  // Seed the synthetic account at the final supplemental unit to test the transaction boundary.
  const key = `quota:account:${owner.record.id}`;
  const state = data.get(key) as QuotaState;
  const priorWeek = quotaWeek(Date.now()).month;
  state.periods[priorWeek].used = 700;
  data.set(key, state);
  const outcomes = await Promise.all([owner.read(), owner.read(), owner.read()]);
  expect(outcomes.filter(result => result.status === 200)).toHaveLength(1);
  expect(outcomes.filter(result => result.error === 'allowance_exhausted')).toHaveLength(2);

  vi.setSystemTime(Date.parse('2026-09-13T23:59:59Z'));
  expect(await owner.usage()).toMatchObject({ limit: 701, used: 701, remaining: 0 });
  vi.setSystemTime(Date.parse('2026-09-14T00:00:00Z'));
  expect(await owner.usage()).toMatchObject({ limit: 701, used: 0, remaining: 701, renewsAt: '2026-09-21T00:00:00.000Z' });
  expect(await peer.usage()).toMatchObject({ limit: 1, used: 0, remaining: 1 });
  expect(await owner.read()).toMatchObject({ status: 200 });
  expect(fetch).toHaveBeenCalledTimes(5);
});

it('keeps the baseline for absent or malformed declarations, stale epochs and unmatched owners', async () => {
  const { env, bridge } = fixture('1');
  const owner = await quotaClient(env, bridge, email);
  const peer = await quotaClient(env, bridge, 'peer@example.test');
  const valid = `${owner.record.id}:${owner.record.epoch}`;
  const peerDeclaration = `${peer.record.id}:${peer.record.epoch}`;

  const cases = [
    { ownerEmail: email, declaration: undefined },
    { ownerEmail: email, declaration: `${valid}:700` },
    { ownerEmail: email, declaration: `${owner.record.id}:${owner.record.epoch + 1}` },
    { ownerEmail: email, declaration: peerDeclaration },
    { ownerEmail: peer.record.email, declaration: valid },
    { ownerEmail: undefined, declaration: valid },
  ];
  env.ADMIN_OWNER_EMAIL = email;
  for (const { ownerEmail, declaration } of cases) {
    env.STAGING_OWNER_EMAIL = ownerEmail;
    env.BEE_OWNER_WEEKLY_SUPPLEMENT = declaration;
    expect(await owner.usage()).toMatchObject({ limit: 1, remaining: 1 });
    expect(await peer.usage()).toMatchObject({ limit: 1, remaining: 1 });
  }

  env.STAGING_OWNER_EMAIL = email;
  env.BEE_OWNER_WEEKLY_SUPPLEMENT = valid;
  const staleGrant = { props: { login: email, beeToken: 'synthetic-token', admissionEpoch: owner.record.epoch + 1 } };
  const request = new Request('https://staging.example.test/mcp');
  expect((await McpApiHandler.fetch(request, env, staleGrant as any)).status).toBe(403);

  env.BEE_ENVIRONMENT = 'production';
  env.STAGING_OWNER_EMAIL = peer.record.email;
  env.BEE_OWNER_WEEKLY_SUPPLEMENT = peerDeclaration;
  expect(await peer.usage()).toMatchObject({ limit: 1, remaining: 1 });
  env.BEE_OWNER_WEEKLY_SUPPLEMENT = valid;
  expect(await owner.usage()).toMatchObject({ limit: 701, remaining: 701 });
});

it('settles a supplemental read issued before declaration removal and blocks new reservations', async () => {
  const { env, bridge, data } = fixture('1');
  env.STAGING_OWNER_EMAIL = email;
  const owner = await quotaClient(env, bridge, email);
  env.BEE_OWNER_WEEKLY_SUPPLEMENT = `${owner.record.id}:${owner.record.epoch}`;
  const fetch = vi.fn(async () => Response.json({ facts: [] }));
  calls.container.mockReturnValue({ fetch });
  expect(await owner.read()).toMatchObject({ status: 200 });

  fetch.mockImplementationOnce(async () => {
    delete env.BEE_OWNER_WEEKLY_SUPPLEMENT;
    expect(await owner.usage()).toMatchObject({ limit: 1, used: 1, reserved: 1, remaining: 0 });
    expect(await owner.read()).toMatchObject({ error: 'allowance_exhausted' });
    return Response.json({ facts: [] });
  });
  expect(await owner.read()).toMatchObject({ status: 200 });
  expect(await owner.usage()).toMatchObject({ limit: 1, used: 2, reserved: 0, remaining: 0 });
  expect(await owner.read()).toMatchObject({ error: 'allowance_exhausted' });
  expect(fetch).toHaveBeenCalledTimes(2);

  const state = data.get(`quota:account:${owner.record.id}`) as QuotaState;
  expect(state.periods[quotaWeek(Date.now()).month]).toMatchObject({ limit: 1, used: 2 });
});
