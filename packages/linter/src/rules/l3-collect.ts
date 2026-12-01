/**
 * Collection link checks — the AssetInterfacesDescription (AID, IDTA-02017) a file carries for collection (2.8.0).
 *
 * Important: not a KOSMO rule. It guards something the submission validator does not look at: an AID address that
 *    carries a user name and password (`mqtt://user:password@host`). Before 2.8.0 that was the only way to log in to an
 *    MQTT broker, so older files may have one. The file then carries the password to everyone it is shared with, and the
 *    edge read list would hand it to every factory PC — the server leaves such an interface out of the list.
 */
import type { SubmodelElement } from '@aas/core';
import { PAYLOAD_PATH_FIELD, fill, parsePayloadPath, tr } from '@aas/core';
import type { LintContext, Report, Rule } from '../types.js';

const AID_PREFIX = 'https://admin-shell.io/idta/AssetInterfacesDescription/';
const USER_INFO = /^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i;

function children(node: unknown): SubmodelElement[] {
  const value = (node as { value?: unknown } | undefined)?.value;
  return Array.isArray(value) ? (value as SubmodelElement[]) : [];
}

export const aid1AddressSecret: Rule = {
  id: 'AID-1',
  layer: 'L3',
  get title() {
    return tr('수집 연결 주소 검사 — 접속 주소(base)에 사용자 이름 · 암호를 넣지 않는다');
  },
  source: 'IDTA-02017 AssetInterfacesDescription · W3C WoT Security',
  check(ctx: LintContext, report: Report) {
    (ctx.environment.submodels ?? []).forEach((submodel, s) => {
      const semantic = submodel.semanticId?.keys?.[0]?.value ?? '';
      if (!semantic.startsWith(AID_PREFIX) && submodel.idShort !== 'AssetInterfacesDescription') return;
      ((submodel.submodelElements ?? []) as SubmodelElement[]).forEach((iface, i) => {
        const endpoint = children(iface).findIndex((element) => element.idShort === 'EndpointMetadata');
        if (endpoint < 0) return;
        const elements = children(children(iface)[endpoint]);
        const b = elements.findIndex((element) => element.idShort === 'base');
        const value = (elements[b] as { value?: unknown } | undefined)?.value;
        if (typeof value !== 'string' || !USER_INFO.test(value.trim())) return;
        const pointer = `/submodels/${s}/submodelElements/${i}/value/${endpoint}/value/${b}`;
        report({
          severity: 'warning',
          elementType: 'Property',
          key: 'base',
          pointer,
          kosmoPath: `/submodels/${s}(${submodel.idShort ?? submodel.id})/${iface.idShort ?? i}/EndpointMetadata/base`,
          // Important: the message names the address without the secret — reports are shared and printed
          message: fill(tr('접속 주소에 사용자 이름 · 암호가 들어 있습니다: {0} — 파일을 받는 모든 사람에게 비밀번호가 함께 갑니다. 원격 수집기 목록에서도 빠집니다.'), {
            0: value.trim().replace(USER_INFO, '$1***@'),
          }),
          remedy: tr('「연결수정」에서 주소의 사용자 이름 · 암호를 떼고 「로그인 필요」를 켜십시오. 사용자 이름 · 암호는 서버의 credentials 파일과 공장 PC 의 credentials.json 에 그 주소로 적습니다.'),
          fixable: false,
        });
      });
    });
  },
};

const MQTT_IRI = 'http://www.w3.org/2011/mqtt';
/** The AID 1.1 protocol terms (IDTA-02017 1.1 Table 3) — the same list @aas/collector protocolOf reads */
const PROTOCOL_IRIS = new Set(['http://www.w3.org/2011/modbus', MQTT_IRI, 'http://www.w3.org/2011/http', 'http://www.w3.org/2022/bacnet', 'http://opcfoundation.org/UA/WoT-Binding']);

