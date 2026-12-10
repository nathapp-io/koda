import { buildMoveHandoff, moveHandoffFilled, THREAD_MOVE_HANDOFF_MAX_CHARS, THREAD_MOVE_HANDOFF_MESSAGE_MAX_CHARS } from './thread-move-handoff';

type Message = { role: string; status: string; content: string };
const message = (role: string, content: string, status = 'complete'): Message => ({ role, content, status });
const header = 'This thread continues in a fresh session. The earlier conversation is below; tool calls and their results were not kept.';

describe('buildMoveHandoff', () => {
  it('AC-1/AC-6: emits eligible conversation oldest first', () => {
    expect(buildMoveHandoff([message('assistant', 'b'), message('user', 'a')])).toBe(`${header}\n\n[user] a\n[assistant] b`);
  });
  it('AC-2: skips errored, waiting and discarded messages', () => {
    expect(buildMoveHandoff([message('user', 'bad', 'errored'), message('assistant', 'wait', 'waiting'), message('user', 'discard', 'discarded')])).toBe(header);
  });
  it('AC-3: keeps steered user messages', () => {
    expect(buildMoveHandoff([message('user', 'steered', 'steered')])).toContain('[user] steered');
  });
  it('AC-4: cuts each message at its limit', () => {
    const result = buildMoveHandoff([message('user', 'x'.repeat(5000))]);
    expect(result.split('[user] ')[1]).toHaveLength(THREAD_MOVE_HANDOFF_MESSAGE_MAX_CHARS);
  });
  it('AC-5: keeps only newest messages that fit the total bound', () => {
    const result = buildMoveHandoff(Array.from({ length: 10 }, (_, i) => message('user', String(9 - i).repeat(4000))));
    expect(result.length).toBeLessThanOrEqual(THREAD_MOVE_HANDOFF_MAX_CHARS);
    expect(result).toContain('[user] ' + '9'.repeat(4000));
    expect(result).not.toContain('[user] ' + '0'.repeat(4000));
  });
  it('AC-7: emits only the header when no messages are eligible', () => {
    expect(buildMoveHandoff([])).toBe(header);
  });
});

/**
 * branch fix M1: the fresh-session send reads the thread newest first and stops as soon as the handoff is full, so the
 * pure half has to answer that question without the caller holding the whole transcript.
 */
describe('moveHandoffFilled', () => {
  it('AC-5 (M1): is false while the messages read so far still fit the total bound', () => {
    expect(moveHandoffFilled([message('user', 'short')])).toBe(false);
  });

  it('AC-5 (M1): is true once a message would no longer fit, exactly where the scan stops', () => {
    const messages = Array.from({ length: 10 }, (_, i) => message('user', String(9 - i).repeat(4000)));
    expect(moveHandoffFilled(messages)).toBe(true);
    // The same page the scan refuses to extend: everything it kept is what `buildMoveHandoff` renders.
    expect(buildMoveHandoff(messages)).toContain('[user] ' + '9'.repeat(THREAD_MOVE_HANDOFF_MESSAGE_MAX_CHARS));
  });

  it('AC-2 (M1): ineligible messages neither fill the budget nor hide it', () => {
    expect(moveHandoffFilled([message('user', 'x'.repeat(4000), 'errored'), message('system', 'y'.repeat(4000))])).toBe(false);
  });
});
