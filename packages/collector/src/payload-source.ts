/**
 * Read sources with a value path (2.13.0) — how the collector asks a reader for one value inside an MQTT message.
 * The path itself (grammar, following it, types) is `@aas/core` payload-path.ts; this file only joins it to an address.
 */
import { PAYLOAD_PATH_FIELD, typedPayloadValue } from '@aas/core';
import type { AidProperty, AidProtocol } from './aid.js';

/** Marks the value path inside a read source: `<topic>#payload=<path>` (2.13.0). An MQTT topic name cannot hold `#` */
export const PAYLOAD_SOURCE_MARK = '#payload=';

/** A read source for an address and an optional value path — the address itself when there is no path */
export function payloadSource(href: string, path: string | undefined): string {
  return path === undefined || path.trim() === '' ? href : `${href}${PAYLOAD_SOURCE_MARK}${path.trim()}`;
}

/** The address and the value path a read source carries (the reverse of `payloadSource`) */
export function splitPayloadSource(source: string): { href: string; path?: string } {
  const at = source.indexOf(PAYLOAD_SOURCE_MARK);
  return at < 0 ? { href: source } : { href: source.slice(0, at), path: source.slice(at + PAYLOAD_SOURCE_MARK.length) };
}

/**
 * What a reader is asked to read for one property (2.13.0). For MQTT with a value path (`vxp_payloadPath`) the topic and
 * the path together — so several properties can take different values from one topic — otherwise the address as it is.
 * Other protocols never carry a path: an OPC UA NodeId or a PLC address goes to its reader unchanged.
 */
export function readSourceOf(protocol: AidProtocol | string, property: Pick<AidProperty, 'href' | 'formFields'>): string {
  const href = property.href ?? '';
  return protocol === 'MQTT' ? payloadSource(href, property.formFields[PAYLOAD_PATH_FIELD]) : href;
}

/**
 * A read value in the shape one property asks for (2.13.0). Only a value picked by an MQTT value path is typed — a number
 * in text becomes a number for an integer or float property — because several properties of different types can ask
 * for the same topic and path. Everything else is returned unchanged, exactly as before 2.13.0.
 */
export function propertyValue(protocol: AidProtocol | string, property: Pick<AidProperty, 'formFields' | 'type'>, value: unknown): unknown {
  if (protocol !== 'MQTT' || !property.formFields[PAYLOAD_PATH_FIELD]?.trim()) return value;
  return typedPayloadValue(value, property.type);
}
