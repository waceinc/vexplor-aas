/**
 * Value path (`vxp_payloadPath`, 2.13.0) — grammar, following a path through a message body, and typing the result.
 *
 * The three body shapes below are what a Teltonika "Data to Server" message is expected to look like (one record with a
 * text `data`, one object with an array `data`, a batch of records). The real shape has not been seen on a device yet —
 * the point is that each of them can be addressed, and that a broken body gives "no value", never a made-up one.
 */
import { describe, expect, it } from 'vitest';
import { formatPayloadPath, parsePayloadPath, pickPayload, typedPayloadValue } from '../src/index.js';

const pick = (body: string, path: string): unknown => {
  const picked = pickPayload(body, parsePayloadPath(path));
  return picked.found ? picked.value : `MISSING: ${picked.reason}`;
};

/** Shape A — an array with one record whose `data` is text */
const SHAPE_A_TEXT_ARRAY = '[{"TS":"1764660000","ID":"1","data":"[101,202,303,404,505]"}]';
const SHAPE_A_TEXT_WORDS = '[{"TS":"1764660000","ID":"1","data":"101 202 303 404 505"}]';
/** Shape B — one object whose `data` is an array */
const SHAPE_B = '{"ts":1764660000,"data":[101,202,303,404,505]}';
/** Shape C — a batch of records; the last one is the newest */
const SHAPE_C = '[{"ts":1,"data":[1,2,3,4,5]},{"ts":2,"data":[11,12,13,14,15]},{"ts":3,"data":[101,202,303,404,505]}]';

describe('value path grammar', () => {
  it('reads names, indexes, the last element and quoted names', () => {
    expect(parsePayloadPath('data[0]')).toEqual([{ key: 'data' }, { index: 0 }]);
    expect(parsePayloadPath('$.data.hr1')).toEqual([{ key: 'data' }, { key: 'hr1' }]);
    expect(parsePayloadPath('[-1].data[4]')).toEqual([{ index: -1 }, { key: 'data' }, { index: 4 }]);
    expect(parsePayloadPath('$[-1]')).toEqual([{ index: -1 }]);
    expect(parsePayloadPath(`values["temp.c"]['a b']`)).toEqual([{ key: 'values' }, { key: 'temp.c' }, { key: 'a b' }]);
    expect(parsePayloadPath('  data[ 2 ] ')).toEqual([{ key: 'data' }, { index: 2 }]);
  });

  it('refuses what it cannot read — empty, unclosed, two dots, a space in a bare name, $ glued to a name', () => {
    for (const wrong of ['', '$', 'data[', 'data..x', 'data x', '$data', 'data[1.5]', "data['']", 'data]']) {
      expect(() => parsePayloadPath(wrong), wrong).toThrow();
    }
    expect(() => parsePayloadPath('a'.repeat(300))).toThrow(/256/);
    expect(() => parsePayloadPath(Array.from({ length: 40 }, () => '[0]').join(''))).toThrow(/32/);
  });

  it('formats steps back to text', () => {
    expect(formatPayloadPath(parsePayloadPath('$.data[0]'))).toBe('data[0]');
    expect(formatPayloadPath(parsePayloadPath(`[-1]["a.b"].c`))).toBe('[-1]["a.b"].c');
  });
});

