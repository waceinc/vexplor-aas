/**
 * Device egress policy (2.15.0) — where browsing and collection may connect.
 *
 * Important: every "refused" row must fail when its protection is removed. DNS is injected; nothing leaves the
 *    machine. The resolver answers harmless addresses for names that should be refused on their own merits, so a
 *    refusal comes from the policy, not from a lookup failing by accident.
 */
import { describe, expect, it } from 'vitest';

import {
  addressesOf,
  checkDevice,
  classifyConnectFailure,
  connectFailureText,
  deviceEgressPolicyFromEnv,
  vetDevice,
  type DeviceEgressPolicy,
} from '../src/device-egress.js';

const ANSWERS: Record<string, string[]> = {
  'plc.plant.local': ['10.0.0.20'],
  'loop.example.com': ['127.0.0.1'],
  'meta.example.com': ['169.254.169.254'],
  'mixed.example.com': ['10.0.0.21', '169.254.169.254'],
  'mapped.example.com': ['::ffff:127.0.0.1'],
};

function policy(allow?: string, demo = false): DeviceEgressPolicy & { lookups: string[] } {
  const lookups: string[] = [];
  const made = deviceEgressPolicyFromEnv(allow === undefined ? {} : { AAS_DEVICE_ALLOW: allow }, {
    demo,
    simulatorPort: 14850,
    resolve: async (host) => {
      lookups.push(host);
      const found = ANSWERS[host];
      if (!found) throw new Error(`ENOTFOUND ${host}`);
      return found;
    },
  });
  return Object.assign(made, { lookups });
}

describe('AAS_DEVICE_ALLOW not set — existing installations keep working', () => {
  it.each([
    'opc.tcp://127.0.0.1:4840',
    'opc.tcp://localhost:14850',
    'opc.tcp://[::1]:4840',
    'opc.tcp://10.1.2.3:4840',
    'opc.tcp://192.168.0.5:4840',
    'modbus+tcp://172.16.4.1:502/1',
    'mqtt://plc.plant.local:1883',
    's7://10.0.0.7?rack=0&slot=1',
    'opc.tcp://loop.example.com:4840',
  ])('passes %s', async (url) => {
    const answers: Record<string, string[]> = { ...ANSWERS, localhost: ['127.0.0.1'] };
    const local = deviceEgressPolicyFromEnv({}, { demo: false, simulatorPort: 14850, resolve: async (host) => answers[host] ?? [] });
    expect(await checkDevice(url, local)).toMatchObject({ ok: true });
  });

  it.each([
    ['cloud metadata', 'opc.tcp://169.254.169.254:80'],
    ['link-local', 'opc.tcp://169.254.10.1:4840'],
    ['Azure platform address', 'opc.tcp://168.63.129.16:4840'],
    ['AWS IPv6 metadata', 'opc.tcp://[fd00:ec2::254]:80'],
    ['unspecified', 'opc.tcp://0.0.0.0:4840'],
    ['this network', 'modbus+tcp://0.1.2.3:502'],
    ['multicast', 'mqtt://224.0.0.1:1883'],
    ['broadcast', 'opc.tcp://255.255.255.255:4840'],
    ['IPv6 link-local', 'opc.tcp://[fe80::1]:4840'],
    ['IPv6 multicast', 'opc.tcp://[ff02::1]:4840'],
    ['IPv6 unspecified', 'opc.tcp://[::]:4840'],
    ['IPv4-mapped loopback', 'opc.tcp://[::ffff:127.0.0.1]:4840'],
    ['IPv4-mapped private', 'opc.tcp://[::ffff:10.0.0.5]:4840'],
    ['NAT64 metadata', 'opc.tcp://[64:ff9b::a9fe:a9fe]:4840'],
    ['6to4 loopback', 'opc.tcp://[2002:7f00:1::]:4840'],
    ['decimal IPv4 of metadata', 'opc.tcp://2852039166:80'],
    ['a name for the metadata address', 'opc.tcp://meta.example.com:80'],
    ['a name with one bad answer among good ones', 'opc.tcp://mixed.example.com:4840'],
    ['a name answering IPv4-mapped', 'opc.tcp://mapped.example.com:4840'],
    ['a name that does not resolve', 'opc.tcp://nowhere.example.com:4840'],
    ['no host', 'opc.tcp://:4840'],
  ])('refuses %s', async (_what, url) => {
    expect(await checkDevice(url, policy())).toMatchObject({ ok: false });
  });

  it('resolves a name once and judges every answer', async () => {
    const used = policy();
    expect(await checkDevice('opc.tcp://mixed.example.com:4840', used)).toMatchObject({ ok: false });
    expect(used.lookups).toEqual(['mixed.example.com']);
  });

  it('does not resolve a literal address', async () => {
    const used = policy();
    await checkDevice('opc.tcp://10.0.0.5:4840', used);
    expect(used.lookups).toEqual([]);
  });
});

