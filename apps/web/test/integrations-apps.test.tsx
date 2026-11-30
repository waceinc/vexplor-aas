// @vitest-environment jsdom
/**
 * 「외부 앱 연결」 tab (vexplor.connect/1): the approval link opens the tab and marks its request, the admin narrows
 * the scopes and approves or denies, and revokes a connection — against a mocked admin API.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthState } from '../src/api.js';
import { Integrations } from '../src/components/integrations/Integrations.js';
import { useScreenHarness } from './harness.js';

useScreenHarness();
afterEach(() => vi.restoreAllMocks());

interface Seen {
  method: string;
  path: string;
  body: unknown;
}

const admin: AuthState = {
  authenticated: true,
  setupNeeded: false,
  authRequired: true,
  user: { id: 'u1', login: 'admin', displayName: 'Admin', role: 'admin', level: 'full' },
};

const later = new Date(Date.now() + 9 * 60_000).toISOString();
const requests = [
  { id: 'r1', userCode: 'ABCD-2345', appName: 'DataFlows (factory-a)', appUrl: 'https://df.example.com', scopes: ['aas:read', 'values:read'], remoteAddress: '10.0.0.5', createdAt: '2026-11-30T00:00:00.000Z', expiresAt: later, status: 'pending', approvedScopes: null, highlight: true },
  { id: 'r2', userCode: 'WXYZ-6789', appName: 'Other app', appUrl: null, scopes: ['events:read'], remoteAddress: '10.0.0.6', createdAt: '2026-11-30T00:00:01.000Z', expiresAt: later, status: 'pending', approvedScopes: null, highlight: false },
];
const grants = [{ grantId: 'g1', appName: 'Old app', appUrl: null, scopes: ['aas:read'], createdAt: '2026-11-29T00:00:00.000Z', lastUsedAt: null, approvedBy: 'Admin' }];

function mockApi(): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const method = init?.method ?? 'GET';
    seen.push({ method, path: url.pathname + url.search, body });
    const answer = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (method === 'GET' && url.pathname === '/connect/admin/requests') return answer(200, { items: requests });
    if (method === 'GET' && url.pathname === '/connect/admin/grants') return answer(200, { items: grants });
    if (method === 'POST') return answer(200, {});
    return answer(404, { messages: [{ code: 'NotFound', text: 'not found' }] });
  }) as typeof fetch;
  return seen;
}

describe('external app connections tab', () => {
  it('the approval link opens the tab, asks for its code and marks that row', async () => {
    const seen = mockApi();
    render(<Integrations auth={admin} packages={[]} onClose={() => undefined} origin="http://aas.local" search="?tab=apps&code=ABCD-2345" />);
    expect(screen.getByRole('tab', { name: '외부 앱 연결' }).getAttribute('aria-selected')).toBe('true');
    const marked = await screen.findByText('ABCD-2345');
    expect(marked.closest('tr')?.className).toContain('highlight');
    expect(screen.getByText('WXYZ-6789').closest('tr')?.className).not.toContain('highlight');
    expect(seen.some((item) => item.path === '/connect/admin/requests?code=ABCD-2345')).toBe(true);
  });

  it('approves with the scopes left ticked', async () => {
    const seen = mockApi();
    render(<Integrations auth={admin} packages={[]} onClose={() => undefined} search="?tab=apps" />);
    const row = (await screen.findByText('ABCD-2345')).closest('tr')!;
    const boxes = within(row).getAllByRole('checkbox');
    expect(boxes).toHaveLength(2);
    fireEvent.click(boxes[1]!);
    fireEvent.click(within(row).getByRole('button', { name: '승인' }));
    await waitFor(() => expect(seen.some((item) => item.method === 'POST' && item.path === '/connect/admin/requests/r1/approve')).toBe(true));
    expect(seen.find((item) => item.path === '/connect/admin/requests/r1/approve')?.body).toEqual({ scopes: ['aas:read'] });
  });

  it('approval is not possible with every scope unticked; deny works', async () => {
    const seen = mockApi();
    render(<Integrations auth={admin} packages={[]} onClose={() => undefined} search="?tab=apps" />);
    const row = (await screen.findByText('WXYZ-6789')).closest('tr')!;
    fireEvent.click(within(row).getByRole('checkbox'));
    expect((within(row).getByRole('button', { name: '승인' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(row).getByRole('button', { name: '거부' }));
    await waitFor(() => expect(seen.some((item) => item.method === 'POST' && item.path === '/connect/admin/requests/r2/deny')).toBe(true));
  });

  it('revokes a connection after confirming', async () => {
    const seen = mockApi();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<Integrations auth={admin} packages={[]} onClose={() => undefined} search="?tab=apps" />);
    const row = (await screen.findByText('Old app')).closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: '해지' }));
    await waitFor(() => expect(seen.some((item) => item.method === 'POST' && item.path === '/connect/admin/grants/g1/revoke')).toBe(true));
  });

  it('after the linked request is approved and gone, it says approved — not "no such request"', async () => {
    const seen = mockApi();
    render(<Integrations auth={admin} packages={[]} onClose={() => undefined} search="?tab=apps&code=ABCD-2345" />);
    const row = (await screen.findByText('ABCD-2345')).closest('tr')!;
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      if ((init?.method ?? 'GET') === 'GET' && url.pathname === '/connect/admin/requests') {
        return new Response(JSON.stringify({ items: requests.slice(1) }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return real(input, init);
    }) as typeof fetch;
    fireEvent.click(within(row).getByRole('button', { name: '승인' }));
    await waitFor(() => expect(screen.queryByText('ABCD-2345')).toBeNull());
    expect(seen.some((item) => item.path === '/connect/admin/requests/r1/approve')).toBe(true);
    expect(screen.queryByText(/인 요청이 없습니다/)).toBeNull();
  });

  it('a person who is not an admin does not get the tab from the link and is told why', () => {
    mockApi();
    const editor: AuthState = { ...admin, user: { ...admin.user!, role: 'editor' } };
    render(<Integrations auth={editor} packages={[]} onClose={() => undefined} search="?tab=apps&code=ABCD-2345" />);
    expect(screen.queryByRole('tab', { name: '외부 앱 연결' })).toBeNull();
    expect(screen.getByText('외부 앱 연결은 관리자 계정으로 로그인해야 승인할 수 있습니다.')).toBeDefined();
  });
});
