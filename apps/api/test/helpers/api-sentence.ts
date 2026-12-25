import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The API's own English sentence for a message key, so a wording change does not silently pass. */
export function apiSentence(file: string, path: readonly string[]): string {
  const catalog = JSON.parse(readFileSync(join(__dirname, `../../src/i18n/en/${file}.json`), 'utf8')) as unknown;
  const sentence = path.reduce<unknown>(
    (node, segment) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[segment] : undefined),
    catalog,
  );
  if (typeof sentence !== 'string') throw new Error(`${file}: ${path.join('.')} is not a sentence`);
  return sentence;
}
