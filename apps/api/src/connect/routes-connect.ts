/**
 * vexplor.connect/1 — the three public endpoints of the receiving side, and the check of a `vct_` token.
 *
 *     GET  /.well-known/vexplor-connect   → descriptor: endpoints, approval screen, scopes
 *     POST /connect/v1/requests           → 201 { requestId, userCode, expiresIn, interval, approvalUrl }
 *     POST /connect/v1/token              → 200 { accessToken, tokenType, scopes, grantId } once, else 400 { error }
 *
 * They are answered **before** the login and API-key check (api.ts): the app asking has neither yet — getting a token
 * is the point. Approval itself needs an admin session (routes-connect-admin.ts).
 * Important: the error bodies are the protocol's (`{ error, message? }`), not this server's Result/Message shape — the
 *    calling app reads `error`. The names come from the specification and must not be renamed.
 * Important: requests are rate-limited per address before anything is stored, and the waiting list has a cap, so a
 *    stranger cannot fill memory or the store. `remoteAddress` is only counted, never trusted (http.ts).
 * Important: the approval address is absolute. With AAS_PUBLIC_URL it is built from that; without, from the request's
 *    Host — behind a proxy that rewrites Host, set AAS_PUBLIC_URL or the app opens the wrong address.
 */
import { PRODUCT_VERSION, tr } from '@aas/core';
import { errorResponse, type ApiRequest, type ApiResponse } from '../http.js';
import { isHttps } from '../security.js';
import { CONNECT_SCOPES, isConnectScope, scopeForPath, type ConnectScope } from './scopes.js';
import { POLL_INTERVAL_S, REQUEST_TTL_MS, type ConnectRegistry, type GrantRecord } from './state.js';

export const CONNECT_PROTOCOL = 'vexplor.connect/1';
export const DESCRIPTOR_PATH = '/.well-known/vexplor-connect';
const REQUESTS_PATH = '/connect/v1/requests';
const TOKEN_PATH = '/connect/v1/token';
const REQUESTS_PER_ADDRESS = 10;
const REQUESTS_PER_SERVER = 120;
/** Token polls per address per minute — far above one app polling every 5 s, low enough to stop guessing loops */
const POLLS_PER_ADDRESS = 120;
const MAX_APP_NAME = 80;
const MAX_APP_URL = 2048;
const TOKEN_PREFIX = 'vct_';

export interface ConnectOptions {
  registry: ConnectRegistry;
  publicBaseUrl?: string;
  now?: () => number;
}

const reply = (status: number, body: unknown, headers: Record<string, string> = {}): ApiResponse => ({
  status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  body,
});

const fail = (status: number, error: string, message?: string, headers: Record<string, string> = {}): ApiResponse =>
  reply(status, { error, ...(message !== undefined ? { message } : {}) }, headers);

/** Requests per minute, per key — the seconds to wait when over the limit */
class Window {
  private readonly recent = new Map<string, number[]>();
  constructor(private readonly now: () => number) {}
  take(key: string, perMinute: number): number | undefined {
    const at = this.now();
    const window = (this.recent.get(key) ?? []).filter((time) => time > at - 60_000);
    if (window.length >= perMinute) {
      this.recent.set(key, window);
      return Math.max(1, Math.ceil((window[0]! + 60_000 - at) / 1000));
    }
    window.push(at);
    this.recent.set(key, window);
    // Old keys would otherwise stay forever — drop the empty ones now and then
    if (this.recent.size > 10_000) for (const [key, times] of this.recent) if (times.every((time) => time <= at - 60_000)) this.recent.delete(key);
    return undefined;
  }
}

/** Whether the request belongs to the public connect endpoints answered before authentication */
export function isConnectPublicPath(path: string): boolean {
  return path === DESCRIPTOR_PATH || path === REQUESTS_PATH || path === TOKEN_PATH;
}

/** The approval screen's absolute address */
export function approvalUrl(request: ApiRequest, publicBaseUrl: string | undefined, code?: string): string {
  let base = publicBaseUrl?.trim().replace(/\/+$/, '');
  if (!base) {
    const host = request.headers['host'] ?? '';
    const safeHost = /^[A-Za-z0-9.\-[\]:]+$/.test(host) ? host : 'localhost';
    base = `${isHttps(request.headers, false) ? 'https' : 'http'}://${safeHost}`;
  }
  return `${base}/integrations?tab=apps${code ? `&code=${encodeURIComponent(code)}` : ''}`;
}

type Parsed = { appName: string; appUrl?: string; scopes: ConnectScope[] } | { problem: string };

function parseRequest(body: unknown): Parsed {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { problem: tr('본문은 JSON 객체여야 합니다.') };
  const input = body as Record<string, unknown>;
  const name = input['appName'];
  // Counted by character, not UTF-16 unit — 80 Korean characters are 80
  const length = typeof name === 'string' ? [...name].length : 0;
  if (typeof name !== 'string' || name.trim() === '' || length > MAX_APP_NAME) return { problem: tr('appName 은 1~80자 문자열이어야 합니다.') };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return { problem: tr('appName 에 제어 문자를 넣을 수 없습니다.') };
  const url = input['appUrl'];
  if (url !== undefined && url !== null) {
    if (typeof url !== 'string' || url.length > MAX_APP_URL || !isWebUrl(url)) return { problem: tr('appUrl 은 http 또는 https 절대 주소여야 합니다.') };
  }
  const scopes = input['scopes'];
  if (!Array.isArray(scopes) || scopes.length === 0) return { problem: tr('scopes 는 한 개 이상인 배열이어야 합니다.') };
  const unknown = scopes.filter((scope) => !isConnectScope(scope));
  if (unknown.length > 0) return { problem: tr('scopes 에 이 서버가 주지 않는 범위가 있습니다.') };
  return { appName: name, ...(typeof url === 'string' ? { appUrl: url } : {}), scopes: scopes.filter(isConnectScope) };
}

function isWebUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

export function createConnectHandler(options: ConnectOptions): (request: ApiRequest) => Promise<ApiResponse> {
  const now = options.now ?? Date.now;
  const requestWindow = new Window(now);
  const pollWindow = new Window(now);

  async function create(request: ApiRequest): Promise<ApiResponse> {
    const address = request.remoteAddress ?? '-';
    const wait = requestWindow.take(`addr:${address}`, REQUESTS_PER_ADDRESS) ?? requestWindow.take('server', REQUESTS_PER_SERVER);
    if (wait !== undefined) return fail(429, 'rate_limited', tr('연결 요청이 너무 많습니다 — 잠시 뒤에 다시 시도하십시오.'), { 'retry-after': String(wait) });
    const parsed = parseRequest(request.body);
    if ('problem' in parsed) return fail(400, 'invalid_request', parsed.problem);
    const made = await options.registry.createRequest({ ...parsed, ...(request.remoteAddress ? { remoteAddress: request.remoteAddress } : {}) });
    if (made === 'full') return fail(429, 'rate_limited', tr('승인을 기다리는 연결 요청이 너무 많습니다 — 잠시 뒤에 다시 시도하십시오.'), { 'retry-after': '60' });
    return reply(201, {
      requestId: made.requestId,
      userCode: made.userCode,
      expiresIn: REQUEST_TTL_MS / 1000,
      interval: POLL_INTERVAL_S,
      approvalUrl: approvalUrl(request, options.publicBaseUrl, made.userCode),
    });
  }

  async function token(request: ApiRequest): Promise<ApiResponse> {
    if (pollWindow.take(`addr:${request.remoteAddress ?? '-'}`, POLLS_PER_ADDRESS) !== undefined) return fail(400, 'slow_down');
    const body = request.body as Record<string, unknown> | undefined;
    const requestId = typeof body === 'object' && body !== null && !Array.isArray(body) ? body['requestId'] : undefined;
    if (typeof requestId !== 'string' || requestId === '' || requestId.length > 200) return fail(400, 'invalid_request', tr('requestId 가 필요합니다.'));
    const result = await options.registry.poll(requestId);
    if (result.kind === 'token') {
      return reply(200, { accessToken: result.accessToken, tokenType: 'Bearer', scopes: result.grant.scopes, grantId: result.grant.grantId });
    }
    const error = { pending: 'authorization_pending', slow_down: 'slow_down', denied: 'access_denied', expired: 'expired_token' }[result.kind];
    return fail(400, error);
  }

  return async (request) => {
    if (request.path === DESCRIPTOR_PATH && (request.method === 'GET' || request.method === 'HEAD')) {
      return reply(200, {
        protocol: CONNECT_PROTOCOL,
        product: 'aas-studio',
        productVersion: PRODUCT_VERSION,
        endpoints: { requests: REQUESTS_PATH, token: TOKEN_PATH },
        approvalUrl: approvalUrl(request, options.publicBaseUrl),
        scopes: [...CONNECT_SCOPES],
      });
    }
    if (request.path === REQUESTS_PATH && request.method === 'POST') return create(request);
    if (request.path === TOKEN_PATH && request.method === 'POST') return token(request);
    return fail(405, 'invalid_request', tr('이 경로에서 받지 않는 메서드입니다.'), { allow: request.path === DESCRIPTOR_PATH ? 'GET, HEAD' : 'POST' });
  };
}

/** Whether a bearer value is a connect token (and not an API key) */
export const isConnectToken = (token: string | undefined): token is string => token !== undefined && token.startsWith(TOKEN_PREFIX);

/**
 * The decision for a request carrying a `vct_` token: the grant when it may go on, the answer otherwise.
 * Important: the scope is checked before the route is looked up — a path outside the table answers 403 whether it exists
 *    or not, so a token cannot probe which routes the server has.
 */
export async function authorizeConnect(
  registry: ConnectRegistry,
  request: ApiRequest,
  token: string,
  partitioned: boolean,
): Promise<{ grant: GrantRecord } | { response: ApiResponse }> {
  const grant = await registry.authenticate(token);
  if (!grant) return { response: errorResponse(401, 'Unauthorized', tr('연결 토큰이 없거나 해지되었습니다.')) };
  if (partitioned && grant.workspace === null) {
    return { response: errorResponse(403, 'Forbidden', tr('작업 공간을 나누기 전에 승인된 연결입니다 — 해지하고 다시 연결하십시오.')) };
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return { response: errorResponse(403, 'Forbidden', tr('연결 토큰으로는 읽기만 할 수 있습니다.')) };
  }
  const scope = scopeForPath(request.path);
  if (!scope || !grant.scopes.includes(scope)) {
    return { response: errorResponse(403, 'Forbidden', tr('이 연결에 승인되지 않은 범위입니다.')) };
  }
  return { grant };
}
