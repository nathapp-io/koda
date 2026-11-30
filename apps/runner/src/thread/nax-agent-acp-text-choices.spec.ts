import { describe, expect, test } from 'bun:test';
import { dirname, join } from 'node:path';

/**
 * Guards the `@nathapp/nax-agent-acp` behavior koda relies on with `choiceAnswers: 'text'` (session-factory.ts).
 * koda answers a thread ask with text only (`readAnswer` in thread-job-run.ts), never structured `answers`, so
 * nax-agent hands the ACP client an ask port without `askChoices`. On that port an all-select elicitation form
 * must go one field at a time through `askQuestion` and be accepted from the text replies; a combined choice
 * ask would make a koda user answer twice. If a version bump changes that, this fails.
 */
const packageDir = dirname(Bun.resolveSync('@nathapp/nax-agent-acp/package.json', import.meta.dir));
const { answerElicitation } = (await import(join(packageDir, 'dist/client/elicitation.js'))) as {
  answerElicitation: (request: unknown, ctx: unknown) => Promise<{ action: string; content?: Record<string, unknown> }>;
};

const twoSelectForm = {
  mode: 'form',
  message: 'Where should this deploy?',
  requestedSchema: {
    type: 'object',
    properties: {
      env: { type: 'string', title: 'Environment', enum: ['staging', 'production'] },
      region: { type: 'string', title: 'Region', enum: ['eu', 'us'] },
    },
    required: ['env', 'region'],
  },
};

function textOnlyAsks(replies: readonly string[]) {
  const asked: string[] = [];
  const pending = [...replies];
  return {
    asked,
    port: {
      askQuestion: async (text: string) => {
        asked.push(text);
        return pending.shift() ?? null;
      },
      noteQuestion: () => undefined,
    },
  };
}

describe('nax-agent-acp text-only asks: multi-field select forms', () => {
  test('a two-select form is asked one field at a time and accepted from text replies', async () => {
    const asks = textOnlyAsks(['1', 'us']);
    const result = await answerElicitation(twoSelectForm, {
      profile: 'ask',
      asks: asks.port,
      signal: new AbortController().signal,
      secrets: [],
    });

    expect(asks.asked).toHaveLength(2);
    expect(result).toEqual({ action: 'accept', content: { env: 'staging', region: 'us' } });
  });
});
