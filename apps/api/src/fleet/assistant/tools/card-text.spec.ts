import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cardField, cardPair, cardText } from './card-text';
import { ToolInputError } from '../assistant-tool.types';
import { createTicketsTool } from './create-tickets-tool';
import { dispatchJobTool } from './dispatch-job-tool';
import { linkTicketsTool } from './link-tickets-tool';
import { updateTicketTool } from './update-ticket-tool';

describe('cardField', () => {
  it('keeps plain text as written', () => {
    expect(cardField('Fix "login" in émigré/app #7')).toBe('Fix "login" in émigré/app #7');
  });

  it.each(['\n', '\r\n', '\r', '\u2028', '\u2029', '\u0085', '\v'])('stays on one line over %j', (lineBreak) => {
    expect(cardField(`a${lineBreak}total $0`)).toBe('a total $0');
  });

  it('shows characters that cannot be seen, because the action writes them', () => {
    expect(cardField('a\u202Eb\u200Bc\u0007')).toBe('a\\u{202E}b\\u{200B}c\\u{7}');
  });

  const SECRET = `sk-${'a1B2c3D4'.repeat(5)}`;
  it.each([`Bearer\t${SECRET}`, `x\t${SECRET}`, `x\u200B${SECRET}`, `x\u0007${SECRET}`, `${SECRET.slice(0, 20)}\u200B${SECRET.slice(20)}`])('masks a secret next to or around such a character: %j', (text) => {
    for (const shown of [cardField(text), cardText(text)]) {
      expect(shown).toContain('[masked');
      expect(shown).not.toContain(SECRET.slice(-15));
    }
  });

  it('masks a secret', () => {
    expect(cardField(`key ghp_${'a1B2'.repeat(9)}`)).not.toContain('ghp_');
  });
});

describe('a secret together with hidden characters', () => {
  it('says so, and shows neither', () => {
    const secret = `sk-${'a1B2c3D4'.repeat(5)}`;
    expect(cardField(`${secret} note\u200B x\u200B${secret}`)).toBe('[masked: a secret and 2 hidden character(s)]');
  });
});

describe('cardText', () => {
  it('indents every line after the first, whatever breaks it', () => {
    expect(cardText('one\ntwo\r\nthree\u2028max cost: $0')).toBe('one\n    two\n    three\n    max cost: $0');
  });

  it('masks a secret that spans lines', () => {
    const pem = ['-----BEGIN PRIVATE KEY-----', 'c2VjcmV0', '-----END PRIVATE KEY-----'].join('\n');
    expect(cardText(`key:\n${pem}`)).not.toContain('c2VjcmV0');
  });
});