describe('AAS_DEVICE_ALLOW set — only what it lists', () => {
  it('10.0.0.0/8 lets 10.1.2.3 through and refuses 192.168.0.5', async () => {
    const listed = policy('10.0.0.0/8');
    expect(await checkDevice('opc.tcp://10.1.2.3:4840', listed)).toMatchObject({ ok: true });
    const refused = await checkDevice('opc.tcp://192.168.0.5:4840', listed);
    expect(refused).toMatchObject({ ok: false });
    expect(refused.ok ? '' : refused.reason).toContain('AAS_DEVICE_ALLOW');
  });

  it('refuses loopback that is not listed — also behind a name', async () => {
    expect(await checkDevice('opc.tcp://127.0.0.1:4840', policy('10.0.0.0/8'))).toMatchObject({ ok: false });
    expect(await checkDevice('opc.tcp://loop.example.com:4840', policy('10.0.0.0/8'))).toMatchObject({ ok: false });
    expect(await checkDevice('opc.tcp://loop.example.com:4840', policy('10.0.0.0/8,127.0.0.1'))).toMatchObject({ ok: true });
  });

  it('keeps the built-in virtual PLC reachable', async () => {
    expect(await checkDevice('opc.tcp://127.0.0.1:14850', policy('10.0.0.0/8'))).toMatchObject({ ok: true });
    expect(await checkDevice('opc.tcp://127.0.0.1:14851', policy('10.0.0.0/8'))).toMatchObject({ ok: false });
  });

  it('matches a port when the entry names one — default ports per scheme', async () => {
    const listed = policy('192.168.1.50:502');
    expect(await checkDevice('modbus+tcp://192.168.1.50/1', listed)).toMatchObject({ ok: true });
    expect(await checkDevice('modbus+tcp://192.168.1.50:503/1', listed)).toMatchObject({ ok: false });
    expect(await checkDevice('opc.tcp://192.168.1.50:4840', listed)).toMatchObject({ ok: false });
  });

  it('matches a host name entry by name', async () => {
    const listed = policy('plc.plant.local');
    expect(await checkDevice('opc.tcp://plc.plant.local:4840', listed)).toMatchObject({ ok: true });
    expect(await checkDevice('opc.tcp://10.0.0.20:4840', listed)).toMatchObject({ ok: false });
  });

  it('still refuses metadata even when its range is listed', async () => {
    expect(await checkDevice('opc.tcp://169.254.169.254:80', policy('169.254.0.0/16'))).toMatchObject({ ok: false });
    expect(await checkDevice('opc.tcp://[fd00:ec2::254]:80', policy('fd00::/8'))).toMatchObject({ ok: false });
  });

  it('an entry that cannot be read stops the start', () => {
    expect(() => deviceEgressPolicyFromEnv({ AAS_DEVICE_ALLOW: '10.0.0.0/8,not a host!' }, { demo: false, simulatorPort: 1 })).toThrow(/AAS_DEVICE_ALLOW/);
    expect(deviceEgressPolicyFromEnv({ AAS_DEVICE_ALLOW: '  ' }, { demo: false, simulatorPort: 1 }).allow).toBeUndefined();
  });
});

describe('demo mode', () => {
  it('reaches only the virtual PLC', async () => {
    expect(await checkDevice('opc.tcp://127.0.0.1:14850', policy(undefined, true))).toMatchObject({ ok: true });
    expect(await checkDevice('opc.tcp://10.0.0.5:4840', policy(undefined, true))).toMatchObject({ ok: false });
    expect(await checkDevice('modbus+tcp://127.0.0.1:502/1', policy(undefined, true))).toMatchObject({ ok: false });
  });
});

describe('the guard the readers call before each connection', () => {
  it('judges literals and the names it resolved, and refuses a name it did not see', async () => {
    const used = policy();
    const guard = await vetDevice(['modbus+tcp://plc.plant.local:502/1'], used);
    expect(() => guard('modbus+tcp://plc.plant.local:502')).not.toThrow();
    expect(() => guard('modbus+tcp://10.0.0.9:502')).not.toThrow();
    expect(() => guard('modbus+tcp://169.254.169.254:502')).toThrow(expect.objectContaining({ name: 'OutboundBlockedError' }));
    expect(() => guard('modbus+tcp://other.example.com:502')).toThrow(expect.objectContaining({ name: 'OutboundBlockedError' }));
    expect(used.lookups).toEqual(['plc.plant.local']);
  });

  it('reads the unbracketed IPv6 form the PLC readers rebuild', async () => {
    const guard = await vetDevice([], policy());
    expect(() => guard('s7://fe80::1:102')).toThrow(expect.objectContaining({ name: 'OutboundBlockedError' }));
    expect(() => guard('xgt://fd00::5:2004')).not.toThrow();
  });

  it('refuses up front when any address of the interface is refused', async () => {
    await expect(vetDevice(['modbus+tcp://10.0.0.5:502/1', 'modbus+tcp://169.254.169.254:502'], policy())).rejects.toMatchObject({ name: 'OutboundBlockedError' });
  });

  it('collects the base and absolute Modbus hrefs of an interface', () => {
    expect(
      addressesOf({ base: 'modbus+tcp://10.0.0.5:502/1', properties: [{ href: '40' }, { href: 'modbus+tcp://10.0.0.6:502/1/40' }, {}] }),
    ).toEqual(['modbus+tcp://10.0.0.5:502/1', 'modbus+tcp://10.0.0.6:502/1/40']);
  });
});

describe('what a failed connection tells the caller', () => {
  it.each([
    [Object.assign(new Error('connect ETIMEDOUT 10.0.0.1:22'), { code: 'ETIMEDOUT' }), 'timeout'],
    [new Error('MQTT 브로커에 붙지 못했습니다(시간 초과): 10.0.0.1:1883'), 'timeout'],
    [Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:22'), { code: 'ECONNREFUSED' }), 'refused'],
    [new Error('The connection may have been rejected by server'), 'protocol'],
    ['something else', 'protocol'],
  ])('%s → %s', (error, kind) => {
    expect(classifyConnectFailure(error)).toBe(kind);
  });

  it('carries no address, port or library text', () => {
    for (const kind of ['timeout', 'refused', 'protocol'] as const) {
      expect(connectFailureText(kind)).not.toMatch(/\d+\.\d+\.\d+\.\d+|ECONN|ETIMEDOUT/);
    }
  });
});
