/**
 * MQTT value path (`vxp_payloadPath`, 2.13.0) in the AID — written by "Create collection link", read back by parseAid,
 * refused when it cannot be read or is put on another protocol, and turned into the read source the reader gets.
 */
import {
  aidConceptDescriptions,
  AidBuildError,
  buildAidSubmodel,
  collectOnce,
  parseAid,
  payloadSource,
  propertyValue,
  readSourceOf,
  splitPayloadSource,
  type AidBuildInput,
  type AidInterface,
  type ProtocolReader,
  type ValueSample,
} from '@aas/collector';
import { describe, expect, it } from 'vitest';

const base = { assetName: 'Gateway', iriBase: 'https://www.smart-factory.kr/ids' };
const mqtt = (paths: (string | undefined)[]): AidBuildInput => ({
  ...base,
  endpoint: 'mqtt://10.0.0.9:1883',
  tags: paths.map((path, i) => ({
    name: `HR${i + 1}`,
    href: 'wace/trb246/modbus',
    type: 'integer',
    form: { mqv_controlPacket: 'subscribe', ...(path !== undefined ? { vxp_payloadPath: path } : {}) },
  })),
});

describe('value path in the AID', () => {
  it('is written on the form, read back unchanged, and gets its concept description', () => {
    const input = mqtt(['data[0]', '[-1].data[1]', undefined]);
    const iface = parseAid({ submodels: [buildAidSubmodel(input)] } as never)[0]!;
    expect(iface.properties.map((p) => p.formFields['vxp_payloadPath'])).toEqual(['data[0]', '[-1].data[1]', undefined]);
    expect(iface.properties.every((p) => p.href === 'wace/trb246/modbus')).toBe(true);
    const cd = aidConceptDescriptions(input).find((c) => c['idShort'] === 'vxp_payloadPath');
    expect(JSON.stringify(cd)).toContain('urn:vexplor:aid:payloadPath');
    expect(aidConceptDescriptions(mqtt([undefined])).some((c) => c['idShort'] === 'vxp_payloadPath')).toBe(false);
  });

  it('is refused when it cannot be read, or on a protocol other than MQTT', () => {
    expect(() => buildAidSubmodel(mqtt(['data[']))).toThrow(/HR1의 값 경로/);
    expect(() => buildAidSubmodel(mqtt(['data..x']))).toThrow(AidBuildError);
    expect(() =>
      buildAidSubmodel({ ...base, endpoint: 'modbus+tcp://h/1', tags: [{ name: 'A', href: '40', form: { vxp_payloadPath: 'data[0]' } }] }),
    ).toThrow(/쓸 수 없는 폼 항목/);
    expect(() =>
      buildAidSubmodel({ ...base, endpoint: 'opc.tcp://h:4840', tags: [{ name: 'A', href: 'ns=1;s=A', form: { vxp_payloadPath: 'data[0]' } }] }),
    ).toThrow(AidBuildError);
  });
});

describe('read source', () => {
  it('MQTT with a path asks for topic#payload=path; without one, or on another protocol, the address as it is', () => {
    expect(readSourceOf('MQTT', { href: 'gw/m', formFields: { vxp_payloadPath: ' data[0] ' } })).toBe('gw/m#payload=data[0]');
    expect(readSourceOf('MQTT', { href: 'gw/m', formFields: {} })).toBe('gw/m');
    expect(readSourceOf('MQTT', { href: 'gw/m', formFields: { vxp_payloadPath: '  ' } })).toBe('gw/m');
    expect(readSourceOf('OPCUA', { href: 'ns=1;s=A', formFields: { vxp_payloadPath: 'data[0]' } })).toBe('ns=1;s=A');
    expect(splitPayloadSource(payloadSource('mqtt://b/gw/m', '[-1].data[0]'))).toEqual({ href: 'mqtt://b/gw/m', path: '[-1].data[0]' });
    expect(splitPayloadSource('gw/m')).toEqual({ href: 'gw/m' });
  });

  it('types a picked value per property, and leaves everything else alone', () => {
    const path = { vxp_payloadPath: 'data[0]' };
    expect(propertyValue('MQTT', { formFields: path, type: 'integer' }, '12')).toBe(12);
    expect(propertyValue('MQTT', { formFields: path, type: 'string' }, '12')).toBe('12');
    expect(propertyValue('MQTT', { formFields: {}, type: 'integer' }, '12')).toBe('12');
    expect(propertyValue('OPCUA', { formFields: path, type: 'integer' }, '12')).toBe('12');
  });

  it('collectOnce reads a shared source once and gives the result to every property that asked for it', async () => {
    const descriptor: AidInterface = {
      name: 'InterfaceTemplateForMQTT',
      protocol: 'MQTT',
      base: 'mqtt://b',
      properties: [
        { name: 'Count', href: 't', type: 'integer', observable: true, formFields: { vxp_payloadPath: 'data[0]' } },
        { name: 'CountText', href: 't', type: 'string', observable: true, formFields: { vxp_payloadPath: 'data[0]' } },
        { name: 'Second', href: 't', type: 'integer', observable: true, formFields: { vxp_payloadPath: 'data[1]' } },
      ],
    };
    const asked: string[][] = [];
    const reader: ProtocolReader = {
      base: 'mqtt://b',
      read: async (sources) => {
        asked.push([...sources]);
        return sources.map((source) => ({ source, value: source.endsWith('[0]') ? '7' : '8', quality: 'Good' }));
      },
      close: async () => undefined,
    };
    const samples: ValueSample[] = [];
    await collectOnce(descriptor, reader, { append: async (batch) => void samples.push(...batch) }, { packageId: 'p' });
    expect(asked).toEqual([['t#payload=data[0]', 't#payload=data[1]']]);
    expect(samples.map((s) => [s.propertyName, s.valueNumber, s.valueText])).toEqual([
      ['Count', 7, undefined],
      ['CountText', 7, '7'],
      ['Second', 8, undefined],
    ]);
  });
});
