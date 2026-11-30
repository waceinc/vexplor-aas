/**
 * vexplor.connect/1 — the receiving side (AAS Studio), part 1: descriptor, connection request and token pick-up.
 * The protocol is specified in the vexplor.connect/1 document (DataFlows repository, docs/connect); these tests pin the
 * paths, statuses and error names it fixes. Part 2 (using the token, admin-only approval, hashes only) is connect-access.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { bodyOf, connected, pending, poll, requestConnection, setup } from './helpers/connect.js';

describe('descriptor', () => {
  it('GET /.well-known/vexplor-connect answers without login, with the approval screen as an absolute address', async () => {
    const env = await setup();
    const reply = await env.call('GET', '/.well-known/vexplor-connect');
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({
      protocol: 'vexplor.connect/1',
      product: 'aas-studio',
      endpoints: { requests: '/connect/v1/requests', token: '/connect/v1/token' },
      approvalUrl: 'http://aas.test/integrations?tab=apps',
      scopes: ['aas:read', 'values:read', 'events:read'],
    });
    expect(typeof bodyOf(reply)['productVersion']).toBe('string');
  });

  it('uses the configured public address when there is one', async () => {
    const env = await setup({ publicBaseUrl: 'https://aas.example.com/' });
    const reply = await env.call('GET', '/.well-known/vexplor-connect');
    expect(bodyOf(reply)['approvalUrl']).toBe('https://aas.example.com/integrations?tab=apps');
  });

  it('is answered even on a server with an API key set (before the key check)', async () => {
    const env = await setup({ auth: { tokens: ['full-key'], readOnlyTokens: [] } });
    expect((await env.call('GET', '/.well-known/vexplor-connect')).status).toBe(200);
    expect((await env.call('POST', '/connect/v1/requests', { body: { appName: 'X', scopes: ['aas:read'] } })).status).toBe(201);
  });
});

describe('connection request', () => {
  it('answers 201 with a 43-character request id, a 4-4 code, 600 s and the approval address with the code', async () => {
    const env = await setup();
    const made = await requestConnection(env);
    expect(made.requestId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made.userCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(made.expiresIn).toBe(600);
    expect(made.interval).toBe(5);
    expect(made.approvalUrl).toBe(`http://aas.test/integrations?tab=apps&code=${made.userCode}`);
  });

  it.each([
    ['no app name', { scopes: ['aas:read'] }],
    ['empty app name', { appName: '', scopes: ['aas:read'] }],
    ['app name over 80 characters', { appName: 'x'.repeat(81), scopes: ['aas:read'] }],
    ['no scopes', { appName: 'X' }],
    ['empty scopes', { appName: 'X', scopes: [] }],
    ['a scope this server does not give', { appName: 'X', scopes: ['aas:read', 'aas:write'] }],
    ['an app address that is not http(s)', { appName: 'X', appUrl: 'javascript:alert(1)', scopes: ['aas:read'] }],
    ['a body that is not an object', ['X']],
  ])('refuses %s with 400 invalid_request', async (_name, body) => {
    const env = await setup();
    const reply = await env.call('POST', '/connect/v1/requests', { body });
    expect(reply.status).toBe(400);
    expect(bodyOf(reply)['error']).toBe('invalid_request');
    expect(typeof bodyOf(reply)['message']).toBe('string');
  });

  it('accepts an app name of exactly 80 characters (Korean counts by character)', async () => {
    const env = await setup();
    const reply = await env.call('POST', '/connect/v1/requests', { body: { appName: '가'.repeat(80), scopes: ['events:read'] } });
    expect(reply.status).toBe(201);
  });

  it('allows 10 requests a minute per address, then 429', async () => {
    const env = await setup();
    for (let i = 0; i < 10; i += 1) await requestConnection(env, ['aas:read'], '203.0.113.9');
    const over = await env.call('POST', '/connect/v1/requests', { body: { appName: 'X', scopes: ['aas:read'] }, address: '203.0.113.9' });
    expect(over.status).toBe(429);
    expect(over.headers['retry-after']).toBeDefined();
    // Another address is not affected, and a minute later the first one may ask again
    await requestConnection(env, ['aas:read'], '203.0.113.10');
    env.time.advance(61_000);
    await requestConnection(env, ['aas:read'], '203.0.113.9');
  });
});

describe('token pick-up', () => {
  it('pending → approved → the token once → expired_token the second time', async () => {
    const env = await setup();
    const request = await requestConnection(env);
    const first = await poll(env, request.requestId);
    expect(first.status).toBe(400);
    expect(bodyOf(first)['error']).toBe('authorization_pending');

    const items = await pending(env);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ userCode: request.userCode, appName: 'DataFlows (factory-a)', appUrl: 'https://df.example.com', scopes: ['aas:read', 'values:read'], status: 'pending' });
    const approved = await env.call('POST', `/connect/admin/requests/${items[0]!.id}/approve`, { cookie: env.admin, body: {} });
    expect(approved.status).toBe(200);

    env.time.advance(5_000);
    const token = await poll(env, request.requestId);
    expect(token.status).toBe(200);
    const body = bodyOf(token) as { accessToken: string; tokenType: string; scopes: string[]; grantId: string };
    expect(body.accessToken).toMatch(/^vct_[A-Za-z0-9_-]{43}$/);
    expect(body.tokenType).toBe('Bearer');
    expect(body.scopes).toEqual(['aas:read', 'values:read']);
    expect(body.grantId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    env.time.advance(5_000);
    const again = await poll(env, request.requestId);
    expect(again.status).toBe(400);
    expect(bodyOf(again)['error']).toBe('expired_token');
  });

  it('an approval may narrow the scopes; the token carries only those', async () => {
    const env = await setup();
    const token = await connected(env, ['aas:read', 'values:read', 'events:read'], ['aas:read']);
    expect(token.scopes).toEqual(['aas:read']);
  });

  it('an approval may not widen the scopes', async () => {
    const env = await setup();
    await requestConnection(env, ['aas:read']);
    const [item] = await pending(env);
    const reply = await env.call('POST', `/connect/admin/requests/${item!.id}/approve`, { cookie: env.admin, body: { scopes: ['aas:read', 'events:read'] } });
    expect(reply.status).toBe(400);
    const empty = await env.call('POST', `/connect/admin/requests/${item!.id}/approve`, { cookie: env.admin, body: { scopes: [] } });
    expect(empty.status).toBe(400);
  });

  it('denied → access_denied', async () => {
    const env = await setup();
    const request = await requestConnection(env);
    const [item] = await pending(env);
    expect((await env.call('POST', `/connect/admin/requests/${item!.id}/deny`, { cookie: env.admin })).status).toBe(200);
    const reply = await poll(env, request.requestId);
    expect(reply.status).toBe(400);
    expect(bodyOf(reply)['error']).toBe('access_denied');
  });

  it('after 10 minutes the request is expired_token, approved or not', async () => {
    const env = await setup();
    const request = await requestConnection(env);
    env.time.advance(600_001);
    const reply = await poll(env, request.requestId);
    expect(bodyOf(reply)['error']).toBe('expired_token');
    expect(await pending(env)).toHaveLength(0);
  });

  it('an unknown request id is expired_token', async () => {
    const env = await setup();
    const reply = await poll(env, 'A'.repeat(43));
    expect(reply.status).toBe(400);
    expect(bodyOf(reply)['error']).toBe('expired_token');
  });

  it('asking again sooner than the interval is slow_down', async () => {
    const env = await setup();
    const request = await requestConnection(env);
    expect(bodyOf(await poll(env, request.requestId))['error']).toBe('authorization_pending');
    env.time.advance(1_000);
    const fast = await poll(env, request.requestId);
    expect(fast.status).toBe(400);
    expect(bodyOf(fast)['error']).toBe('slow_down');
    env.time.advance(5_000);
    expect(bodyOf(await poll(env, request.requestId))['error']).toBe('authorization_pending');
  });

  it('the screen link with ?code= marks that request', async () => {
    const env = await setup();
    const first = await requestConnection(env);
    await requestConnection(env, ['events:read']);
    const items = await pending(env, first.userCode.toLowerCase());
    expect(items.filter((item) => item.highlight).map((item) => item.userCode)).toEqual([first.userCode]);
  });
});
