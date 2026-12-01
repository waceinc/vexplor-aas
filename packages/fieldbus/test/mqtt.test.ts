/**
 * MQTT — connects to a test broker, subscribes, and reads the last received value via the collector.
 */
import { collectOnce, type AidInterface, type ValueSample } from '@aas/collector';
import { afterEach, describe, expect, it } from 'vitest';
import { MqttReader, MqttTestBroker, payloadValue, topicOf } from '../src/index.js';

const descriptorFor = (port: number, auth = ''): AidInterface => ({
  name: 'InterfaceTemplateForMQTT',
  protocol: 'MQTT',
  base: `mqtt://${auth}127.0.0.1:${port}`,
  properties: [
    { name: 'Temperature', href: 'plant/m1/temp', observable: true, formFields: { mqv_controlPacket: 'subscribe' } },
    { name: 'Status', href: '/plant/m1/status', observable: true, formFields: {} },
    { name: 'Pressure', href: 'plant/m1/pressure', observable: true, formFields: {} },
  ],
});

describe('MQTT address · payload', () => {
  it('topic is the href as is (one leading / stripped); for an absolute address, the path', () => {
    expect(topicOf('plant/m1/temp')).toBe('plant/m1/temp');
    expect(topicOf('/plant/m1/temp')).toBe('plant/m1/temp');
    expect(topicOf('mqtt://broker:1883/plant/m1/temp')).toBe('plant/m1/temp');
  });
  it('payload — number · boolean · {"value": …} · text', () => {
    expect(payloadValue(Buffer.from('12.5'))).toBe(12.5);
    expect(payloadValue(Buffer.from('true'))).toBe(true);
    expect(payloadValue(Buffer.from('{"value":"RUN","ts":1}'))).toBe('RUN');
    expect(payloadValue(Buffer.from('가동'))).toBe('가동');
  });
});

describe('MQTT collection — test broker', () => {
  let broker: MqttTestBroker | undefined;
  let reader: MqttReader | undefined;
  afterEach(async () => {
    await reader?.close();
    await broker?.close();
  });

  it('reads retained messages and new values; a topic with nothing yet is waiting for a value, not a failure', async () => {
    broker = new MqttTestBroker();
    const port = await broker.listen();
    broker.publish('plant/m1/temp', '21.5', true); // value retained before connecting
    const descriptor = descriptorFor(port);
    reader = await MqttReader.connect(descriptor, { settleMs: 200 });
    broker.publish('plant/m1/status', '{"value":"RUN"}');
    const samples: ValueSample[] = [];
    const sink = { append: async (batch: readonly ValueSample[]) => void samples.push(...batch) };
    const report = await collectOnce(descriptor, reader, sink, { packageId: 'p1' });
    expect(Object.fromEntries(samples.map((s) => [s.propertyName, s.valueNumber ?? s.valueText]))).toEqual({ Temperature: 21.5, Status: 'RUN' });
    expect(report.pending?.map((p) => p.propertyName)).toEqual(['Pressure']);
    expect(report.failures).toEqual([]);

    // When the value changes, the next collection reads the new value
    broker.publish('plant/m1/temp', '22');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await reader.read(['plant/m1/temp']))[0]!.value).toBe(22);
  });

  it('reports the reason the broker rejected a wrong username/password', async () => {
    broker = new MqttTestBroker({ username: 'aas', password: 'secret' });
    const port = await broker.listen();
    await expect(MqttReader.connect(descriptorFor(port, 'aas:wrong@'), { timeoutMs: 1000 })).rejects.toThrow(/거절.*4/);
    reader = await MqttReader.connect(descriptorFor(port, 'aas:secret@'), { settleMs: 50 });
    expect((await reader.read(['plant/m1/temp']))[0]!.pending).toBe(true);
  });

  it('logs in with a user given apart from the address — the password never has to live in the AAS (2.8.0)', async () => {
    broker = new MqttTestBroker({ username: 'aas', password: 'p@ss:/word' });
    const port = await broker.listen();
    broker.publish('plant/m1/temp', '30.5', true);
    await expect(MqttReader.connect(descriptorFor(port), { timeoutMs: 1000 })).rejects.toThrow(/거절.*4/);
    reader = await MqttReader.connect(descriptorFor(port), { settleMs: 100, user: { userName: 'aas', password: 'p@ss:/word' } });
    expect((await reader.read(['plant/m1/temp']))[0]!.value).toBe(30.5);
  });
});

/**
 * Value path (2.13.0) — one gateway topic carrying a JSON message feeds five integer tags. The shapes are the expected
 * Teltonika "Data to Server" ones (payload-path.test.ts); the real shape is still to be seen on a device.
 */
