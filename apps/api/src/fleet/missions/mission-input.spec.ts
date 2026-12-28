import { ValidationAppException } from '@nathapp/nestjs-common';
import { normalizeMissionInput, type StartMissionInput } from './mission-input';

const INPUT: StartMissionInput = {
  repoId: 'r1', name: 'demo', planPath: 'docs/plan.md', model: 'provider/model',
  reviewModel: 'provider/reviewer', costCapUsd: 20,
};

/** The reason the input was refused, and the prefix it was refused under. */
function refusal(over: Partial<StartMissionInput>): { reason: string | undefined; prefix: string | undefined } {
  try {
    normalizeMissionInput({ ...INPUT, ...over });
  } catch (error) {
    expect(error).toBeInstanceOf(ValidationAppException);
    const { prefix, args } = error as ValidationAppException;
    return { prefix, reason: (args as { reason?: string } | undefined)?.reason };
  }
  throw new Error('expected the input to be refused');
}

describe('normalizeMissionInput review model', () => {
  it('keeps the review model it was given', () => {
    expect(normalizeMissionInput(INPUT).reviewModel).toBe('provider/reviewer');
  });

  it('refuses a review model that is the model of the phases', () => {
    expect(refusal({ reviewModel: INPUT.model })).toEqual({ prefix: 'fleet.missions.input', reason: 'reviewModel' });
  });

  it('refuses a review model that is the model of the phases without its option part', () => {
    expect(refusal({ model: 'openai/x', reviewModel: 'openai/x[high]' }))
      .toEqual({ prefix: 'fleet.missions.input', reason: 'reviewModel' });
  });

  it('refuses a review model whose option part is the only difference from the model', () => {
    expect(refusal({ model: 'openai/x[low]', reviewModel: 'openai/x' }))
      .toEqual({ prefix: 'fleet.missions.input', reason: 'reviewModel' });
  });

  it.each(['acp:codex/x', 'acp:claude', 'a b', '--json', '-x/y', '', 'x'.repeat(201)])(
    'refuses a review model that is not a native model name: %j', (reviewModel) => {
      expect(refusal({ reviewModel })).toEqual({ prefix: 'fleet.missions.input', reason: 'reviewModel' });
    });

  it.each(['fast', 'x'])('refuses a review model without a provider: %j', (reviewModel) => {
    expect(refusal({ reviewModel })).toEqual({ prefix: 'fleet.missions.input', reason: 'reviewModel' });
  });

  it('refuses an input that names no review model at all', () => {
    const missing = { ...INPUT, reviewModel: undefined as unknown as string };
    expect(refusal(missing)).toEqual({ prefix: 'fleet.missions.input', reason: 'reviewModel' });
  });
});
