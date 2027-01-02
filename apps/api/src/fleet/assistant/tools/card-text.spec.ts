import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cardField, cardText } from './card-text';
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

  it('drops characters that cannot be seen', () => {
    expect(cardField('a\u202Eb\u200Bc\u0007')).toBe('abc');
  });

  it('masks a secret', () => {
    expect(cardField(`key ghp_${'a1B2'.repeat(9)}`)).not.toContain('ghp_');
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

/** A preview that masks its whole text again would let one value hide the lines after it. */
describe('approval cards', () => {
  const previewOf = (source: string): string => /\bpreview(?:\(|: async)[\s\S]*?\n {4,6}\},/.exec(source)?.[0] ?? '';
  // The start flow tool gets its own fix together with its tickets (#850).
  const files = readdirSync(__dirname).filter((file) => file.endsWith('.ts') && !file.includes('.spec.') && file !== 'start-flow-tool.ts');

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
