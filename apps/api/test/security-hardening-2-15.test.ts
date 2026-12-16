/**
 * 2.15.0 hardening — the parts that are not equipment egress (that is device-egress*.test.ts):
 *  - safer install defaults: .env.example and the Mac / Windows installers no longer open the server to everyone,
 *    compose still reaches the app, and /health says when a server is open to the network before the first admin
 *  - startup warnings for short API keys and setup codes, and for that open state
 *  - the credentials file's channel floor (`minMode`, `allowPlaintext`)
 *  - a 500 carries a fixed text and a request number, never the original error
 *  - CI runs with a read-only token, and compiled Python cannot slip into the public tree
 */
import { createApi, type ApiRequest } from '@aas/api';
import { InMemoryStore } from '@aas/store';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

import {
  DeviceSetupError,
  mqttCredentialForBroker,
  opcuaCredentialForChannel,
  parseOpcUaCredentials,
} from '../src/integration/opcua-env.js';
import { startupWarnings } from '../src/startup-warnings.js';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

type Reply = { status: number; headers: Record<string, string>; body: unknown };
const ask = (method: string, path: string): ApiRequest => ({ method, path, query: {}, queryAll: {}, headers: {} }) as unknown as ApiRequest;

describe('install defaults (F2)', () => {
  const text = (path: string): string => readFileSync(path, 'utf8');

  it('.env.example does not open the server to everyone', () => {
    expect(text('.env.example')).not.toMatch(/^AAS_ALLOW_OPEN=1\s*$/m);
  });

  it('the Mac and Windows installers no longer add AAS_ALLOW_OPEN=1, and they make a setup code', () => {
    for (const installer of ['scripts/install/설치.command', 'scripts/install/설치.bat']) {
      const source = text(installer);
      expect(source, installer).not.toMatch(/AAS_ALLOW_OPEN=1['"]?\s*>>|printf[^\n]*AAS_ALLOW_OPEN=1/);
      expect(source, installer).toContain('AAS_SETUP_CODE=');
    }
  });

  it('compose still reaches the app without AAS_ALLOW_OPEN — it binds the container interface', () => {
    expect(text('docker-compose.yml')).toMatch(/^\s+AAS_HOST: \$\{AAS_HOST:-0\.0\.0\.0\}$/m);
  });

  it('/health says openToNetwork when no account and no key exist on a server that asks for the setup code', async () => {
    const store = new InMemoryStore();
    await store.init();
    const open = (await (createApi(store, { setupCode: 'setup-code-123' }) as (r: ApiRequest) => Promise<Reply>)(ask('GET', '/health'))).body;
    expect(open).toMatchObject({ auth: 'off', openToNetwork: true });
    // This computer only (no setup code asked) — not open to the network
    const local = (await (createApi(store) as (r: ApiRequest) => Promise<Reply>)(ask('GET', '/health'))).body as Record<string, unknown>;
    expect(local).toMatchObject({ auth: 'off' });
    expect(local['openToNetwork']).toBeUndefined();
    // An account exists — login is on
    await store.createUser({ login: 'admin', displayName: 'A', role: 'admin', passwordHash: 'x' });
    const closed = (await (createApi(store, { setupCode: 'setup-code-123' }) as (r: ApiRequest) => Promise<Reply>)(ask('GET', '/health'))).body as Record<string, unknown>;
    expect(closed).toMatchObject({ auth: 'on' });
    expect(closed['openToNetwork']).toBeUndefined();
  });
});

describe('startup warnings (F2 · F9)', () => {
  const base = { env: {}, userCount: 1, protectedBind: false, demo: false };

  it('warns about an API key shorter than 20 characters — 20 passes', () => {
    expect(startupWarnings({ ...base, auth: { tokens: ['short'], readOnlyTokens: [] } })).toHaveLength(1);
    expect(startupWarnings({ ...base, auth: { tokens: [], readOnlyTokens: ['x'.repeat(19)] } })).toHaveLength(1);
    expect(startupWarnings({ ...base, auth: { tokens: ['x'.repeat(20)], readOnlyTokens: [] } })).toEqual([]);
  });

  it('warns about a setup code shorter than 12 characters — 12 passes, empty is generated', () => {
    const auth = { tokens: ['x'.repeat(24)], readOnlyTokens: [] };
    expect(startupWarnings({ ...base, auth, env: { AAS_SETUP_CODE: '1234' } })).toHaveLength(1);
    expect(startupWarnings({ ...base, auth, env: { AAS_SETUP_CODE: 'abcdef123456' } })).toEqual([]);
    expect(startupWarnings({ ...base, auth, env: { AAS_SETUP_CODE: '' } })).toEqual([]);
  });

  it('warns about a server open to the network with no account and no key — not on this computer only, not in the demo', () => {
    const open = { ...base, auth: { tokens: [], readOnlyTokens: [] }, userCount: 0 };
    expect(startupWarnings(open)).toHaveLength(2);
    expect(startupWarnings({ ...open, protectedBind: true })).toEqual([]);
    expect(startupWarnings({ ...open, demo: true })).toEqual([]);
    expect(startupWarnings({ ...open, userCount: 1 })).toEqual([]);
  });

  it('never prints a key', () => {
    const lines = startupWarnings({ ...base, auth: { tokens: ['secret-key'], readOnlyTokens: [] } });
    expect(lines.join('\n')).not.toContain('secret-key');
  });
});

describe('credentials file — channel floor (F5)', () => {
  it('reads minMode and allowPlaintext, and refuses wrong values', () => {
    const read = parseOpcUaCredentials('{"opc.tcp://10.0.0.5:4840":{"userName":"op","password":"pw","minMode":"Sign"},"mqtt://b:1883":{"userName":"m","password":"p","allowPlaintext":true}}');
    expect(read.get('opc.tcp://10.0.0.5:4840')).toEqual({ userName: 'op', password: 'pw', minMode: 'Sign' });
    expect(read.get('mqtt://b:1883')).toEqual({ userName: 'm', password: 'p', allowPlaintext: true });
    expect(() => parseOpcUaCredentials('{"opc.tcp://x":{"userName":"op","password":"pw","minMode":"None"}}')).toThrow(/minMode/);
    expect(() => parseOpcUaCredentials('{"opc.tcp://x":{"userName":"op","password":"pw","allowPlaintext":"yes"}}')).toThrow(/allowPlaintext/);
  });

  it('refuses a channel below minMode and warns for None without one', () => {
    const strict = { userName: 'op', password: 'pw', minMode: 'SignAndEncrypt' as const };
    expect(() => opcuaCredentialForChannel('opc.tcp://e', strict, 'None')).toThrow(DeviceSetupError);
    expect(() => opcuaCredentialForChannel('opc.tcp://e', strict, 'Sign')).toThrow(DeviceSetupError);
    expect(opcuaCredentialForChannel('opc.tcp://e', strict, 'SignAndEncrypt')).toEqual({});
    expect(opcuaCredentialForChannel('opc.tcp://e', { userName: 'op', password: 'pw' }, 'None').warning).toContain('minMode');
    expect(opcuaCredentialForChannel('opc.tcp://e', { userName: 'op', password: 'pw' }, 'Sign')).toEqual({});
  });

  it('warns for a password over plain mqtt:// unless allowPlaintext — mqtts:// is fine', () => {
    expect(mqttCredentialForBroker('mqtt://b:1883', { userName: 'm', password: 'p' }).warning).toContain('allowPlaintext');
    expect(mqttCredentialForBroker('mqtt://b:1883', { userName: 'm', password: 'p', allowPlaintext: true })).toEqual({});
    expect(mqttCredentialForBroker('mqtts://b:8883', { userName: 'm', password: 'p' })).toEqual({});
  });
});

describe('500 answers (F8)', () => {
  it('carry a fixed text and a request number — the original goes to the log only', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const store = new InMemoryStore();
    await store.init();
    store.listPackages = async () => {
      throw new Error("ENOENT: no such file or directory, open '/secret/path/data.json'");
    };
    const reply = await (createApi(store) as (r: ApiRequest) => Promise<Reply>)(ask('GET', '/packages'));
    expect(reply.status).toBe(500);
    const text = JSON.stringify(reply.body);
    expect(text).not.toContain('/secret/path');
    expect(text).not.toContain('ENOENT');
    const message = (reply.body as { messages: { code: string; correlationId?: string; text: string }[] }).messages[0]!;
    expect(message.code).toBe('InternalServerError');
    expect(message.correlationId).toMatch(/^[0-9a-f]{12}$/);
    expect(message.text).toContain(message.correlationId);
    expect(logged.mock.calls.some((call) => String(call[0]).includes(message.correlationId!) && String(call[0]).includes('/secret/path'))).toBe(true);
    logged.mockRestore();
  });
});

describe('repository hygiene (F13 · F15)', () => {
  it('CI runs with a read-only token', () => {
    const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
    expect(workflow).toMatch(/^permissions:\n {2}contents: read$/m);
  });

  it('check-public-tree refuses compiled Python', () => {
    const run = (files: Record<string, string>): number => {
      const dir = mkdtempSync(join(tmpdir(), 'aas-public-tree-'));
      dirs.push(dir);
      for (const [name, content] of Object.entries(files)) {
        mkdirSync(join(dir, name, '..'), { recursive: true });
        writeFileSync(join(dir, name), content);
      }
      return spawnSync(process.execPath, ['scripts/check-public-tree.mjs', dir], { encoding: 'utf8' }).status ?? -1;
    };
    // The files the checker requires in every public tree — placeholders, so only the .pyc decides the result
    const required = Object.fromEntries(
      ['LICENSE', 'NOTICE', 'README.md', 'README.ko.md', 'SECURITY.md', 'SECURITY.ko.md', 'CONTRIBUTING.md', 'CONTRIBUTING.ko.md', 'THIRD-PARTY-NOTICES.md', 'package.json', 'tsconfig.tests.json', 'scripts/i18n-server-scan.mjs', 'scripts/spacing-scan.mjs'].map((name) => [name, 'x\n']),
    );
    expect(run({ ...required, 'scripts/tool.py': 'print(1)\n' })).toBe(0);
    expect(run({ ...required, 'scripts/tool.py': 'print(1)\n', 'scripts/__pycache__/tool.cpython-314.pyc': '\u0000compiled' })).toBe(1);
  });

  it('no compiled Python is tracked in this repository', () => {
    const tracked = spawnSync('git', ['ls-files', '*.pyc', '*.pyo'], { encoding: 'utf8' });
    expect(tracked.status).toBe(0);
    expect(tracked.stdout.trim()).toBe('');
  });
});
