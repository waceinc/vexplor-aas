/**
 * MQTT value path (2.13.0) through the server: "Create collection link" with a path per tag, the server's own collector
 * reading one gateway topic into five integer values, the edge read list carrying the path, and the linter (AID-2).
 */
import { readAasx } from '@aas/aasx';
import { buildAidSubmodel } from '@aas/collector';
import { createHttpServer } from '@aas/api';
import { MqttTestBroker } from '@aas/fieldbus';
import { ALL_RULES, lint } from '@aas/linter';
import { InMemoryStore } from '@aas/store';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { interfacesOf } from '../src/edge/read-list.js';

const golden = () => readAasx(new Uint8Array(readFileSync('tests/fixtures/01-roll-forming-machine.aasx')));
const iriBase = 'https://www.smart-factory.kr/ids';
const TOPIC = 'wace/trb246/modbus';
const tags = [0, 1, 2, 3, 4].map((n) => ({ name: `HR${n + 1}`, href: TOPIC, type: 'integer', form: { mqv_controlPacket: 'subscribe', vxp_payloadPath: `[-1].data[${n}]` } }));

describe('server collection — one gateway topic, five integer values', () => {
  let broker: MqttTestBroker | undefined;
  let server: ReturnType<typeof createHttpServer> | undefined;
  afterEach(async () => {
    await broker?.close();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    broker = undefined;
    server = undefined;
  });

  it('creates the link, collects the five values from one message and stores where each came from', async () => {
    broker = new MqttTestBroker();
    const port = await broker.listen();
    broker.publish(TOPIC, '[{"TS":"1764660000","ID":"1","data":"101 202 303 404 505"}]', true);
    const endpoint = `mqtt://127.0.0.1:${port}`;
    const store = new InMemoryStore();
    await store.init();
    const id = (await store.importPackage({ name: 'm.aasx', package: golden() })).id;
    server = createHttpServer({ store, collect: true });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (path: string, body?: unknown) =>
      fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });

    expect((await post(`/packages/${id}/aid`, { endpoint, tags })).status).toBe(201);
    // A path the collector cannot read is refused when the link is made, not found later on the floor
    const bad = await post(`/packages/${id}/aid`, { endpoint, tags: [{ ...tags[0], form: { vxp_payloadPath: 'data[' } }] });
    expect(bad.status).toBe(400);

    const collected = (await (await post(`/packages/${id}/collect`)).json()) as { interfaces: { error?: string; report?: { collected: number; failures: unknown[] } }[] };
    expect(collected.interfaces[0]!.error).toBeUndefined();
    expect(collected.interfaces[0]!.report).toMatchObject({ collected: 5, failures: [] });
    const values = await store.readValues(id);
    expect(Object.fromEntries(values.map((v) => [v.propertyName, v.valueNumber]))).toEqual({ HR1: 101, HR2: 202, HR3: 303, HR4: 404, HR5: 505 });
    expect(values.find((v) => v.propertyName === 'HR3')!.source).toBe(`${TOPIC}#payload=[-1].data[2]`);
  });
});

describe('edge read list and linter', () => {
  it('the read list carries the path in the tag fields — the contract is unchanged', () => {
    const pkg = golden();
    pkg.environment.submodels!.push(buildAidSubmodel({ assetName: 'M', iriBase, endpoint: 'mqtt://10.0.0.9:1883', tags }) as never);
    const [iface] = interfacesOf('pkg_1', pkg.environment, 5000);
    expect(iface!.tags.map((tag) => [tag.address, tag.fields['vxp_payloadPath']])).toEqual([0, 1, 2, 3, 4].map((n) => [TOPIC, `[-1].data[${n}]`]));
  });

  it('AID-2 points out a path it cannot read and a path on a link that is not MQTT; a good path is quiet', () => {
    const findings = (mutate: (aid: Record<string, unknown>) => void, endpoint = 'mqtt://10.0.0.9:1883') => {
      const pkg = golden();
      const aid = buildAidSubmodel({ assetName: 'M', iriBase, endpoint, tags: endpoint.startsWith('mqtt') ? tags : [{ name: 'A', href: '40' }] });
      mutate(aid);
      pkg.environment.submodels!.push(aid as never);
      return lint(pkg.environment, ALL_RULES).findings.filter((finding) => finding.ruleId === 'AID-2');
    };
    expect(findings(() => undefined)).toEqual([]);

    const formsOf = (aid: Record<string, unknown>, k: number): { idShort: string; value: string; modelType?: string }[] => {
      const iface = (aid['submodelElements'] as { value: { idShort: string; value: unknown }[] }[])[0]!;
      const interaction = iface.value.find((e) => e.idShort === 'InteractionMetadata')!.value as { idShort: string; value: unknown }[];
      const properties = interaction.find((e) => e.idShort === 'properties')!.value as { value: { idShort: string; value: unknown }[] }[];
      return properties[k]!.value.find((e) => e.idShort === 'forms')!.value as { idShort: string; value: string }[];
    };
    const broken = findings((aid) => {
      formsOf(aid, 1).find((f) => f.idShort === 'vxp_payloadPath')!.value = 'data..x';
    });
    expect(broken).toHaveLength(1);
    expect(broken[0]!.severity).toBe('warning');
    expect(broken[0]!.message).toMatch(/^HR2 의 값 경로\(data\.\.x\)/);
    expect(broken[0]!.kosmoPath).toMatch(/properties\/HR2\/forms\/vxp_payloadPath$/);

    const onModbus = findings((aid) => {
      formsOf(aid, 0).push({ idShort: 'vxp_payloadPath', value: 'data[0]', modelType: 'Property' });
    }, 'modbus+tcp://10.0.0.5:502/1');
    expect(onModbus).toHaveLength(1);
    expect(onModbus[0]!.message).toContain('MQTT 연결이 아닌 곳');
  });
});
