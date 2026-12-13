import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_DESCRIPTION_LENGTH = 200;
const NUL = String.fromCharCode(0);

/** Read and normalize the optional machine-profile description without affecting capability probing on bad files. */
export async function readProfileDescription(naxHome: string, name: string): Promise<string | undefined> {
  try {
    const contents = await readFile(join(naxHome, 'profiles', `${name}.json`), 'utf8');
    const profile: unknown = JSON.parse(contents);
    if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) return undefined;
    const description: unknown = (profile as Record<string, unknown>)['description'];
    if (typeof description !== 'string') return undefined;

    // B2: the API stores this in a jsonb column, which refuses `\u0000`; one replaces it with a space here so the
    // report it sends is always storable (the API refuses any that still slips in).
    let normalized = description.toWellFormed().replaceAll(NUL, ' ').replace(/\s+/gu, ' ').trim();
    if (normalized.length === 0) return undefined;
    if (normalized.length > MAX_DESCRIPTION_LENGTH) {
      let end = MAX_DESCRIPTION_LENGTH;
      const last = normalized.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end -= 1;
      normalized = normalized.slice(0, end).trimEnd();
    }
    return normalized.length === 0 ? undefined : normalized;
  } catch {
    return undefined;
  }
}
