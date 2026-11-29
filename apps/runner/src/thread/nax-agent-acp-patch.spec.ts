import { describe, expect, test } from 'bun:test';
import { dirname, join } from 'node:path';

/**
 * Guards koda's patch of `@nathapp/nax-agent-acp` (`patches/@nathapp%2Fnax-agent-acp@<version>.patch`).
 * koda answers a thread ask with text only (`readAnswer` in thread-job-run.ts), never structured `answers`.
 * Since 0.94.x the ACP client sends an all-select elicitation form through `askChoices`. A text reply matches
 * no choice once the form has more than one field: 0.94.3 declined the form, and 0.94.4 re-asks every field,
 * so a koda user would answer twice. The patch keeps those forms on the one-field-at-a-time `askQuestion`
 * path. If a version bump drops the hunk, this fails.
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
  let choiceCalls = 0;
  const pending = [...replies];
  return {
    asked,
    choiceCalls: () => choiceCalls,
    port: {
      askQuestion: async (text: string) => {
        asked.push(text);
        return pending.shift() ?? null;
      },
      askChoices: async () => {
        choiceCalls += 1;
        return { text: '1, 2' };
      },
      noteQuestion: () => undefined,
    },
  };
}

describe('nax-agent-acp koda patch: multi-field select forms', () => {
  test('a two-select form is asked one field at a time and accepted from text replies', async () => {
    const asks = textOnlyAsks(['1', 'us']);
    const result = await answerElicitation(twoSelectForm, {
      profile: 'ask',
      asks: asks.port,
      signal: new AbortController().signal,
      secrets: [],
    });

    expect(asks.choiceCalls()).toBe(0);
    expect(asks.asked).toHaveLength(2);
    expect(result).toEqual({ action: 'accept', content: { env: 'staging', region: 'us' } });
  });
});
