/**
 * Device egress policy — where equipment connections (OPC UA browse and collection, Modbus TCP, MQTT, S7, MC, XGT) may go.
 *
 * Why (2.15.0): browsing and collecting make this server open a TCP connection to an address someone typed into a
 *    request or an AID. Before, nothing but the demo guard looked at that address, so any editor could make the server
 *    reach the cloud metadata service or walk the internal network port by port. Webhooks already had a policy
 *    (integration/egress.ts); equipment connections now use the same address classification.
 *
 * Rules, in order:
 *  1. Demo mode: only the built-in virtual PLC (unchanged, security.ts).
 *  2. The host is resolved **once** and every answer must pass — one bad answer refuses the connection.
 *  3. Always refused, whatever the allowlist says: link-local (169.254/16, fe80::/10 — also the cloud metadata service
 *     169.254.169.254), the Azure platform address 168.63.129.16, the AWS IPv6 metadata address fd00:ec2::254,
 *     0.0.0.0/8 and ::, multicast and broadcast, and IPv4 written in IPv6 dress (`::ffff:a.b.c.d`, NAT64, 6to4,
 *     IPv4-compatible) — a real device address is never written that way.
 *  4. `AAS_DEVICE_ALLOW` not set: everything else passes — loopback (an OPC UA server on the same PC, the built-in
 *     virtual PLC) and private networks (almost every factory device) included, so existing installations keep working.
 *  5. `AAS_DEVICE_ALLOW` set (CIDR, IP or host name, each optionally `:port`, comma separated): only what it lists passes.
 *     The built-in virtual PLC (loopback, `SIMULATOR_PORT`) still passes.
 * Readers check the address again right before each connection, from the answers resolved here (no second lookup).
 */
import { tr, fill } from '@aas/core';

import { cidrContains, classifyAddress, embeddedV4, formatIp, parseCidr, parseIp, type Cidr, type IpBytes } from './integration/egress-ip.js';
import { dnsResolveAll, parseAllowEntry, RESOLVE_TIMEOUT_MS, withTimeout, type AllowEntry } from './integration/egress.js';
import { demoOutboundAllowed } from './security.js';

export interface DeviceEgressPolicy {
  /** `AAS_DEVICE_ALLOW` entries; undefined = not set (rule 4) */
  allow?: readonly AllowEntry[];
  /** Demo mode — only the virtual PLC */
  demo: boolean;
  /** Port of the built-in virtual PLC (`SIMULATOR_PORT`) */
  simulatorPort: number;
  /** All A/AAAA answers for a host name */
  resolve: (host: string) => Promise<string[]>;
}

/**
 * A refused equipment connection. Named like the demo guard's error so the routes, which must not know the protocol,
 * recognise it by name and answer 403 (routes/packages.ts).
 */
export class DeviceBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutboundBlockedError';
  }
}

/** Default ports by scheme — an allow entry with a port is matched against these when the address names none */
const DEFAULT_PORTS: Record<string, number> = {
  'opc.tcp:': 4840,
  'modbus+tcp:': 502,
  'mqtt:': 1883,
  'mqtts:': 8883,
  's7:': 102,
  'xgt:': 2004,
};

/** Never a device, whatever the allowlist says (rule 3) — loopback is decided separately */
const DEVICE_BLOCKED: readonly Cidr[] = [
  '0.0.0.0/8',
  '169.254.0.0/16',
  '168.63.129.16/32',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '::/128',
  'fe80::/10',
  'fd00:ec2::254/128',
  'ff00::/8',
].map((text) => parseCidr(text)!);

const LOOPBACK: readonly Cidr[] = ['127.0.0.0/8', '::1/128'].map((text) => parseCidr(text)!);

/** Reads `AAS_DEVICE_ALLOW`. An entry that cannot be read stops the server — a silently ignored entry is a support case */
export function deviceEgressPolicyFromEnv(
  env: Record<string, string | undefined>,
  options: { demo: boolean; simulatorPort: number; resolve?: (host: string) => Promise<string[]> },
): DeviceEgressPolicy {
  const raw = env['AAS_DEVICE_ALLOW'];
  let allow: AllowEntry[] | undefined;
  if (raw !== undefined && raw.trim() !== '') {
    allow = [];
    for (const item of raw.split(',')) {
      if (item.trim() === '') continue;
      const entry = parseAllowEntry(item);
      if (!entry) throw new Error(fill(tr('AAS_DEVICE_ALLOW 항목을 읽지 못했습니다: {0}'), { 0: item.trim() }));
      allow.push(entry);
    }
  }
  return { ...(allow ? { allow } : {}), demo: options.demo, simulatorPort: options.simulatorPort, resolve: options.resolve ?? dnsResolveAll };
}

