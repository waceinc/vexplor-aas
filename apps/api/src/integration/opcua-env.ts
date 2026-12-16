/**
 * OPC UA security settings from the environment (design §7, D16).
 *
 * Important: docker-compose passes an **empty string** for every variable that is not set (`${OPCUA_PKI_DIR:-}`).
 *    So '' means "not set" here: `OPCUA_ALLOW_INSECURE=''` is secure, `OPCUA_PKI_DIR=''` falls back to the default.
 */
import { join } from 'node:path';

import { fill, tr } from '@aas/core';

export type OpcUaMode = 'secure' | 'insecure';

/** Secure unless `OPCUA_ALLOW_INSECURE=on` */
export function opcuaModeFromEnv(env: Record<string, string | undefined>): OpcUaMode {
  return env['OPCUA_ALLOW_INSECURE']?.trim() === 'on' ? 'insecure' : 'secure';
}

/** `OPCUA_PKI_DIR`, else `<AAS_DATA_DIR>/opcua-pki`, else `./opcua-pki` */
export function opcuaPkiDirFromEnv(env: Record<string, string | undefined>): string {
  const explicit = env['OPCUA_PKI_DIR']?.trim();
  if (explicit) return explicit;
  const dataDir = env['AAS_DATA_DIR']?.trim();
  return dataDir ? join(dataDir, 'opcua-pki') : 'opcua-pki';
}

/** The collector's OPC UA certificate store: `OPCUA_CLIENT_PKI_DIR`, else `<AAS_DATA_DIR>/opcua-client-pki`, else `./opcua-client-pki` */
export function opcuaClientPkiDirFromEnv(env: Record<string, string | undefined>): string {
  const explicit = env['OPCUA_CLIENT_PKI_DIR']?.trim();
  if (explicit) return explicit;
  const dataDir = env['AAS_DATA_DIR']?.trim();
  return dataDir ? join(dataDir, 'opcua-client-pki') : 'opcua-client-pki';
}

/**
 * Whether the collector accepts an OPC UA server certificate it has never seen (`OPCUA_CLIENT_TRUST=first-use`).
 * Default no: the certificate waits in `<client pki>/rejected` until a person moves it to `trusted/certs`.
 */
export function opcuaClientTrustsFirstUse(env: Record<string, string | undefined>): boolean {
  return env['OPCUA_CLIENT_TRUST']?.trim() === 'first-use';
}

export interface OpcUaCredential {
  userName: string;
  password: string;
  /**
   * Lowest OPC UA channel security this password may travel over (2.15.0). When the AID — which an editor can change —
   * asks for less, the password is not handed out. Not set = any mode, with a warning for `None`.
   */
  minMode?: 'Sign' | 'SignAndEncrypt';
  /** MQTT only: the operator accepts the password going over plain `mqtt://` (2.15.0 warns without it; a later version refuses) */
  allowPlaintext?: boolean;
}

/**
 * User names and passwords for OPC UA servers, by endpoint, from the JSON file `OPCUA_CLIENT_CREDENTIALS` names:
 * `{ "opc.tcp://10.0.0.5:4840": { "userName": "…", "password": "…", "minMode": "SignAndEncrypt" } }`.
 * Important: passwords never live in the AAS — AID only says that a server wants a user name
 *    (`uav_userIdentityToken`). An entry that is not a pair of strings is an error, not silently skipped.
 */
export function parseOpcUaCredentials(text: string): Map<string, OpcUaCredential> {
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('OPCUA_CLIENT_CREDENTIALS: expected an object of endpoints');
  const out = new Map<string, OpcUaCredential>();
  for (const [endpoint, value] of Object.entries(parsed)) {
    const entry = value as { userName?: unknown; password?: unknown; minMode?: unknown; allowPlaintext?: unknown } | null;
    if (typeof entry?.userName !== 'string' || typeof entry.password !== 'string') {
      throw new Error(`OPCUA_CLIENT_CREDENTIALS: ${endpoint} needs a userName and a password (strings)`);
    }
    if (entry.minMode !== undefined && entry.minMode !== 'Sign' && entry.minMode !== 'SignAndEncrypt') {
      throw new Error(`OPCUA_CLIENT_CREDENTIALS: ${endpoint} minMode must be "Sign" or "SignAndEncrypt"`);
    }
    if (entry.allowPlaintext !== undefined && typeof entry.allowPlaintext !== 'boolean') {
      throw new Error(`OPCUA_CLIENT_CREDENTIALS: ${endpoint} allowPlaintext must be true or false`);
    }
    out.set(endpoint, {
      userName: entry.userName,
      password: entry.password,
      ...(entry.minMode !== undefined ? { minMode: entry.minMode } : {}),
      ...(entry.allowPlaintext !== undefined ? { allowPlaintext: entry.allowPlaintext } : {}),
    });
  }
  return out;
}

/**
 * A setting on this server is missing or refuses the connection (credentials file) — the caller's request was fine,
 * the operator has to act. Routes answer 400 with the text; it names only the address the caller sent.
 */
export class DeviceSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeviceSetupError';
  }
}

const MODE_RANK = { None: 0, Sign: 1, SignAndEncrypt: 2 } as const;

/**
 * Whether the password of `credential` may go over an OPC UA channel of `mode` (2.15.0).
 * Throws DeviceSetupError below the entry's `minMode`; returns a warning for `None` when the entry states no floor
 * (kept working for existing files — a later version refuses).
 */
export function opcuaCredentialForChannel(endpoint: string, credential: OpcUaCredential, mode: keyof typeof MODE_RANK): { warning?: string } {
  if (credential.minMode !== undefined && MODE_RANK[mode] < MODE_RANK[credential.minMode]) {
    throw new DeviceSetupError(
      fill(tr('{0} 의 비밀번호는 {1} 이상의 보안 채널에서만 보냅니다 — 지금 연결은 {2} 입니다. 연결의 보안 모드를 올리십시오.'), { 0: endpoint, 1: credential.minMode, 2: mode }),
    );
  }
  if (mode === 'None') {
    return {
      warning: fill(tr('{0} 에 보안 None 채널로 사용자 이름 · 비밀번호를 보냅니다 — 자격 파일 항목에 "minMode": "SignAndEncrypt" 를 적으면 낮은 채널로는 보내지 않습니다. 다음 버전부터는 거부합니다.'), { 0: endpoint }),
    };
  }
  return {};
}

/** Whether the password of `credential` may go to an MQTT broker at `base` — plain `mqtt://` warns unless `allowPlaintext` (2.15.0) */
export function mqttCredentialForBroker(base: string, credential: OpcUaCredential): { warning?: string } {
  if (/^mqtt:/i.test(base) && credential.allowPlaintext !== true) {
    return {
      warning: fill(tr('{0} 에 암호화하지 않은 MQTT 로 비밀번호를 보냅니다 — mqtts:// 를 쓰거나, 꼭 평문이어야 하면 자격 파일 항목에 "allowPlaintext": true 를 적으십시오. 다음 버전부터는 거부합니다.'), { 0: base }),
    };
  }
  return {};
}
