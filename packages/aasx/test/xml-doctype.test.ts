/**
 * A document type declaration is refused (2.15.0) — AAS XML has no use for it, and its entities are the only way a
 * file defines text that expands while parsing. Standard escapes keep working without one.
 */
import { AasxReadError, AasxXmlError, parseEnvironmentXml, readAasx } from '@aas/aasx';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const xmlAasx = new Uint8Array(readFileSync('tests/fixtures/01-roll-forming-machine-xml.aasx'));
const NS = 'https://admin-shell.io/aas/3/0';

/** The XML fixture with `edit` applied to every part whose name matches */
function rewritten(match: RegExp, edit: (text: string) => string): Uint8Array {
  const files = unzipSync(xmlAasx);
  let hit = 0;
  for (const name of Object.keys(files)) {
    if (!match.test(name)) continue;
    files[name] = strToU8(edit(strFromU8(files[name]!)));
    hit += 1;
  }
  expect(hit).toBeGreaterThan(0);
  return zipSync(files);
}

const withDoctype = (text: string): string =>
  text.replace(/^(<\?xml[^>]*\?>)?/, (declaration) => `${declaration}<!DOCTYPE environment [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;">]>`);

describe('XML with a DOCTYPE', () => {
  it('the environment part is refused as a read error (400), not parsed', () => {
    expect(() => readAasx(rewritten(/^aasx\/data\.xml$/, withDoctype))).toThrow(AasxReadError);
  });

  it('a relationships part is refused too', () => {
    expect(() => readAasx(rewritten(/\.rels$/i, withDoctype))).toThrow(AasxReadError);
  });

  it('parseEnvironmentXml refuses it directly', () => {
    expect(() => parseEnvironmentXml(withDoctype(`<environment xmlns="${NS}"></environment>`))).toThrow(AasxXmlError);
  });

  it('the unchanged fixture still reads, and standard escapes still decode', () => {
    expect(readAasx(xmlAasx).environment.submodels).toHaveLength(7);
    const environment = parseEnvironmentXml(
      `<environment xmlns="${NS}"><submodels><submodel><id>urn:x?a=1&amp;b=&lt;2&gt;</id><idShort>S</idShort></submodel></submodels></environment>`,
    );
    expect(environment.submodels?.[0]?.id).toBe('urn:x?a=1&b=<2>');
  });
});