interface Target {
  scheme: string;
  host: string;
  port: number | undefined;
}

/**
 * Host and port of an equipment address. The authority is reparsed as http so the WHATWG IPv4 forms (`2130706433`,
 * `0x7f.1`) are normalised — for `opc.tcp:` the URL parser keeps the host opaque, but the resolver would still read it
 * as 127.0.0.1.
 */
function targetOf(url: string): Target | undefined {
  // Readers rebuild `scheme://host:port` with an IPv6 host unbracketed (s7 · melsec · xgt) — bracket it before parsing
  const bare = /^([a-z][a-z0-9+.-]*:)\/\/([0-9a-f:.]*:[0-9a-f:.]*):(\d{1,5})$/i.exec(url.trim());
  const text = bare ? `${bare[1]}//[${bare[2]}]:${bare[3]}` : url.trim();
  let parsed: URL;
  let normalised: URL;
  try {
    parsed = new URL(text);
    normalised = new URL(`http://${parsed.host}`);
  } catch {
    return undefined;
  }
  const host = normalised.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === '') return undefined;
  const port = parsed.port === '' ? DEFAULT_PORTS[parsed.protocol.toLowerCase()] : Number(parsed.port);
  return { scheme: parsed.protocol.toLowerCase(), host, port };
}

/** IPv4 written as IPv6 — `::ffff:127.0.0.1`, `64:ff9b::7f00:1`, `2002:7f00:1::` … (rule 3) */
function disguised(text: string, address: IpBytes): boolean {
  if (!text.includes(':')) return false;
  const mapped = address.slice(0, 10).every((byte) => byte === 0) && address[10] === 0xff && address[11] === 0xff;
  return mapped || embeddedV4(address).length > 0;
}

function listed(policy: DeviceEgressPolicy, host: string, address: IpBytes, port: number | undefined): boolean {
  return (policy.allow ?? []).some(
    (entry) =>
      (entry.host !== undefined ? entry.host === host : entry.cidr !== undefined && cidrContains(entry.cidr, address)) &&
      (entry.port === undefined || entry.port === port),
  );
}

/** Judges one address of a target — undefined = may connect, otherwise the reason */
function judge(policy: DeviceEgressPolicy, target: Target, answer: string): string | undefined {
  const address = parseIp(answer);
  if (!address) return fill(tr('{0}의 주소를 찾지 못했습니다: {1}'), { 0: target.host, 1: answer });
  const shown = formatIp(address);
  if (disguised(answer, address)) {
    return fill(tr('{0}({1})은(는) IPv6 로 감싼 IPv4 주소라 설비 연결에 쓰지 않습니다.'), { 0: target.host, 1: answer });
  }
  const loopback = LOOPBACK.some((range) => cidrContains(range, address));
  // classifyAddress also judges what an IPv6 form carries inside; loopback is the one blocked class a device may use
  if (!loopback && (DEVICE_BLOCKED.some((range) => cidrContains(range, address)) || classifyAddress(address) === 'blocked')) {
    return fill(tr('{0}({1})은(는) 링크 로컬·메타데이터·멀티캐스트 주소라 설비 연결에 쓰지 않습니다.'), { 0: target.host, 1: shown });
  }
  if (policy.allow === undefined) return undefined;
  if (loopback && target.scheme === 'opc.tcp:' && target.port === policy.simulatorPort) return undefined;
  if (listed(policy, target.host, address, target.port)) return undefined;
  return fill(tr('{0}({1})은(는) AAS_DEVICE_ALLOW 에 없는 주소라 연결하지 않습니다.'), { 0: target.host, 1: shown });
}

export type DeviceCheck = { ok: true; host: string; answers: string[] } | { ok: false; reason: string };