describe('MQTT value path — one JSON topic, five numeric tags (2.13.0)', () => {
  let broker: MqttTestBroker | undefined;
  let reader: MqttReader | undefined;
  afterEach(async () => {
    await reader?.close();
    await broker?.close();
  });

  const TOPIC = 'wace/trb246/modbus';
  const gateway = (port: number, path: (i: number) => string): AidInterface => ({
    name: 'InterfaceTemplateForMQTT',
    protocol: 'MQTT',
    base: `mqtt://127.0.0.1:${port}`,
    properties: [
      ...[1, 2, 3, 4, 5].map((n) => ({ name: `HR${n}`, href: TOPIC, type: 'integer', observable: true, formFields: { vxp_payloadPath: path(n - 1) } })),
      // The whole body, as before — a property without a path is read exactly as in 2.12
      { name: 'RawJson', href: TOPIC, type: 'string', observable: true, formFields: {} },
    ],
  });
  const collect = async (descriptor: AidInterface): Promise<{ values: Record<string, unknown>; failures: string[]; samples: ValueSample[] }> => {
    const samples: ValueSample[] = [];
    const report = await collectOnce(descriptor, reader!, { append: async (batch) => void samples.push(...batch) }, { packageId: 'p1' });
    return {
      values: Object.fromEntries(samples.filter((s) => s.error === undefined).map((s) => [s.propertyName, s.valueNumber ?? s.valueText])),
      failures: report.failures.map((f) => `${f.propertyName}: ${f.reason}`),
      samples,
    };
  };

  for (const [shape, body, path] of [
    ['an array with a text data field', '[{"TS":"1764660000","ID":"1","data":"101 202 303 404 505"}]', (i: number) => `[-1].data[${i}]`],
    ['an object with an array data field', '{"ts":1764660000,"data":[101,202,303,404,505]}', (i: number) => `data[${i}]`],
    ['a batch of records — the newest is last', '[{"data":[1,2,3,4,5]},{"data":[101,202,303,404,505]}]', (i: number) => `[-1].data[${i}]`],
  ] as const) {
    it(`${shape}: five numbers from one message, the whole body still readable`, async () => {
      broker = new MqttTestBroker();
      const port = await broker.listen();
      broker.publish(TOPIC, body, true);
      const descriptor = gateway(port, path);
      reader = await MqttReader.connect(descriptor, { settleMs: 200 });
      const { values, failures, samples } = await collect(descriptor);
      expect(failures).toEqual([]);
      expect(values).toEqual({ HR1: 101, HR2: 202, HR3: 303, HR4: 404, HR5: 505, RawJson: body });
      // Each sample names the path it came from, so a stored value traces back to its place in the message
      expect(samples.find((s) => s.propertyName === 'HR2')?.source).toBe(`${TOPIC}#payload=${path(1)}`);
      expect(samples.find((s) => s.propertyName === 'RawJson')?.source).toBe(TOPIC);
      await reader.close();
      reader = undefined;
    });
  }

  it('a new message moves every tag; a broken one gives "no value" with the reason, never an old or made-up value', async () => {
    broker = new MqttTestBroker();
    const port = await broker.listen();
    const descriptor = gateway(port, (i) => `data[${i}]`);
    reader = await MqttReader.connect(descriptor, { settleMs: 100 });
    expect((await collect(descriptor)).failures).toEqual([]); // nothing yet: waiting, not failing

    broker.publish(TOPIC, '{"data":[1,2,3,4,5]}');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await collect(descriptor)).values).toMatchObject({ HR1: 1, HR5: 5 });

    broker.publish(TOPIC, '{"data":[7,8]}'); // fewer registers than tags
    await new Promise((resolve) => setTimeout(resolve, 100));
    const short = await collect(descriptor);
    expect(short.values).toMatchObject({ HR1: 7, HR2: 8 });
    expect(short.values).not.toHaveProperty('HR3');
    expect(short.failures).toEqual(['HR3: 값 없음 — 받은 본문에 data[2] 이(가) 없습니다(경로 data[2]).', 'HR4: 값 없음 — 받은 본문에 data[3] 이(가) 없습니다(경로 data[3]).', 'HR5: 값 없음 — 받은 본문에 data[4] 이(가) 없습니다(경로 data[4]).']);
    // The failed tags are stored with their reason and no value (as every read failure since 2.8.0)
    expect(short.samples.filter((s) => s.error !== undefined).every((s) => s.valueNumber === undefined && s.valueText === undefined)).toBe(true);

    broker.publish(TOPIC, '{"data":[1,2'); // truncated
    await new Promise((resolve) => setTimeout(resolve, 100));
    const broken = await collect(descriptor);
    expect(broken.failures).toHaveLength(5);
    expect(broken.values).toEqual({ RawJson: '{"data":[1,2' });
  });

  it('a number in text is a number only for integer and float tags; "12.5" for an integer tag stays text', async () => {
    broker = new MqttTestBroker();
    const port = await broker.listen();
    broker.publish(TOPIC, '{"data":"12 12.5 x"}', true);
    const descriptor: AidInterface = {
      name: 'InterfaceTemplateForMQTT',
      protocol: 'MQTT',
      base: `mqtt://127.0.0.1:${port}`,
      properties: [
        { name: 'Count', href: TOPIC, type: 'integer', observable: true, formFields: { vxp_payloadPath: 'data[0]' } },
        { name: 'Temp', href: TOPIC, type: 'float', observable: true, formFields: { vxp_payloadPath: 'data[1]' } },
        { name: 'TempAsInteger', href: TOPIC, type: 'integer', observable: true, formFields: { vxp_payloadPath: 'data[1]' } },
        { name: 'Label', href: TOPIC, type: 'string', observable: true, formFields: { vxp_payloadPath: 'data[2]' } },
        { name: 'CountAsText', href: TOPIC, type: 'string', observable: true, formFields: { vxp_payloadPath: ' data[0] ' } },
      ],
    };
    reader = await MqttReader.connect(descriptor, { settleMs: 200 });
    const results = await reader.read(descriptor.properties.map((p) => `${TOPIC}#payload=${p.formFields['vxp_payloadPath']!.trim()}`));
    // The reader returns what the body holds; typing is per property (several types may ask for one topic and path)
    expect(results.map((r) => r.value)).toEqual(['12', '12.5', '12.5', 'x', '12']);
    const { samples } = await collect(descriptor);
    // A typed number is stored as a number only; text keeps its text (the time series may still index a numeric text)
    expect(Object.fromEntries(samples.map((s) => [s.propertyName, [s.valueNumber, s.valueText]]))).toEqual({
      Count: [12, undefined],
      Temp: [12.5, undefined],
      TempAsInteger: [12.5, '12.5'],
      Label: [undefined, 'x'],
      CountAsText: [12, '12'],
    });
  });
});
