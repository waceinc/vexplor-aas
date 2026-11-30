/**
 * Shared setup for the vexplor.connect/1 tests (connect-flow.test.ts, connect-access.test.ts): a server with an admin and
 * an editor, a controllable clock, and the request → approve → pick-up steps.
 */
import { readFileSync } from 'node:fs';

import { readAasx } from '@aas/aasx';
import { InMemoryStore } from '@aas/store';
import { expect } from 'vitest';
import { createApi } from '../../src/api.js';
import type { ApiRequest, ApiResponse } from '../../src/http.js';
import { hashPassword } from '../../src/password.js';

const PASSWORD = 'correct-horse-battery';
const golden = new Uint8Array(readFileSync('tests/fixtures/01-roll-forming-machine.aasx'));

interface Ask {
  body?: unknown;
  token?: string;
  cookie?: string;
  address?: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
}

export function ask(method: string, path: string, init: Ask = {}): ApiRequest {
  const headers: Record<string, string> = { host: 'aas.test', ...(init.headers ?? {}) };
  if (init.token) headers['authorization'] = `Bearer ${init.token}`;
  if (init.cookie) headers['cookie'] = init.cookie;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  return {
    method,
    path,
    query: init.query ?? {},
    headers,
    remoteAddress: init.address ?? '198.51.100.7',
    ...(init.body === undefined ? {} : { body: init.body }),
  };
}

export const bodyOf = (reply: ApiResponse): Record<string, unknown> => (reply.body ?? {}) as Record<string, unknown>;
export const cookieFrom = (reply: ApiResponse): string => String(reply.headers['set-cookie'] ?? '').split(';')[0] ?? '';

export interface Clock {
  now: () => number;
  advance: (ms: number) => void;
}

export function clock(): Clock {
  let at = Date.parse('2026-11-30T00:00:00.000Z');
  return { now: () => at, advance: (ms) => void (at += ms) };
}

export async function setup(options: { publicBaseUrl?: string; auth?: { tokens: string[]; readOnlyTokens: string[] } } = {}) {
  const store = new InMemoryStore();
  await store.init();
  await store.createUser({ login: 'admin', displayName: 'Admin', role: 'admin', passwordHash: await hashPassword(PASSWORD) });
  await store.createUser({ login: 'editor', displayName: 'Editor', role: 'editor', passwordHash: await hashPassword(PASSWORD) });
  const record = await store.importPackage({ name: 'line1.aasx', package: readAasx(golden) });
  const time = clock();
  const make = () =>
    createApi(store, {
      connect: { now: time.now },
      ...(options.publicBaseUrl ? { publicBaseUrl: options.publicBaseUrl } : {}),
      ...(options.auth ? { auth: options.auth } : {}),
    });
  let api = make();
  const login = async (who: string) => cookieFrom(await api(ask('POST', '/auth/login', { body: { login: who, password: PASSWORD } })));
  const call = (method: string, path: string, init: Ask = {}) => api(ask(method, path, init));
  const env = {
    store,
    packageId: record.id,
    time,
    admin: await login('admin'),
    login,
    call,
    /** A new API over the same store — what a restart looks like (sessions live in memory, so the admin logs in again) */
    restart: async () => {
      api = make();
      env.admin = await login('admin');
    },
  };
  return env;
}

export type Env = Awaited<ReturnType<typeof setup>>;

export async function requestConnection(env: Env, scopes: string[] = ['aas:read', 'values:read'], address?: string) {
  const reply = await env.call('POST', '/connect/v1/requests', {
    body: { appName: 'DataFlows (factory-a)', appUrl: 'https://df.example.com', scopes },
    ...(address ? { address } : {}),
  });
  expect(reply.status).toBe(201);
  return bodyOf(reply) as { requestId: string; userCode: string; expiresIn: number; interval: number; approvalUrl: string };
}

export interface PendingItem {
  id: string;
  userCode: string | null;
  appName: string;
  appUrl: string | null;
  scopes: string[];
  status: string;
  highlight: boolean;
  remoteAddress: string | null;
}

export async function pending(env: Env, code?: string): Promise<PendingItem[]> {
  const reply = await env.call('GET', '/connect/admin/requests', { cookie: env.admin, ...(code ? { query: { code } } : {}) });
  expect(reply.status).toBe(200);
  return (bodyOf(reply)['items'] ?? []) as PendingItem[];
}

export const poll = (env: Env, requestId: string) => env.call('POST', '/connect/v1/token', { body: { requestId } });

/** Request → approve → pick up — the token and its grant */
export async function connected(env: Env, scopes: string[] = ['aas:read', 'values:read'], approve?: string[]) {
  const request = await requestConnection(env, scopes);
  const [item] = await pending(env);
  const approved = await env.call('POST', `/connect/admin/requests/${item!.id}/approve`, { cookie: env.admin, body: approve ? { scopes: approve } : {} });
  expect(approved.status).toBe(200);
  const reply = await poll(env, request.requestId);
  expect(reply.status).toBe(200);
  return bodyOf(reply) as { accessToken: string; tokenType: string; scopes: string[]; grantId: string };
}