/** An MQTT interface — by the AID 1.1 protocol term when one is stated, else by the endpoint scheme (as the collector decides) */
function isMqtt(iface: SubmodelElement, base: unknown): boolean {
  const supplemental = (iface as { supplementalSemanticIds?: { keys?: { value?: string }[] }[] }).supplementalSemanticIds ?? [];
  const stated = supplemental.flatMap((reference) => (reference.keys ?? []).map((key) => (key.value ?? '').replace(/\/$/, ''))).find((term) => PROTOCOL_IRIS.has(term));
  if (stated !== undefined) return stated === MQTT_IRI;
  return typeof base === 'string' && /^mqtts?:\/\//i.test(base.trim());
}

/**
 * AID-2 (2.13.0) — the value path an MQTT property states (`vxp_payloadPath`, which value inside a JSON message).
 * A path the collector cannot read gives "no value" on every read, and a path on another protocol is never used —
 * both are found here, before a device is approved, rather than on the factory floor.
 */
export const aid2PayloadPath: Rule = {
  id: 'AID-2',
  layer: 'L3',
  get title() {
    return tr('수집 연결 값 경로 검사 — MQTT 값 경로(vxp_payloadPath)는 읽을 수 있는 꼴이고 MQTT 연결에만 둔다');
  },
  source: 'IDTA-02017 AssetInterfacesDescription · VEXPLOR vxp_payloadPath',
  check(ctx: LintContext, report: Report) {
    (ctx.environment.submodels ?? []).forEach((submodel, s) => {
      const semantic = submodel.semanticId?.keys?.[0]?.value ?? '';
      if (!semantic.startsWith(AID_PREFIX) && submodel.idShort !== 'AssetInterfacesDescription') return;
      ((submodel.submodelElements ?? []) as SubmodelElement[]).forEach((iface, i) => {
        const parts = children(iface);
        const endpoint = parts.find((element) => element.idShort === 'EndpointMetadata');
        const base = (children(endpoint).find((element) => element.idShort === 'base') as { value?: unknown } | undefined)?.value;
        const mqtt = isMqtt(iface, base);
        const m = parts.findIndex((element) => element.idShort === 'InteractionMetadata');
        if (m < 0) return;
        const p = children(parts[m]).findIndex((element) => element.idShort === 'properties');
        if (p < 0) return;
        children(children(parts[m])[p]).forEach((property, k) => {
          const f = children(property).findIndex((element) => element.idShort === 'forms');
          if (f < 0) return;
          const fields = children(children(property)[f]);
          const at = fields.findIndex((element) => element.idShort === PAYLOAD_PATH_FIELD);
          if (at < 0) return;
          const value = (fields[at] as { value?: unknown }).value;
          const path = typeof value === 'string' ? value : '';
          let problem: string | undefined;
          if (!mqtt) {
            problem = tr('MQTT 연결이 아닌 곳에 값 경로가 있습니다 — 수집기는 이 값을 쓰지 않습니다.');
          } else {
            try {
              parsePayloadPath(path);
            } catch (error) {
              problem = error instanceof Error ? error.message : String(error);
            }
          }
          if (problem === undefined) return;
          const name = property.idShort ?? String(k);
          report({
            severity: 'warning',
            elementType: 'Property',
            key: PAYLOAD_PATH_FIELD,
            pointer: `/submodels/${s}/submodelElements/${i}/value/${m}/value/${p}/value/${k}/value/${f}/value/${at}`,
            kosmoPath: `/submodels/${s}(${submodel.idShort ?? submodel.id})/${iface.idShort ?? i}/InteractionMetadata/properties/${name}/forms/${PAYLOAD_PATH_FIELD}`,
            message: fill(tr('{0} 의 값 경로({1}): {2}'), { 0: name, 1: path, 2: problem }),
            remedy: tr('「연결수정」에서 값 경로를 data[0] · data.hr1 · [-1].data[0] 꼴로 고치거나 비우십시오(비우면 본문 전체를 읽습니다).'),
            fixable: false,
          });
        });
      });
    });
  },
};

export const COLLECT_RULES: readonly Rule[] = [aid1AddressSecret, aid2PayloadPath];
