/**
 * vexplor.connect/1 state — connection requests waiting for a person, and the grants (tokens) people approved. Kept in
 * the store's runtime state like the edge registry (edge/state.ts), so it works on the memory, folder and PostgreSQL
 * stores without a schema change, and an approved connection survives a restart.
 *
 * Important: secrets are stored as SHA-256 only — the request id, the user code and the token. The token does not exist
 *    until the app picks it up: it is made in that one answer and only its hash is kept, so nothing in the store (and
 *    nothing in memory after the answer) can hand it out a second time.
 * Important: the clear user code is kept in memory only, for the admin screen to show next to the request. After a
 *    restart it is gone; the screen still finds the request from the `?code=` in its address, which is hashed and matched.
 * Important: one server process writes this state (the supported deployment, as for the edge) — it is read once and kept
 *    in memory, and every change is written through under one lock.
 * Important: "last used" changes on every read a token makes. It lives in memory and is written with the grants at most
 *    once a minute — a dashboard polling every second must not rewrite the store every second. A restart may lose the
 *    last minute of it; nothing else.
 * Important: a grant belongs to the workspace of the admin who approved it, never "sees all" — the same rule as an edge
 *    device. On a server that does not partition, the workspace is null and the grant reads what the server holds.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { IntegrationStore } from '@aas/store';
import { orderScopes, type ConnectScope } from './scopes.js';

const REQUESTS = 'connect.requests';
const GRANTS = 'connect.grants';
export const REQUEST_TTL_MS = 600_000;
export const POLL_INTERVAL_S = 5;
/** A poll this much earlier than the interval is still accepted — a client's timer and the network are not exact */
const POLL_SLACK_MS = 1_000;
const LAST_USED_WRITE_MS = 60_000;
/** Requests waiting at once, across all addresses — beyond this a new one is refused until some expire */
export const MAX_PENDING = 200;
// Upper-case letters without I and O, digits without 0 and 1 — 32 symbols, so `byte % 32` is unbiased
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

type RuntimeState = Pick<IntegrationStore, 'getRuntimeState' | 'putRuntimeState'>;

interface RequestRecord {
  /** Handle for the admin routes — not a secret; the request id is */
  id: string;
  requestHash: string;
  codeHash: string;
  appName: string;
  appUrl?: string;
  scopes: ConnectScope[];
  remoteAddress?: string;
  createdAt: string;
  expiresAt: string;
  status: 'pending' | 'approved' | 'denied';
  approved?: { scopes: ConnectScope[]; workspace: string | null; by?: string; at: string };
}

export interface GrantRecord {
  grantId: string;
  tokenHash: string;
  appName: string;
  appUrl?: string;
  scopes: ConnectScope[];
  workspace: string | null;
  createdAt: string;
  approvedBy?: string;
  lastUsedAt?: string;
}

export interface RequestView {
  id: string;
  /** Null after a restart — only the hash survives */
  userCode: string | null;
  appName: string;
  appUrl: string | null;
  scopes: ConnectScope[];
  remoteAddress: string | null;
  createdAt: string;
  expiresAt: string;
  status: RequestRecord['status'];
  approvedScopes: ConnectScope[] | null;
  highlight: boolean;
}

export type PollResult =
  | { kind: 'pending' | 'slow_down' | 'denied' | 'expired' }
  | { kind: 'token'; accessToken: string; grant: GrantRecord };

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
/** Upper case, no spaces or dashes — a code typed in lower case or without the dash still matches */
export const normaliseCode = (code: string): string => code.toUpperCase().replace(/[\s-]/g, '');

class Lock {
  private chain: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }
}

export class ConnectRegistry {
  private readonly lock = new Lock();
  private loaded: Promise<{ requests: Map<string, RequestRecord>; grants: Map<string, GrantRecord> }> | undefined;
  /** Clear user codes by request handle — memory only (see the header) */
  private readonly codes = new Map<string, string>();
  private readonly lastPoll = new Map<string, number>();
  private grantsWrittenAt = 0;

