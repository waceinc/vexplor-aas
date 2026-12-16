/**
 * Equipment connections through the running server (2.15.0) — the device egress policy on `/opcua/browse` and on
 * collection, the hidden connection error, and the credentials file's channel floor.
 *
 * Important: a refused address must answer 403 **before** any connection — the metadata address here would hang until
 *    the OPC UA connect timeout if the server tried it, so a fast 403 is the proof nothing was attempted.
 */
import { readAasx } from '@aas/aasx';
import { createHttpServer } from '@aas/api';
import { ModbusTestServer, MqttTestBroker } from '@aas/fieldbus';
import { InMemoryStore } from '@aas/store';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../src/password.js';

const golden = () => readAasx(new Uint8Array(readFileSync('tests/fixtures/01-roll-forming-machine.aasx')));
const PASSWORD = 'editor-password-123';
const ENV_KEYS = ['AAS_DEVICE_ALLOW', 'OPCUA_CLIENT_CREDENTIALS', 'OPCUA_CLIENT_PKI_DIR'] as const;
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const dirs: string[] = [];

let server: ReturnType<typeof createHttpServer> | undefined;
let device: ModbusTestServer | undefined;
let broker: MqttTestBroker | undefined;

afterEach(async () => {
  await device?.close();
  await broker?.close();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  device = undefined;
  broker = undefined;
  server = undefined;
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function credentialsFile(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'aas-device-cred-'));
  dirs.push(dir);
  const file = join(dir, 'credentials.json');
  writeFileSync(file, JSON.stringify(content));
  return file;
}

/** A port nothing listens on — taken and released, so a connection to it is refused at once */
async function closedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** A server with one package and an editor (not admin) signed in — the role the finding was about */
async function start(env: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  // A real OPC UA connect makes a client certificate folder — keep it out of the working tree
  const pki = mkdtempSync(join(tmpdir(), 'aas-device-pki-'));
  dirs.push(pki);
  process.env['OPCUA_CLIENT_PKI_DIR'] = pki;
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  const store = new InMemoryStore();
  await store.init();
  await store.createUser({ login: 'admin', displayName: 'Admin', role: 'admin', passwordHash: await hashPassword('admin-password-123') });
  await store.createUser({ login: 'ed', displayName: 'Editor', role: 'editor', passwordHash: await hashPassword(PASSWORD) });
  const id = (await store.importPackage({ name: 'm.aasx', package: golden() })).id;
  server = createHttpServer({ store, collect: true });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ login: 'ed', password: PASSWORD }),
  });
  expect(login.status).toBe(200);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  const post = async (path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, text: await response.text() };
  };
  return { store, id, post };
}

describe('/opcua/browse — refused addresses never get a connection', () => {
  it.each([
    ['cloud metadata', 'opc.tcp://169.254.169.254:80'],
    ['IPv4-mapped loopback', 'opc.tcp://[::ffff:127.0.0.1]:4840'],
    ['decimal form of the metadata address', 'opc.tcp://2852039166:80'],
  ])('%s → 403 at once', async (_what, endpoint) => {
    const h = await start();
    const began = Date.now();
    const reply = await h.post('/opcua/browse', { endpoint });
    expect(reply.status).toBe(403);
    expect(Date.now() - began).toBeLessThan(2000);
  });

  it('with AAS_DEVICE_ALLOW=10.0.0.0/8, loopback and 192.168.0.5 are refused', async () => {
    const h = await start({ AAS_DEVICE_ALLOW: '10.0.0.0/8' });
    const port = await closedPort();
    const loop = await h.post('/opcua/browse', { endpoint: `opc.tcp://127.0.0.1:${port}` });
    expect(loop.status).toBe(403);
    expect(loop.text).toContain('AAS_DEVICE_ALLOW');
    expect((await h.post('/opcua/browse', { endpoint: 'opc.tcp://192.168.0.5:4840' })).status).toBe(403);
  });

  it('a failed connection answers 502 with a fixed text — the device error stays in the server log', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = await start();
    const port = await closedPort();
    const reply = await h.post('/opcua/browse', { endpoint: `opc.tcp://127.0.0.1:${port}` });
    expect(reply.status).toBe(502);
    expect(reply.text).not.toMatch(/ECONN|ETIMEDOUT|socket|node-opcua/i);
    expect(reply.text).not.toContain(String(port));
    expect(warn.mock.calls.some((call) => String(call[0]).includes('/opcua/browse'))).toBe(true);
  });
});

