import { validateCreateThread, validateCreateWorkspaceThread } from './thread-input';

const base = { title: 'Mode', backend: { kind: 'native' as const } };

/** A `threads.input` refusal naming `mode` (the i18n key is the prefix, the reason rides the args). */
const modeRefusal = { prefix: 'threads.input', args: { reason: 'mode' } };

describe('thread mode create normalization', () => {
  it('REPO defaults to read and preserves each explicit mode', () => {
    const input = { ...base, repoId: 'r', feature: 'f' };
    expect(validateCreateThread(input, 'main')).toHaveProperty('mode', 'read');
    for (const mode of ['read', 'ask', 'full'] as const) expect(validateCreateThread({ ...input, mode }, 'main')).toHaveProperty('mode', mode);
  });

  // thread-grow-in-place US-008: a PROJECT thread takes the same three modes as REPO; a WORKSPACE thread stays
  // read-only.
  it('AC-1: a PROJECT create in ask normalises to a PROJECT shape carrying mode ask', () => {
    const normalized = validateCreateThread({ ...base, kind: 'PROJECT', mode: 'ask' }, 'main');
    expect(normalized.kind).toBe('PROJECT');
    expect(normalized).toMatchObject({ kind: 'PROJECT', mode: 'ask', title: 'Mode', maxCostUsd: '10' });
  });

  it('AC-2: a PROJECT create with no mode returns mode read', () => {
    expect(validateCreateThread({ ...base, kind: 'PROJECT' }, 'main')).toMatchObject({ kind: 'PROJECT', mode: 'read' });
  });

  it('AC-3: a PROJECT create with mode bogus is refused with threads.input reason mode', () => {
    expect(() => validateCreateThread({ ...base, kind: 'PROJECT', mode: 'bogus' } as never, 'main')).toThrow(expect.objectContaining(modeRefusal));
  });

  it('AC-4: a WORKSPACE create in ask is still refused with threads.input reason mode', () => {
    expect(() => validateCreateWorkspaceThread({ ...base, mode: 'ask' } as never)).toThrow(expect.objectContaining(modeRefusal));
  });

  it('PROJECT preserves each of read, ask and full, while WORKSPACE omits read and refuses the elevated ones', () => {
    for (const mode of ['read', 'ask', 'full'] as const) {
      expect(validateCreateThread({ ...base, kind: 'PROJECT', mode }, 'main')).toMatchObject({ mode });
    }
    expect(validateCreateWorkspaceThread({ ...base, mode: 'read' })).not.toHaveProperty('mode');
    for (const mode of ['ask', 'full'] as const) {
      expect(() => validateCreateWorkspaceThread({ ...base, mode } as never)).toThrow(expect.objectContaining(modeRefusal));
    }
  });

  it('refuses an invalid mode on either kind with reason mode', () => {
    for (const mode of ['bogus', false, '', 1]) {
      expect(() => validateCreateThread({ ...base, kind: 'PROJECT', mode } as never, 'main')).toThrow(expect.objectContaining(modeRefusal));
      expect(() => validateCreateWorkspaceThread({ ...base, mode } as never)).toThrow(expect.objectContaining(modeRefusal));
    }
  });
});
