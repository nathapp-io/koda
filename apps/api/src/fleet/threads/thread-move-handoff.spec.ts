import { buildMoveHandoff, THREAD_MOVE_HANDOFF_MAX_CHARS, THREAD_MOVE_HANDOFF_MESSAGE_MAX_CHARS } from './thread-move-handoff';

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
