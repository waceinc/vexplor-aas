/**
 * API client — app connections (vexplor.connect/1). Admin routes of apps/api/src/connect/routes-connect-admin.ts.
 *
 * Important: a 404 on /connect/admin/requests means this server has no app connection — CONNECT=off, demo mode, or a
 *    server older than the feature. The tab says so instead of showing an empty list.
 */
import { asJson, request } from './http.js';

export type ConnectScope = 'aas:read' | 'values:read' | 'events:read';
export const CONNECT_SCOPES: readonly ConnectScope[] = ['aas:read', 'values:read', 'events:read'];

export interface ConnectRequest {
  id: string;
  /** Null after a server restart — the server keeps only its hash */
  userCode: string | null;
  appName: string;
  appUrl: string | null;
  scopes: ConnectScope[];
  remoteAddress: string | null;
  createdAt: string;
  expiresAt: string;
  status: 'pending' | 'approved' | 'denied';
  approvedScopes: ConnectScope[] | null;
  highlight: boolean;
}

export interface ConnectGrant {
  grantId: string;
  appName: string;
  appUrl: string | null;
  scopes: ConnectScope[];
  createdAt: string;
  lastUsedAt: string | null;
  approvedBy: string | null;
}

export const connectApi = {
  requests: (code?: string): Promise<{ items: ConnectRequest[] }> =>
    request(`/connect/admin/requests${code ? `?code=${encodeURIComponent(code)}` : ''}`),
  approve: (id: string, scopes: readonly ConnectScope[]): Promise<unknown> =>
    request(`/connect/admin/requests/${encodeURIComponent(id)}/approve`, asJson({ scopes })),
  deny: (id: string): Promise<unknown> => request(`/connect/admin/requests/${encodeURIComponent(id)}/deny`, asJson({})),
  grants: (): Promise<{ items: ConnectGrant[] }> => request('/connect/admin/grants'),
  revoke: (grantId: string): Promise<unknown> => request(`/connect/admin/grants/${encodeURIComponent(grantId)}/revoke`, asJson({})),
};

/** `?tab=apps&code=…` of the page address — the approval link an app opens */
export function linkFromAddress(search: string): { tab?: string; code?: string } {
  const params = new URLSearchParams(search);
  const tab = params.get('tab') ?? undefined;
  const code = params.get('code') ?? undefined;
  return { ...(tab ? { tab } : {}), ...(code ? { code } : {}) };
}