/** Whether `url` may be connected to now — resolves the name once and judges every answer */
export async function checkDevice(url: string, policy: DeviceEgressPolicy): Promise<DeviceCheck> {
  if (policy.demo) {
    return demoOutboundAllowed(url, policy.simulatorPort)
      ? { ok: true, host: '127.0.0.1', answers: ['127.0.0.1'] }
      : { ok: false, reason: tr('체험 버전에서는 도구 안의 가상 PLC에만 연결할 수 있습니다. 실제 설비 연결은 직접 설치한 서버에서 하십시오.') };
  }
  const target = targetOf(url);
  if (!target) return { ok: false, reason: fill(tr('주소를 읽지 못했습니다: {0}'), { 0: url }) };
  let answers: string[];
  if (parseIp(target.host)) answers = [target.host];
  else {
    try {
      answers = await withTimeout(policy.resolve(target.host), RESOLVE_TIMEOUT_MS, `DNS lookup timed out after ${RESOLVE_TIMEOUT_MS} ms`);
    } catch (error) {
      return { ok: false, reason: fill(tr('{0}의 주소를 찾지 못했습니다: {1}'), { 0: target.host, 1: error instanceof Error ? error.message : String(error) }) };
    }
  }
  if (answers.length === 0) return { ok: false, reason: fill(tr('{0}의 주소를 찾지 못했습니다: {1}'), { 0: target.host, 1: 'no address' }) };
  for (const answer of answers) {
    const reason = judge(policy, target, answer);
    if (reason) return { ok: false, reason };
  }
  return { ok: true, host: target.host, answers };
}

/** Throws DeviceBlockedError when `url` may not be connected to */
export async function guardDevice(url: string, policy: DeviceEgressPolicy): Promise<void> {
  const checked = await checkDevice(url, policy);
  if (!checked.ok) throw new DeviceBlockedError(checked.reason);
}

/** Every address an AID interface connects to — its base and absolute Modbus hrefs (another device per property) */
export function addressesOf(descriptor: { base?: string; properties: readonly { href?: string }[] }): string[] {
  const out = new Set<string>();
  if (descriptor.base) out.add(descriptor.base);
  for (const property of descriptor.properties) {
    if (property.href && /^modbus\+tcp:\/\//i.test(property.href)) out.add(property.href);
  }
  return [...out];
}

/**
 * Checks every address up front (async, resolving names once) and returns the synchronous guard the readers call right
 * before each connection. The guard judges literals directly and names from the answers resolved here — a name it did
 * not see is refused rather than looked up again.
 */
export async function vetDevice(urls: readonly string[], policy: DeviceEgressPolicy): Promise<(url: string) => void> {
  const resolved = new Map<string, string[]>();
  for (const url of urls) {
    const checked = await checkDevice(url, policy);
    if (!checked.ok) throw new DeviceBlockedError(checked.reason);
    resolved.set(checked.host, checked.answers);
  }
  return (url: string): void => {
    if (policy.demo) {
      if (!demoOutboundAllowed(url, policy.simulatorPort)) {
        throw new DeviceBlockedError(tr('체험 버전에서는 도구 안의 가상 PLC에만 연결할 수 있습니다. 실제 설비 연결은 직접 설치한 서버에서 하십시오.'));
      }
      return;
    }
    const target = targetOf(url);
    if (!target) throw new DeviceBlockedError(fill(tr('주소를 읽지 못했습니다: {0}'), { 0: url }));
    const answers = parseIp(target.host) ? [target.host] : resolved.get(target.host);
    if (!answers) throw new DeviceBlockedError(fill(tr('{0}은(는) 미리 확인하지 못한 주소라 연결하지 않습니다.'), { 0: target.host }));
    for (const answer of answers) {
      const reason = judge(policy, target, answer);
      if (reason) throw new DeviceBlockedError(reason);
    }
  };
}

/** How a failed equipment connection is told to the caller — the original text goes to the server log only */
export type ConnectFailure = 'timeout' | 'refused' | 'protocol';

export function classifyConnectFailure(error: unknown): ConnectFailure {
  const code = (error as { code?: unknown } | null)?.code;
  const text = `${typeof code === 'string' ? code : ''} ${error instanceof Error ? error.message : String(error)}`;
  if (/ETIMEDOUT|timed? ?out|timeout|시간 초과|EHOSTUNREACH|ENETUNREACH|EHOSTDOWN/i.test(text)) return 'timeout';
  if (/ECONNREFUSED|ECONNRESET|refused|EPIPE|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(text)) return 'refused';
  return 'protocol';
}

export function connectFailureText(kind: ConnectFailure): string {
  if (kind === 'timeout') return tr('설비에 연결하지 못했습니다(시간 초과).');
  if (kind === 'refused') return tr('설비에 연결하지 못했습니다(연결 거부).');
  return tr('설비에 연결하지 못했습니다(프로토콜 불일치 — OPC UA 서버가 아니거나 응답을 읽지 못했습니다).');
}
