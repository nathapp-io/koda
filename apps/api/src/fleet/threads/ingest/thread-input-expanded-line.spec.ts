import { parseThreadLine, type InputExpandedThreadLine } from './thread-line';

const AT = '2026-10-14T01:00:00.000Z';
const MESSAGE_ID = 'cm4thread0message0id0001';

/** The parsed line as an `input_expanded` line, or a failure naming what the parser answered instead. */
function asInputExpanded(parsed: ReturnType<typeof parseThreadLine>): InputExpandedThreadLine {
  if (!('type' in parsed) || parsed.type !== 'input_expanded') {
    throw new Error(`expected an input_expanded line, got ${JSON.stringify(parsed)}`);
  }
  return parsed;
}

/** One well-formed mention note. */
const mention = (over: Record<string, unknown> = {}) => ({ ref: 'docs://intro', status: 'ok', note: 'Read the intro page', ...over });

describe('parseThreadLine input_expanded lines (US-006)', () => {
  it('US-006 AC-1: parses a valid input_expanded line with a prompt exactly', () => {
    const line = {
      type: 'input_expanded',
      at: AT,
      messageId: MESSAGE_ID,
      prompt: { serverId: 'docs', name: 'review' },
      mentions: [],
    };

    expect(asInputExpanded(parseThreadLine(JSON.stringify(line)))).toEqual(line);
  });

  it('US-006 AC-2: parses a valid input_expanded line with one mention exactly', () => {
    const line = { type: 'input_expanded', at: AT, messageId: MESSAGE_ID, mentions: [mention()] };

    expect(asInputExpanded(parseThreadLine(JSON.stringify(line)))).toEqual(line);
  });

  it('US-006 AC-3: rejects an input_expanded line without a valid messageId', () => {
    const line = { type: 'input_expanded', at: AT, mentions: [mention()] };
    // The control: the same line with a usable id parses, so a `bad` answer below is the id's doing.
    expect(parseThreadLine(JSON.stringify({ ...line, messageId: MESSAGE_ID }))).not.toEqual({ bad: true });
    for (const messageId of [undefined, 42, '', 'x'.repeat(65)]) {
      expect(parseThreadLine(JSON.stringify({ ...line, ...(messageId === undefined ? {} : { messageId }) }))).toEqual({ bad: true });
    }
  });

  it('US-006 AC-4: keeps the first 50 of 60 mentions', () => {
    const mentions = Array.from({ length: 60 }, (_, index) => mention({ ref: `docs://${index}` }));
    const parsed = asInputExpanded(parseThreadLine(JSON.stringify({ type: 'input_expanded', at: AT, messageId: MESSAGE_ID, mentions })));

    expect(parsed.mentions).toHaveLength(50);
    expect(parsed.mentions.map(({ ref }) => ref)).toEqual(mentions.slice(0, 50).map(({ ref }) => ref));
  });

  it('US-006 AC-5: cuts a 500-character note to 300 characters', () => {
    const note = 'n'.repeat(500);
    const parsed = asInputExpanded(parseThreadLine(JSON.stringify({
      type: 'input_expanded', at: AT, messageId: MESSAGE_ID, mentions: [mention({ note })],
    })));

    expect(parsed.mentions[0]?.note).toBe(note.slice(0, 300));
  });

  it('US-006 AC-6: drops the second of two mentions when its ref is not a string, and keeps the first', () => {
    const parsed = asInputExpanded(parseThreadLine(JSON.stringify({
      type: 'input_expanded', at: AT, messageId: MESSAGE_ID, mentions: [mention(), mention({ ref: 42 })],
    })));

    expect(parsed.mentions).toEqual([mention()]);
  });

  it('US-006: cuts a 2,000-character ref to 1,200 characters and a long status to its own bound', () => {
    const ref = 'r'.repeat(2_000);
    const parsed = asInputExpanded(parseThreadLine(JSON.stringify({
      type: 'input_expanded', at: AT, messageId: MESSAGE_ID, mentions: [mention({ ref, status: 's'.repeat(200) })],
    })));

    expect(parsed.mentions[0]?.ref).toBe(ref.slice(0, 1_200));
    expect(parsed.mentions[0]?.status.length).toBeLessThanOrEqual(32);
  });

  it('US-006: drops a malformed prompt and keeps the mentions, and reads a non-array mentions as empty', () => {
    const withBadPrompt = asInputExpanded(parseThreadLine(JSON.stringify({
      type: 'input_expanded', at: AT, messageId: MESSAGE_ID, prompt: { serverId: 'docs' }, mentions: [mention()],
    })));
    const wrongMentions = asInputExpanded(parseThreadLine(JSON.stringify({
      type: 'input_expanded', at: AT, messageId: MESSAGE_ID, mentions: 'nope',
    })));

    expect(withBadPrompt).toEqual({ type: 'input_expanded', at: AT, messageId: MESSAGE_ID, mentions: [mention()] });
    expect(wrongMentions.mentions).toEqual([]);
  });

  it('US-006: stamps its own at when the runner did not carry a parsable one', () => {
    const parsed = asInputExpanded(parseThreadLine(JSON.stringify({ type: 'input_expanded', at: 'garbage', messageId: MESSAGE_ID, mentions: [] })));

    expect(Number.isNaN(Date.parse(parsed.at))).toBe(false);
  });
});
