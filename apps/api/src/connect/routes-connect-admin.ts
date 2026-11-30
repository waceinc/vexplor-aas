/**
 * vexplor.connect/1 — the admin's side: see the apps asking to connect, approve (scopes may be narrowed) or deny, see
 * the connections and revoke one. The protocol leaves this API to the receiving side; the screen is the 「외부 앱 연결」
 * tab of the integrations window.
 *
 *     GET  /connect/admin/requests[?code=ABCD-1234]      → waiting and decided requests; `highlight` marks the code
 *     POST /connect/admin/requests/:id/approve { scopes? } → approve; `scopes` a non-empty subset of the requested
 *     POST /connect/admin/requests/:id/deny
 *     GET  /connect/admin/grants                         → connections: app, scopes, made, last used
 *     POST /connect/admin/grants/:grantId/revoke         → the token answers 401 from now on
 *
 * Important: an admin **session** only. A full API key is a machine — a machine approving machines would let one leaked
 *    key mint more access with nobody looking. A `vct_` token never reaches these routes (its scope table refuses them).
 * Important: the grant is made in the approving admin's workspace (state.ts) — on a partitioning server an approval
 *    without a workspace is refused, as for edge codes.
 */
import { fill, tr } from '@aas/core';
import { currentWorkspace } from '@aas/store';
import { ApiError, json, type ApiRequest } from '../http.js';
import { requireAdminSession } from '../integration/route-support.js';
import type { Route } from '../router.js';
import { isConnectScope, type ConnectScope } from './scopes.js';
import type { ConnectRegistry, GrantRecord } from './state.js';

export interface ConnectAdminOptions {
  registry: ConnectRegistry;
  partitioned?: boolean;
}

function visible(grant: GrantRecord): boolean {
  const workspace = currentWorkspace();
  return workspace === undefined || workspace.seesAll || grant.workspace === workspace.key;
}

function grantView(grant: GrantRecord) {
  return {
    grantId: grant.grantId,
    appName: grant.appName,
    appUrl: grant.appUrl ?? null,
    scopes: grant.scopes,
    createdAt: grant.createdAt,
    lastUsedAt: grant.lastUsedAt ?? null,
    approvedBy: grant.approvedBy ?? null,
  };
}

function approvedScopes(request: ApiRequest, requested: ConnectScope[]): ConnectScope[] {
  const wanted = (request.body as { scopes?: unknown } | undefined)?.scopes;
  if (wanted === undefined) return requested;
  if (!Array.isArray(wanted) || wanted.length === 0 || !wanted.every(isConnectScope)) {
    throw new ApiError(400, 'BadRequest', tr('승인할 범위를 한 개 이상 고르십시오.'));
  }
  const wider = wanted.filter((scope) => !requested.includes(scope));
  if (wider.length > 0) throw new ApiError(400, 'BadRequest', fill(tr('요청에 없는 범위는 승인할 수 없습니다: {0}'), { 0: wider.join(', ') }));
  return wanted;
}

export function connectAdminRoutes(options: ConnectAdminOptions): Route[] {
  const { registry } = options;
  const notFound = (id: string) => new ApiError(404, 'NotFound', fill(tr('연결 요청 {0}을(를) 찾을 수 없습니다 — 만료되었거나 이미 처리되었습니다.'), { 0: id }));
  const decided = () => new ApiError(409, 'Conflict', tr('이미 승인하거나 거부한 요청입니다.'));

  return [
    {
      method: 'GET',
      pattern: '/connect/admin/requests',
      async handle({ request }) {
        requireAdminSession(request);
        const code = request.query['code'];
        return json(200, { items: await registry.listRequests(code && code.length <= 32 ? code : undefined) });
      },
    },
    {
      method: 'POST',
      pattern: '/connect/admin/requests/:id/approve',
      async handle({ request, params }) {
        requireAdminSession(request);
        const id = params['id']!;
        const requested = await registry.requestScopes(id);
        if (!requested) throw notFound(id);
        const scopes = approvedScopes(request, requested);
        const workspace = currentWorkspace();
        if (options.partitioned && workspace === undefined) throw new ApiError(409, 'Conflict', tr('작업 공간을 알 수 없어 승인할 수 없습니다.'));
        const by = request.principal?.displayName;
        const result = await registry.decide(id, { approve: { scopes, workspace: workspace?.key ?? null, ...(by ? { by } : {}) } });
        if (result === 'not-found') throw notFound(id);
        if (result === 'not-pending') throw decided();
        return json(200, { id, status: 'approved', scopes });
      },
    },
    {
      method: 'POST',
      pattern: '/connect/admin/requests/:id/deny',
      async handle({ request, params }) {
        requireAdminSession(request);
        const id = params['id']!;
        const result = await registry.decide(id, { deny: true });
        if (result === 'not-found') throw notFound(id);
        if (result === 'not-pending') throw decided();
        return json(200, { id, status: 'denied' });
      },
    },
    {
      method: 'GET',
      pattern: '/connect/admin/grants',
      async handle({ request }) {
        requireAdminSession(request);
        return json(200, { items: (await registry.listGrants()).filter(visible).map(grantView) });
      },
    },
    {
      method: 'POST',
      pattern: '/connect/admin/grants/:grantId/revoke',
      async handle({ request, params }) {
        requireAdminSession(request);
        const grantId = params['grantId']!;
        const grant = await registry.grant(grantId);
        if (!grant || !visible(grant) || !(await registry.revoke(grantId))) {
          throw new ApiError(404, 'NotFound', fill(tr('연결 {0}을(를) 찾을 수 없습니다.'), { 0: grantId }));
        }
        return json(200, { grantId, revoked: true });
      },
    },
  ];
}