describe('collection — the same policy', () => {
  it('a Modbus AID to an address AAS_DEVICE_ALLOW does not list is not read', async () => {
    device = new ModbusTestServer();
    const port = await device.listen();
    device.tables.HoldingRegister.set(40, 777);
    const h = await start({ AAS_DEVICE_ALLOW: '10.0.0.0/8' });
    const made = await h.post(`/packages/${h.id}/aid`, { endpoint: `modbus+tcp://127.0.0.1:${port}/1`, tags: [{ name: 'Counter', href: '40', type: 'integer' }] });
    expect(made.status).toBe(201);
    const collected = JSON.parse((await h.post(`/packages/${h.id}/collect`)).text) as { collected: number; interfaces: { error?: string }[] };
    expect(collected.collected).toBe(0);
    expect(collected.interfaces[0]!.error).toContain('AAS_DEVICE_ALLOW');
    expect(await h.store.readValues(h.id)).toEqual([]);
  });

  it('a Modbus AID to the metadata address is refused also without AAS_DEVICE_ALLOW', async () => {
    const h = await start();
    expect((await h.post(`/packages/${h.id}/aid`, { endpoint: 'modbus+tcp://169.254.169.254:502/1', tags: [{ name: 'A', href: '40', type: 'integer' }] })).status).toBe(201);
    const began = Date.now();
    const collected = JSON.parse((await h.post(`/packages/${h.id}/collect`)).text) as { interfaces: { error?: string }[] };
    expect(collected.interfaces[0]!.error).toMatch(/169\.254\.169\.254/);
    expect(Date.now() - began).toBeLessThan(2000);
  });
});

describe('credentials file — the lowest channel a password may go over', () => {
  it('minMode SignAndEncrypt: a None browse with login is refused before connecting (400)', async () => {
    const port = await closedPort();
    const endpoint = `opc.tcp://127.0.0.1:${port}`;
    const h = await start({ OPCUA_CLIENT_CREDENTIALS: credentialsFile({ [endpoint]: { userName: 'op', password: 'pw-secret', minMode: 'SignAndEncrypt' } }) });
    const reply = await h.post('/opcua/browse', { endpoint, security: { mode: 'None', login: true } });
    expect(reply.status).toBe(400);
    expect(reply.text).toContain('SignAndEncrypt');
    expect(reply.text).not.toContain('pw-secret');
  });

  it('no minMode: a None channel with login still goes, with a warning in the log (kept for existing files)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const port = await closedPort();
    const endpoint = `opc.tcp://127.0.0.1:${port}`;
    const h = await start({ OPCUA_CLIENT_CREDENTIALS: credentialsFile({ [endpoint]: { userName: 'op', password: 'pw-secret' } }) });
    expect((await h.post('/opcua/browse', { endpoint, security: { mode: 'None', login: true } })).status).toBe(502);
    expect(warn.mock.calls.some((call) => String(call[0]).includes('minMode'))).toBe(true);
    expect(warn.mock.calls.some((call) => String(call[0]).includes('pw-secret'))).toBe(false);
  });

  it('MQTT: plain mqtt:// with a login still reads, with a warning unless allowPlaintext', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    broker = new MqttTestBroker({ username: 'aas', password: 'secret' });
    const port = await broker.listen();
    broker.publish('plant/m1/temp', '36.6', true);
    const endpoint = `mqtt://127.0.0.1:${port}`;
    const h = await start({ OPCUA_CLIENT_CREDENTIALS: credentialsFile({ [endpoint]: { userName: 'aas', password: 'secret' } }) });
    expect((await h.post(`/packages/${h.id}/aid`, { endpoint, security: { login: true }, tags: [{ name: 'Temperature', href: 'plant/m1/temp', type: 'float' }] })).status).toBe(201);
    const collected = JSON.parse((await h.post(`/packages/${h.id}/collect`)).text) as { interfaces: { error?: string }[] };
    expect(collected.interfaces[0]!.error).toBeUndefined();
    expect(warn.mock.calls.some((call) => String(call[0]).includes('allowPlaintext'))).toBe(true);
  });

  it('MQTT: allowPlaintext true silences the warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    broker = new MqttTestBroker({ username: 'aas', password: 'secret' });
    const port = await broker.listen();
    broker.publish('plant/m1/temp', '36.6', true);
    const endpoint = `mqtt://127.0.0.1:${port}`;
    const h = await start({ OPCUA_CLIENT_CREDENTIALS: credentialsFile({ [endpoint]: { userName: 'aas', password: 'secret', allowPlaintext: true } }) });
    await h.post(`/packages/${h.id}/aid`, { endpoint, security: { login: true }, tags: [{ name: 'Temperature', href: 'plant/m1/temp', type: 'float' }] });
    await h.post(`/packages/${h.id}/collect`);
    expect(warn.mock.calls.some((call) => String(call[0]).includes('allowPlaintext'))).toBe(false);
  });
});