describe('following a path — the expected Teltonika shapes', () => {
  it('shape A — a record whose data is a JSON array in text, or numbers in text', () => {
    expect([0, 1, 2, 3, 4].map((i) => pick(SHAPE_A_TEXT_ARRAY, `[0].data[${i}]`))).toEqual([101, 202, 303, 404, 505]);
    expect([0, 1, 2, 3, 4].map((i) => pick(SHAPE_A_TEXT_WORDS, `[-1].data[${i}]`))).toEqual(['101', '202', '303', '404', '505']);
    expect(pick(SHAPE_A_TEXT_WORDS, '[0].TS')).toBe('1764660000');
  });

  it('shape B — an object whose data is an array', () => {
    expect([0, 1, 2, 3, 4].map((i) => pick(SHAPE_B, `data[${i}]`))).toEqual([101, 202, 303, 404, 505]);
    expect(pick(SHAPE_B, 'data[-1]')).toBe(505);
  });

  it('shape C — a batch: [-1] is the newest record, [0] the oldest', () => {
    expect([0, 1, 2, 3, 4].map((i) => pick(SHAPE_C, `[-1].data[${i}]`))).toEqual([101, 202, 303, 404, 505]);
    expect(pick(SHAPE_C, '[0].data[0]')).toBe(1);
    expect(pick(SHAPE_C, '[-2].ts')).toBe(2);
  });

  it('a plain-text body can be indexed too, and a named member read', () => {
    expect(pick('7, 8;9', '[2]')).toBe('9');
    expect(pick('{"data":{"hr1":12.5,"hr2":true}}', 'data.hr1')).toBe(12.5);
    expect(pick('{"data":{"hr1":12.5,"hr2":true}}', 'data.hr2')).toBe(true);
  });
});

describe('no value is never made up', () => {
  it('an index past the end, a missing member or a wrong kind of step is "no value"', () => {
    expect(pick(SHAPE_B, 'data[5]')).toMatch(/^MISSING: 값 없음.*data\[5\]/);
    expect(pick(SHAPE_B, 'values[0]')).toMatch(/^MISSING: 값 없음.*values/);
    expect(pick(SHAPE_B, '[0]')).toMatch(/^MISSING/); // an object has no index
    expect(pick(SHAPE_C, 'data[0]')).toMatch(/^MISSING/); // a batch has no member "data"
    expect(pick(SHAPE_B, 'data[-6]')).toMatch(/^MISSING/);
  });

  it('broken bodies — truncated JSON, empty, garbage, null', () => {
    expect(pick('{"data":[101,202', 'data[0]')).toMatch(/^MISSING/);
    expect(pick('', 'data[0]')).toMatch(/^MISSING/);
    expect(pick('<html>error</html>', 'data[0]')).toMatch(/^MISSING/);
    expect(pick('{"data":[null,1]}', 'data[0]')).toMatch(/^MISSING: 값 없음.*null/);
    expect(pick('{"data":"[1,2"}', 'data[0]')).toBe('[1'); // text that is not JSON is split into words — typing then refuses "[1"
    expect(typedPayloadValue('[1', 'integer')).toBe('[1');
  });

  it('the "no value" reason names the path and the step that found nothing', () => {
    const picked = pickPayload(SHAPE_C, parsePayloadPath('[-1].data[9]'));
    expect(picked).toEqual({ found: false, reason: '값 없음 — 받은 본문에 [-1].data[9] 이(가) 없습니다(경로 [-1].data[9]).' });
    const early = pickPayload(SHAPE_B, parsePayloadPath('meta.ts'));
    expect(early.found === false && early.reason).toContain('meta 이(가) 없습니다(경로 meta.ts)');
  });
});

describe('typing a picked value', () => {
  it('numbers and booleans stay as they are', () => {
    expect(typedPayloadValue(12, 'string')).toBe(12);
    expect(typedPayloadValue(false, 'integer')).toBe(false);
  });
  it('a number in text becomes a number only for integer and float tags', () => {
    expect(typedPayloadValue('12', 'integer')).toBe(12);
    expect(typedPayloadValue(' -7 ', 'integer')).toBe(-7);
    expect(typedPayloadValue('12.5', 'float')).toBe(12.5);
    expect(typedPayloadValue('1e3', 'float')).toBe(1000);
    expect(typedPayloadValue('12.5', 'integer')).toBe('12.5'); // not rounded — the server reports the type mismatch
    expect(typedPayloadValue('12', 'string')).toBe('12');
    expect(typedPayloadValue('12', undefined)).toBe('12');
    expect(typedPayloadValue('12abc', 'float')).toBe('12abc');
    expect(typedPayloadValue('', 'integer')).toBe('');
  });
  it('an array or object goes on as JSON text', () => {
    expect(typedPayloadValue([1, 2], 'string')).toBe('[1,2]');
    expect(typedPayloadValue({ a: 1 }, 'integer')).toBe('{"a":1}');
  });
});