  constructor(
    private readonly store: RuntimeState,
    private readonly now: () => number = Date.now,
  ) {}

  private load() {
    this.loaded ??= (async () => {
      const requests = (await this.store.getRuntimeState(REQUESTS)) as Record<string, RequestRecord> | undefined;
      const grants = (await this.store.getRuntimeState(GRANTS)) as Record<string, GrantRecord> | undefined;
      return { requests: new Map(Object.entries(requests ?? {})), grants: new Map(Object.entries(grants ?? {})) };
    })();
    return this.loaded;
  }

  private live(record: RequestRecord): boolean {
    return Date.parse(record.expiresAt) > this.now();
  }

  /** Drops expired requests from memory (and their clear codes); the next write persists the drop */
  private purge(requests: Map<string, RequestRecord>): void {
    for (const [id, record] of requests) {
      if (this.live(record)) continue;
      requests.delete(id);
      this.codes.delete(id);
      this.lastPoll.delete(id);
    }
  }

  private async saveRequests(requests: Map<string, RequestRecord>): Promise<void> {
    await this.store.putRuntimeState(REQUESTS, Object.fromEntries(requests));
  }

  private async saveGrants(grants: Map<string, GrantRecord>): Promise<void> {
    this.grantsWrittenAt = this.now();
    await this.store.putRuntimeState(GRANTS, Object.fromEntries(grants));
  }

  /** A new request; its id and code are returned once in clear. `'full'` when too many are waiting */
  createRequest(input: { appName: string; appUrl?: string; scopes: ConnectScope[]; remoteAddress?: string }) {
    return this.lock.run(async (): Promise<{ requestId: string; userCode: string; expiresAt: string } | 'full'> => {
      const { requests } = await this.load();
      this.purge(requests);
      if (requests.size >= MAX_PENDING) return 'full';
      const taken = new Set([...requests.values()].map((record) => record.codeHash));
      let userCode = '';
      do {
        const chars = [...randomBytes(8)].map((byte) => CODE_ALPHABET[byte % 32]).join('');
        userCode = `${chars.slice(0, 4)}-${chars.slice(4)}`;
      } while (taken.has(sha256(normaliseCode(userCode))));
      const requestId = randomBytes(32).toString('base64url');
      const at = this.now();
      const record: RequestRecord = {
        id: randomUUID(),
        requestHash: sha256(requestId),
        codeHash: sha256(normaliseCode(userCode)),
        appName: input.appName,
        ...(input.appUrl ? { appUrl: input.appUrl } : {}),
        scopes: orderScopes(input.scopes),
        ...(input.remoteAddress ? { remoteAddress: input.remoteAddress } : {}),
        createdAt: new Date(at).toISOString(),
        expiresAt: new Date(at + REQUEST_TTL_MS).toISOString(),
        status: 'pending',
      };
      requests.set(record.id, record);
      this.codes.set(record.id, userCode);
      await this.saveRequests(requests);
      return { requestId, userCode, expiresAt: record.expiresAt };
    });
  }

  /**
   * One poll of the token endpoint. An approved request gives its token here, once: the request is removed and written
   * before the grant, so a crash in between loses the approval (the app asks again) — never a token handed out twice.
   */
  poll(requestId: string): Promise<PollResult> {
    return this.lock.run(async () => {
      const { requests, grants } = await this.load();
      this.purge(requests);
      const hash = sha256(requestId);
      const record = [...requests.values()].find((candidate) => candidate.requestHash === hash);
      if (!record) return { kind: 'expired' as const };
      const at = this.now();
      const previous = this.lastPoll.get(record.id);
      this.lastPoll.set(record.id, at);
      if (previous !== undefined && at - previous < POLL_INTERVAL_S * 1000 - POLL_SLACK_MS) return { kind: 'slow_down' as const };
      if (record.status === 'denied') return { kind: 'denied' as const };
      if (record.status === 'pending' || !record.approved) return { kind: 'pending' as const };
      const accessToken = `vct_${randomBytes(32).toString('base64url')}`;
      const grant: GrantRecord = {
        grantId: randomUUID(),
        tokenHash: sha256(accessToken),
        appName: record.appName,
        ...(record.appUrl ? { appUrl: record.appUrl } : {}),
        scopes: record.approved.scopes,
        workspace: record.approved.workspace,
        createdAt: new Date(at).toISOString(),
        ...(record.approved.by ? { approvedBy: record.approved.by } : {}),
      };
      requests.delete(record.id);
      this.codes.delete(record.id);
      this.lastPoll.delete(record.id);
      await this.saveRequests(requests);
      grants.set(grant.grantId, grant);
      await this.saveGrants(grants);
      return { kind: 'token' as const, accessToken, grant };
    });
  }

