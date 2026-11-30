/**
 * vexplor.connect/1 — the receiving side, part 2: what a `vct_` token may read, revocation, last use, restart,
 * approval by an admin session only, and that the store holds hashes only. Part 1 is connect-flow.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { bodyOf, connected, pending, poll, requestConnection, setup } from './helpers/connect.js';

describe('using the token', () => {
  it('opens exactly the approved scopes: aas:read and values:read, not events:read', async () => {
    const env = await setup();
    const { accessToken } = await connected(env, ['aas:read', 'values:read']);
    expect((await env.call('GET', '/packages', { token: accessToken })).status).toBe(200);
    expect((await env.call('GET', `/packages/${env.packageId}/api/v3.0/shells`, { token: accessToken })).status).toBe(200);
    expect((await env.call('GET', `/packages/${env.packageId}/api/v3/shells`, { token: accessToken })).status).toBe(200);
    expect((await env.call('GET', `/packages/${env.packageId}/values`, { token: accessToken })).status).toBe(200);
    expect((await env.call('GET', '/integrations/events', { token: accessToken })).status).toBe(403);
  });

  it('anything outside the scope table is 403 — the package itself, accounts, the connect admin', async () => {
    const env = await setup();
    const { accessToken } = await connected(env, ['aas:read', 'values:read', 'events:read']);
    for (const path of [`/packages/${env.packageId}`, '/auth/users', '/connect/admin/grants', '/edge/status', '/registry/shell-descriptors']) {
      expect((await env.call('GET', path, { token: accessToken })).status, path).toBe(403);
    }
    expect((await env.call('GET', '/integrations/events', { token: accessToken })).status).toBe(200);
  });

  it('a write is 403 even on an approved path', async () => {
    const env = await setup();
    const { accessToken } = await connected(env, ['aas:read']);
    expect((await env.call('POST', '/packages', { token: accessToken, body: {} })).status).toBe(403);
    expect((await env.call('DELETE', `/packages/${env.packageId}`, { token: accessToken })).status).toBe(403);
    expect(await env.store.getPackage(env.packageId)).toBeDefined();
  });

  it('a revoked token is 401, and so is one that never existed', async () => {
    const env = await setup();
    const { accessToken, grantId } = await connected(env, ['aas:read']);
    const grants = await env.call('GET', '/connect/admin/grants', { cookie: env.admin });
    expect(grants.status).toBe(200);
    expect(bodyOf(grants)['items']).toMatchObject([{ grantId, appName: 'DataFlows (factory-a)', scopes: ['aas:read'] }]);
    expect((await env.call('POST', `/connect/admin/grants/${grantId}/revoke`, { cookie: env.admin })).status).toBe(200);
    expect((await env.call('GET', '/packages', { token: accessToken })).status).toBe(401);
    expect((await env.call('GET', '/packages', { token: `vct_${'B'.repeat(43)}` })).status).toBe(401);
    expect(bodyOf(await env.call('GET', '/connect/admin/grants', { cookie: env.admin }))['items']).toEqual([]);
  });

  it('records when the token was last used, without writing on every request', async () => {
    const env = await setup();
    const { accessToken } = await connected(env, ['aas:read']);
    const before = (bodyOf(await env.call('GET', '/connect/admin/grants', { cookie: env.admin }))['items'] as { lastUsedAt: string | null }[])[0]!;
    expect(before.lastUsedAt).toBeNull();
    env.time.advance(1_000);
    await env.call('GET', '/packages', { token: accessToken });
    const after = (bodyOf(await env.call('GET', '/connect/admin/grants', { cookie: env.admin }))['items'] as { lastUsedAt: string | null; createdAt: string }[])[0]!;
    expect(after.lastUsedAt).toBe(new Date(env.time.now()).toISOString());
    expect(typeof after.createdAt).toBe('string');

    // A burst of reads writes the grants at most once
    let writes = 0;
    const put = env.store.putRuntimeState.bind(env.store);
    env.store.putRuntimeState = async (key: string, value: unknown, packageId?: string) => {
      if (key.startsWith('connect.')) writes += 1;
      return put(key, value, packageId);
    };
    for (let i = 0; i < 50; i += 1) {
      env.time.advance(20);
      await env.call('GET', '/packages', { token: accessToken });
    }
    expect(writes).toBeLessThanOrEqual(1);
  });

  it('an approved connection survives a restart', async () => {
    const env = await setup();
    const { accessToken } = await connected(env, ['aas:read']);
    await env.restart();
    expect((await env.call('GET', '/packages', { token: accessToken })).status).toBe(200);
  });

  it('a pending request survives a restart and can still be approved and picked up', async () => {
    const env = await setup();
    const request = await requestConnection(env, ['aas:read']);
    await env.restart();
    const [item] = await pending(env, request.userCode);
    expect(item).toMatchObject({ highlight: true, appName: 'DataFlows (factory-a)' });
    expect((await env.call('POST', `/connect/admin/requests/${item!.id}/approve`, { cookie: env.admin, body: {} })).status).toBe(200);
    expect((await poll(env, request.requestId)).status).toBe(200);
  });

  it('existing API keys and sessions keep working as before', async () => {
    const env = await setup({ auth: { tokens: ['full-key'], readOnlyTokens: ['ro-key'] } });
    expect((await env.call('GET', '/packages', { token: 'full-key' })).status).toBe(200);
    expect((await env.call('GET', '/packages', { token: 'ro-key' })).status).toBe(200);
    expect((await env.call('DELETE', `/packages/${env.packageId}`, { token: 'ro-key' })).status).toBe(403);
    expect((await env.call('GET', '/packages', { cookie: env.admin })).status).toBe(200);
    expect((await env.call('GET', '/packages', { token: 'wrong' })).status).toBe(401);
  });
});

describe('approval is for an admin session only', () => {
  it('an API key cannot list, approve, deny or revoke', async () => {
    const env = await setup({ auth: { tokens: ['full-key'], readOnlyTokens: [] } });
    await requestConnection(env);
    const [item] = await pending(env);
    expect((await env.call('GET', '/connect/admin/requests', { token: 'full-key' })).status).toBe(403);
    expect((await env.call('POST', `/connect/admin/requests/${item!.id}/approve`, { token: 'full-key', body: {} })).status).toBe(403);
    expect((await env.call('POST', `/connect/admin/requests/${item!.id}/deny`, { token: 'full-key' })).status).toBe(403);
    expect((await env.call('GET', '/connect/admin/grants', { token: 'full-key' })).status).toBe(403);
    expect((await pending(env))[0]!.status).toBe('pending');
  });

  it('a connect token cannot approve another request', async () => {
    const env = await setup();
    const { accessToken } = await connected(env, ['aas:read']);
    await requestConnection(env, ['events:read']);
    const [item] = (await pending(env)).filter((entry) => entry.status === 'pending');
    expect((await env.call('POST', `/connect/admin/requests/${item!.id}/approve`, { token: accessToken, body: {} })).status).toBe(403);
  });

  it('an editor session cannot approve', async () => {
    const env = await setup();
    const editor = await env.login('editor');
    await requestConnection(env);
    const [item] = await pending(env);
    expect((await env.call('POST', `/connect/admin/requests/${item!.id}/approve`, { cookie: editor, body: {} })).status).toBe(403);
    expect((await env.call('GET', '/connect/admin/requests', { cookie: editor })).status).toBe(403);
  });
});

describe('storage holds hashes only', () => {
  it('no request id, code or token in clear in the store', async () => {
    const env = await setup();
    const request = await requestConnection(env, ['aas:read']);
    const other = await requestConnection(env, ['events:read']);
    const [item] = await pending(env, request.userCode);
    await env.call('POST', `/connect/admin/requests/${item!.id}/approve`, { cookie: env.admin, body: {} });
    const token = bodyOf(await poll(env, request.requestId))['accessToken'] as string;
    await env.call('GET', '/packages', { token });
    const saved = JSON.stringify([await env.store.getRuntimeState('connect.requests'), await env.store.getRuntimeState('connect.grants')]);
    expect(saved).not.toBe('[null,null]');
    for (const secret of [request.requestId, request.userCode, request.userCode.replace('-', ''), other.requestId, other.userCode, other.userCode.replace('-', ''), token, token.slice(4)]) {
      expect(saved).not.toContain(secret);
    }
  });
});
