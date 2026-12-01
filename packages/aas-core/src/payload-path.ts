/**
 * Picking one value out of a message body — the AID form field `vxp_payloadPath` (2.13.0).
 *
 * Why: a gateway often sends several readings in one JSON message (a Teltonika "Data to Server" message carries the
 *    Modbus registers it read as one `data` field). Until 2.13.0 an MQTT body was a number only when it was a number,
 *    a boolean or `{"value": n}`; anything else went in as text and an integer or float tag refused it. A path lets
 *    one topic feed several tags without a converter script on a PC.
 * Why an extension field: AID 1.1 (IDTA-02017) has no form term that selects a value inside a payload. `key` names a
 *    property whose idShort cannot carry the payload's own name, and `items` · `properties` describe a payload's shape
 *    but cannot say "the last record of a batch" or "the third number of a text field". The W3C WoT MQTT binding's form
 *    terms are `mqv:retain` · `mqv:controlPacket` · `mqv:qos` · `mqv:topic` · `mqv:filter` — none of them either. So the
 *    path is our own form field, beside `vxp_pollingTime`. A reader that does not know it subscribes to the same
 *    topic (`href`) and simply reads the whole body, as before.
 *
 * Grammar (a small, fixed subset of JSONPath — nothing is evaluated):
 *   path     = [ "$" ] segment *( segment )         the first name may go without a dot: `data[0]` = `$.data[0]`
 *   segment  = "." name | "[" index "]" | "[" quoted "]"
 *   name     = 1*( any character except . [ ] ' " and white space )
 *   index    = [ "-" ] 1*DIGIT                       -1 is the last element, -2 the one before it
 *   quoted   = "'" text "'" | '"' text '"'           a member name with dots or spaces
 *
 * Following a path:
 * - The body is JSON when it parses as JSON, otherwise text.
 * - A text value met on the way is read as JSON when it parses as an array or object (gateways often put a JSON array
 *   in a text field: `"data": "[12,34]"`); otherwise an index splits it into its numbers or words at white space,
 *   commas and semicolons (`"data": "12 34 56"`).
 * - A step that finds nothing, or a value that is null, is "no value" — never 0 and never an empty string.
 */
import { fill, tr } from './i18n/index.js';

/** The form field that carries the path */
export const PAYLOAD_PATH_FIELD = 'vxp_payloadPath';

export type PayloadPathSegment = { key: string } | { index: number };