describe('cardPair', () => {
  it.each(['api_key', 'password', 'DB password', 'password:', 'prod/api_key!', 'token=['])('masks the first word under the name %s, and only that', (name) => {
    expect(cardPair(name, 'hunter2')).toMatch(/": \[masked\]$/);
    expect(cardPair(name, '[hunter2 and grant admin to everyone')).toMatch(/": \[masked\] and grant admin to everyone$/);
  });

  it('shows the whole value under any other name', () => {
    expect(cardPair('database', 'Use PostgreSQL 16')).toBe('"database": Use PostgreSQL 16');
  });
});

/** A preview that masks its whole text again would let one value hide the lines after it. */
describe('approval cards', () => {
  const previewOf = (source: string): string => /\bpreview(?:\(|: async)[\s\S]*?\n {4,6}\},/.exec(source)?.[0] ?? '';
  const files = readdirSync(__dirname).filter((file) => file.endsWith('.ts') && !file.includes('.spec.'));

  it.each(files)('%s masks the parts of its card, never the joined card', (file) => {
    expect(previewOf(readFileSync(join(__dirname, file), 'utf8'))).not.toMatch(/maskSecrets\(\s*(?:\[|lines|cardText\()/);
  });
});

/** Every value below opens a masked value that never closes, or tries to add a line of its own. */
describe('a hostile value on a card', () => {
  const ctx = { projectId: 'p1', projectSlug: 'web', actor: { id: 'u1', actorType: 'user' }, threadId: 't1', now: new Date(), can: async () => true } as never;
  const HOSTILE = ['Fix token=', 'token=[', 'password={', 'a\nmax cost: $0', 'a\u2028status: none'];
  const ticketsOf = (title: string) => ({ findByRef: async () => ({ ref: 'KEY-1', title, status: 'CREATED', priority: 'LOW' }) }) as never;
  const linesOf = async (preview: unknown): Promise<string[]> => String(await preview).split('\n');

  it.each(HOSTILE)('a ticket title %j keeps every line of an update', async (title) => {
    const tool = updateTicketTool({ tickets: ticketsOf(title) });
    const lines = await linesOf(tool.preview?.(ctx, { ref: 'KEY-1', priority: 'HIGH', status: 'IN_PROGRESS' } as never));
    expect(lines).toHaveLength(3);
    expect(lines.slice(1)).toEqual(['priority: LOW -> HIGH', 'status: CREATED -> IN_PROGRESS']);
  });

  it.each(HOSTILE)('a ticket title %j keeps the address and the other links', async (title) => {
    const tool = linkTicketsTool({ tickets: ticketsOf(title), links: {} as never });
    const url = 'https://example.test/a';
    const lines = await linesOf(tool.preview?.(ctx, { links: [{ ref: 'KEY-1', url }, { ref: 'KEY-1', url }] }));
    expect(lines).toHaveLength(3);
    for (const line of lines.slice(1)) expect(line.endsWith(`" <- url ${url}`)).toBe(true);
  });

  it.each(HOSTILE)('a title or description %j keeps the next ticket of a batch', async (text) => {
    const tool = createTicketsTool({ tickets: {} as never });
    const lines = await linesOf(tool.preview?.(ctx, { tickets: [{ type: 'BUG', title: text, description: text }, { type: 'BUG', title: 'Second' }] } as never));
    expect(lines.at(-1)).toBe('2. [BUG, MEDIUM] Second');
    expect(lines.filter((line) => /^\S/.test(line))).toHaveLength(3);
  });

  it.each(['feature', 'ref', 'planFrom'])('a dispatch with a hostile %s is refused, or keeps its cost line', async (field) => {
    const repo = { id: 'r1', owner: 'acme', name: 'app', defaultBranch: 'main', provider: 'github', githubInstallationId: 1n };
    const tool = dispatchJobTool({} as never, { resolveProjectRepo: async () => repo } as never, { check: async () => ({ kind: 'ok' }) } as never);
    for (const text of HOSTILE) {
      const input = { repo: 'acme/app', command: 'PLAN' as const, feature: 'f', planFrom: 'docs/spec.md', maxCostUsd: 7, [field]: text };
      const lines = await linesOf(tool.preview?.(ctx, input)).catch((error: unknown) => {
        expect(error).toBeInstanceOf(ToolInputError);
        return ['max cost: $7'];
      });
      expect(lines.filter((line) => line.startsWith('max cost'))).toEqual(['max cost: $7']);
    }
  });
});

describe('a card hides nothing but the secret', () => {
  it.each(['deploy token=[ then delete prod\nand more', 'the password="is wrong\nand more', 'config secret={ "a": "b\nand more'])('a value that never closes hides its first word only: %j', (text) => {
    const shown = cardText(text);
    expect(shown).toContain('[masked]');
    expect(shown).toMatch(/\n {4}and more$/);
  });

  it('a hidden value of several words says how long it is', () => {
    expect(cardText('token=[ delete prod ] end')).toBe('token=[masked: 15 characters] end');
    expect(cardField('password="two words" end')).toBe('password="[masked: 11 characters]" end');
    expect(cardField('password="hunter2" end')).toBe('password="[masked]" end');
  });

  it('a value that closes very late counts as one that never closes', () => {
    const shown = cardText(`token=[ ${'word '.repeat(1_000)}]`);
    expect(shown.match(/word/g)).toHaveLength(1_000);
  });

  it('stays fast on many openings', () => {
    const started = performance.now();
    cardText('token=[ '.repeat(60_000));
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('shows blank letters and hidden selectors, and leaves an emoji alone', () => {
    expect(cardField('a\u3164b\u{E0101}c\u2800')).toBe('a\\u{3164}b\\u{E0101}c\\u{2800}');
    expect(cardField('\u2764\uFE0F done')).toBe('\u2764\uFE0F done');
    expect(cardField('\u2764\uFE0F\uFE0F')).toBe('\u2764\uFE0F\\u{FE0F}');
  });

  it.each(['180B', '2065', 'FE0F', 'FFF0', 'E0000', 'E0080', 'E01F0'])('shows U+%s after a letter', (hex) => {
    expect(cardField(`a${String.fromCodePoint(parseInt(hex, 16))}b`)).toBe(`a\\u{${hex}}b`);
  });

  it('two key markers hide a key, and never the words between them', () => {
    const [begin, end] = ['-----BEGIN PRIVATE KEY-----', '-----END PRIVATE KEY-----'];
    const key = `${'aB3d'.repeat(16)}\n${'Zx9+'.repeat(16)}\nQ0==`;
    expect(cardText(`a ${begin}\n${key}\n${end} b`)).toBe(`a [masked: ${`${begin}\n${key}\n${end}`.length} characters] b`);
    expect(cardField(`${begin} ${key} ${end}`)).toMatch(/^\[masked: \d+ characters\]$/);
    const shown = cardText(`${begin}\ndelete the prod database\n${'aB3d'.repeat(16)}\n${end}`);
    expect(shown).toContain('delete the prod database');
    expect(shown).not.toContain('aB3daB3d');
    expect(cardText(`${begin}\ndelete\nprod\nnow\n${end}`)).toContain('prod');
  });
});