  /** Requests not yet expired or picked up, oldest first; `code` marks the one the screen's address names */
  async listRequests(code?: string): Promise<RequestView[]> {
    const { requests } = await this.load();
    const wanted = code ? sha256(normaliseCode(code)) : undefined;
    return [...requests.values()]
      .filter((record) => this.live(record))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((record) => ({
        id: record.id,
        userCode: this.codes.get(record.id) ?? null,
        appName: record.appName,
        appUrl: record.appUrl ?? null,
        scopes: record.scopes,
        remoteAddress: record.remoteAddress ?? null,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        status: record.status,
        approvedScopes: record.approved?.scopes ?? null,
        highlight: wanted !== undefined && record.codeHash === wanted,
      }));
  }

  /** Approve (`scopes` — a non-empty subset of the requested ones) or deny a pending request */
  decide(id: string, decision: { approve: { scopes: ConnectScope[]; workspace: string | null; by?: string } } | { deny: true }) {
    return this.lock.run(async (): Promise<'not-found' | 'not-pending' | 'ok'> => {
      const { requests } = await this.load();
      this.purge(requests);
      const record = requests.get(id);
      if (!record) return 'not-found';
      if (record.status !== 'pending') return 'not-pending';
      if ('deny' in decision) {
        record.status = 'denied';
      } else {
        record.status = 'approved';
        record.approved = {
          scopes: orderScopes(decision.approve.scopes),
          workspace: decision.approve.workspace,
          ...(decision.approve.by ? { by: decision.approve.by } : {}),
          at: new Date(this.now()).toISOString(),
        };
      }
      await this.saveRequests(requests);
      return 'ok';
    });
  }

  async requestScopes(id: string): Promise<ConnectScope[] | undefined> {
    const record = (await this.load()).requests.get(id);
    return record && this.live(record) ? record.scopes : undefined;
  }

  async listGrants(): Promise<GrantRecord[]> {
    return [...(await this.load()).grants.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async grant(grantId: string): Promise<GrantRecord | undefined> {
    return (await this.load()).grants.get(grantId);
  }

  /** Removes the grant — its token answers 401 from the next request on */
  revoke(grantId: string): Promise<boolean> {
    return this.lock.run(async () => {
      const { grants } = await this.load();
      if (!grants.delete(grantId)) return false;
      await this.saveGrants(grants);
      return true;
    });
  }

  /** The grant a `vct_` token belongs to, with its last use noted; undefined for a revoked or unknown token */
  async authenticate(token: string): Promise<GrantRecord | undefined> {
    const { grants } = await this.load();
    const hash = sha256(token);
    const grant = [...grants.values()].find((candidate) => candidate.tokenHash === hash);
    if (!grant) return undefined;
    const at = this.now();
    grant.lastUsedAt = new Date(at).toISOString();
    if (at - this.grantsWrittenAt >= LAST_USED_WRITE_MS) {
      // The note of last use is for the screen — a store that fails to take it must not fail the read itself
      await this.lock.run(() => this.saveGrants(grants)).catch(() => undefined);
    }
    return grant;
  }
}