const MAX_LENGTH = 256;
const MAX_SEGMENTS = 32;
const NAME = /^[^.[\]'"\s]+/;

/** Reads a path into its steps, or throws with the reason (the builder, the linter and the reader use the same grammar) */
export function parsePayloadPath(path: string): PayloadPathSegment[] {
  const text = path.trim();
  if (text === '' || text === '$') throw new Error(tr('값 경로가 비었습니다.'));
  if (text.length > MAX_LENGTH) throw new Error(fill(tr('값 경로가 너무 깁니다({0}자 넘음).'), { 0: MAX_LENGTH }));
  const out: PayloadPathSegment[] = [];
  let rest = text.startsWith('$') ? text.slice(1) : text;
  const wrong = (): Error => new Error(fill(tr('값 경로를 읽지 못했습니다: {0} — 예: data[0] · data.hr1 · [-1].data[0]'), { 0: path }));
  // `data[0]` is read as `$.data[0]` — only the very first name, and only without `$`, may go without its dot
  let bare = !text.startsWith('$');
  while (rest !== '') {
    if (rest.startsWith('.') || (bare && !rest.startsWith('['))) {
      const body = rest.startsWith('.') ? rest.slice(1) : rest;
      const name = NAME.exec(body);
      if (!name) throw wrong();
      out.push({ key: name[0] });
      rest = body.slice(name[0].length);
    } else if (rest.startsWith('[')) {
      const index = /^\[\s*(-?\d+)\s*\]/.exec(rest);
      const quoted = /^\[\s*(?:'([^']*)'|"([^"]*)")\s*\]/.exec(rest);
      if (index) {
        const value = Number(index[1]);
        if (!Number.isSafeInteger(value)) throw wrong();
        out.push({ index: value });
        rest = rest.slice(index[0].length);
      } else if (quoted) {
        const key = quoted[1] ?? quoted[2] ?? '';
        if (key === '') throw wrong();
        out.push({ key });
        rest = rest.slice(quoted[0].length);
      } else {
        throw wrong();
      }
    } else {
      throw wrong();
    }
    bare = false;
    if (out.length > MAX_SEGMENTS) throw new Error(fill(tr('값 경로의 단계가 너무 많습니다({0}단계 넘음).'), { 0: MAX_SEGMENTS }));
  }
  return out;
}

/** The path as text for messages — the canonical form of the steps */
export function formatPayloadPath(segments: readonly PayloadPathSegment[]): string {
  return segments
    .map((segment, i) => {
      if ('index' in segment) return `[${segment.index}]`;
      if (NAME.exec(segment.key)?.[0] === segment.key) return i === 0 ? segment.key : `.${segment.key}`;
      return `["${segment.key}"]`;
    })
    .join('');
}

export type PayloadPick = { found: true; value: unknown } | { found: false; reason: string };

function parsedText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** One text value met on the way, made steppable: a JSON array or object inside it, else (for an index) its words */
function opened(text: string, next: PayloadPathSegment): unknown {
  const trimmed = text.trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const inner = parsedText(trimmed);
    if (inner !== null && typeof inner === 'object') return inner;
  }
  if ('index' in next) return trimmed.split(/[\s,;]+/).filter((word) => word !== '');
  return text;
}

/** Follows the path through a message body (text) — the value, or why there is none */
export function pickPayload(body: string, segments: readonly PayloadPathSegment[]): PayloadPick {
  let current: unknown = parsedText(body);
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    if (typeof current === 'string') current = opened(current, segment);
    const missing = (): PayloadPick => ({
      found: false,
      reason: fill(tr('값 없음 — 받은 본문에 {0} 이(가) 없습니다(경로 {1}).'), { 0: formatPayloadPath(segments.slice(0, i + 1)), 1: formatPayloadPath(segments) }),
    });
    if ('index' in segment) {
      if (!Array.isArray(current)) return missing();
      const at = segment.index < 0 ? current.length + segment.index : segment.index;
      if (at < 0 || at >= current.length) return missing();
      current = current[at];
    } else {
      if (current === null || typeof current !== 'object' || Array.isArray(current) || !Object.prototype.hasOwnProperty.call(current, segment.key)) return missing();
      current = (current as Record<string, unknown>)[segment.key];
    }
  }
  if (current === null || current === undefined) {
    return { found: false, reason: fill(tr('값 없음 — 경로 {0} 의 값이 비어 있습니다(null).'), { 0: formatPayloadPath(segments) }) };
  }
  return { found: true, value: current };
}

const INTEGER_TEXT = /^[+-]?\d+$/;
const NUMBER_TEXT = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/**
 * A picked value in the shape the tag's type asks for. Numbers and booleans stay as they are. Text that is a number
 * becomes a number only when the tag is `integer` (whole numbers only) or `float` (also WoT `number` · `double`) —
 * `"12.5"` for an integer tag stays text, so the server says the type does not match rather than storing 12 or 13.
 * An array or object goes on as its JSON text.
 */
export function typedPayloadValue(value: unknown, type: string | undefined): unknown {
  if (typeof value === 'string') {
    const text = value.trim();
    const kind = (type ?? '').toLowerCase();
    if (kind === 'integer' && INTEGER_TEXT.test(text)) return Number(text);
    if ((kind === 'float' || kind === 'number' || kind === 'double') && NUMBER_TEXT.test(text)) return Number(text);
    return value;
  }
  if (value !== null && typeof value === 'object') return JSON.stringify(value);
  return value;
}
