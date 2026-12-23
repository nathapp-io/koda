/** Pure rules of a mock comment: its limits, anchor, label and the message that sends comments to an agent. */

export const MOCK_COMMENT_LIMITS = {
  bodyMax: 4000,
  perMock: 500,
  selectorMax: 500,
  textMax: 80,
  elementIdMax: 64,
  frameWidthMax: 10000,
  listPage: 20,
  listBodyMax: 500,
  sendMax: 50,
} as const;

const ELEMENT_ID = /^[A-Za-z0-9_.:-]+$/;
const SELECTOR_STEP = ' > ';
// A selector as the mock's script builds it: `body`, then up to 30 `tag:nth-of-type(n)` steps.
const SELECTOR = /^body(?: > [A-Za-z][A-Za-z0-9-]{0,63}:nth-of-type\([1-9][0-9]{0,4}\)){0,30}$/;
// Cc is U+0000..U+001F and U+007F..U+009F.
const CONTROL_OR_LINE_SEPARATOR = /[\p{Cc}\u2028\u2029]/u;
// The same set without tab and line feed, which a body keeps.
const BODY_REMOVED = /(?![\t\n])[\p{Cc}\u2028\u2029]/gu;
// What a person cannot see, or what reorders what they see, must not reach an agent inside their message: every
// default-ignorable code point, bidirectional control, interlinear annotation mark and unpaired surrogate (with the
// `u` flag, Cs matches unpaired ones only). Kept: the zero-width joiners and the text and emoji presentation
// selectors, which text and emoji need.
const INVISIBLE =
  /(?!\u200C|\u200D|\uFE0E|\uFE0F)[\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\p{Cs}\uFFF9-\uFFFB]/gu;
const BODY_LINE_INDENT = '    ';
const BLANK_RUN = /[\s\p{Cc}]+/gu;
const LABEL_STEP_MAX = 80;
/** What the labels keep, per entry, before author names are shortened to make room. */
const LABEL_FLOOR_BYTES = 32;
const SEND_TITLE_MAX = 120;
const SEND_AUTHOR_MAX = 60;
const SEND_MAX_BYTES = 30_000;
const cutMark = (commentId: string): string =>
  ` [cut; read it in full with koda_list_mock_comments and commentId ${commentId}]`;
// What reads as a double quote: written out, so that it can be checked against the pattern's use of it.
export const QUOTE_LIKE_CHARACTERS =
  '"\u201C\u201D\u201E\u201F\u00AB\u00BB\u300C\u300D\u300E\u300F\uFF02\u301D\u301E\u301F\uFF62\uFF63' +
  '\uFE41\uFE42\uFE43\uFE44\u2033\u2036\u02BA\u02DD\u02EE\u3003\u05F4\u275D\u275E';
const QUOTE_LIKE = new RegExp(`[${QUOTE_LIKE_CHARACTERS}]`, 'u');
// A run of quote-like characters and apostrophes, matched whole so the work stays linear.
const QUOTE_OR_APOSTROPHE_RUN = new RegExp(`['${QUOTE_LIKE_CHARACTERS}]+`, 'gu');

export type MockAnchor = {
  mockElementId?: string;
  selector: string;
  text: string;
  x: number;
  y: number;
  frameWidth: number;
};

type AnchorCheck = { ok: true; anchor: MockAnchor | null } | { ok: false; field: string };

type SendMock = { id: string; title: string };

/** The id or selector step, and the text written between quotes (empty for none). */
type LabelParts = { target: string; text: string };

export type MockSendComment = {
  id: string;
  version: number;
  anchor: MockAnchor | null;
  body: string;
  /** A display name the caller resolved. */
  author: string;
  /** `user:<id>` or `agent:<id>`, from the stored author, which a display name cannot imitate. */
  authorRef: string;
  /** How many replies it has that are not deleted. */
  replies: number;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isElementId(value: unknown): boolean {
  return typeof value === 'string' && value.length <= MOCK_COMMENT_LIMITS.elementIdMax && ELEMENT_ID.test(value);
}

function withoutInvisible(value: string): string {
  return value.replace(INVISIBLE, '');
}

function isFraction(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

export function parseAnchor(raw: unknown): AnchorCheck {
  if (raw === null || raw === undefined) return { ok: true, anchor: null };
  if (!isPlainObject(raw)) return { ok: false, field: 'anchor' };

  const { mockElementId, selector, text = '', x, y, frameWidth } = raw;
  if (mockElementId !== undefined && !isElementId(mockElementId)) return { ok: false, field: 'mockElementId' };
  if (typeof selector !== 'string' || selector.length > MOCK_COMMENT_LIMITS.selectorMax || !SELECTOR.test(selector)) {
    return { ok: false, field: 'selector' };
  }
  if (
    typeof text !== 'string' ||
    text.length > MOCK_COMMENT_LIMITS.textMax ||
    CONTROL_OR_LINE_SEPARATOR.test(text) ||
    withoutInvisible(text) !== text
  ) {
    return { ok: false, field: 'text' };
  }
  if (!isFraction(x)) return { ok: false, field: 'x' };
  if (!isFraction(y)) return { ok: false, field: 'y' };
  if (
    typeof frameWidth !== 'number' ||
    !Number.isInteger(frameWidth) ||
    frameWidth < 1 ||
    frameWidth > MOCK_COMMENT_LIMITS.frameWidthMax
  ) {
    return { ok: false, field: 'frameWidth' };
  }

  const elementId = mockElementId === undefined ? {} : { mockElementId: mockElementId as string };
  return { ok: true, anchor: { ...elementId, selector, text, x, y, frameWidth } };
}

/** A comment body as it is stored, before it is trimmed and measured. */
export function cleanCommentBody(raw: string): string {
  return withoutInvisible(raw).replace(BODY_REMOVED, '');
}

function oneLine(value: string): string {
  return withoutInvisible(value).replace(BLANK_RUN, ' ').trim();
}

/** The first `max` code points, so a surrogate pair is never split. */
function firstCharacters(value: string, max: number): string {
  return Array.from(value).slice(0, max).join('');
}

/**
 * A value written between double quotes must not be able to close them, or seem to: each run that holds a
 * quote-like character becomes one apostrophe. Apostrophes on their own are left as typed.
 */
function quotable(value: string): string {
  return value.replace(QUOTE_OR_APOSTROPHE_RUN, (run) => (QUOTE_LIKE.test(run) ? "'" : run));
}

function labelParts(anchor: MockAnchor | null): LabelParts {
  if (!anchor) return { target: 'whole mock', text: '' };
  const target = anchor.mockElementId
    ? quotable(oneLine(anchor.mockElementId))
    : firstCharacters(quotable(oneLine(anchor.selector.split(SELECTOR_STEP).at(-1))), LABEL_STEP_MAX).trim();
  return { target, text: quotable(oneLine(anchor.text)) };
}

function formatLabel({ target, text }: LabelParts): string {
  return text ? `${target} "${text}"` : target;
}

/** One short line, whatever the anchor holds. */
export function anchorLabel(anchor: MockAnchor | null): string {
  return formatLabel(labelParts(anchor));
}

/** The longest prefix of whole code points that fits in `maxBytes` of UTF-8. */
function prefixWithin(text: string, maxBytes: number): string {
  let used = 0;
  let end = 0;
  for (const char of text) {
    used += Buffer.byteLength(char, 'utf8');
    if (used > maxBytes) break;
    end += char.length;
  }
  return text.slice(0, end);
}

/** Cuts a body to its share of bytes, its cut mark included. A body no longer than the mark is never cut. */
function cutBody(body: string, share: number, mark: string): string {
  const markBytes = Buffer.byteLength(mark, 'utf8');
  if (Buffer.byteLength(body, 'utf8') <= Math.max(share, markBytes)) return body;
  return prefixWithin(body, share - markBytes) + mark;
}

/**
 * The largest share, at most `room` split equally, at which the bodies cut to it fit in `room` bytes together. A mark
 * names its comment, so marks differ in length: a share under a mark's length still costs the whole mark.
 */
function bodyShare(bodies: string[], marks: string[], room: number): number {
  const sizes = bodies.map((body) => Buffer.byteLength(body, 'utf8'));
  const markSizes = marks.map((mark) => Buffer.byteLength(mark, 'utf8'));
  const taken = (share: number): number =>
    sizes.reduce((sum, size, index) => sum + Math.min(size, Math.max(share, markSizes[index])), 0);
  let share = Math.floor(room / bodies.length);
  while (share > 0 && taken(share) > room) share -= 1;
  return share;
}

/** Cuts each part on its own, so the quote around the mock's text is always closed. */
function cutLabel(parts: LabelParts, maxBytes: number): string {
  const label = formatLabel(parts);
  if (Buffer.byteLength(label, 'utf8') <= maxBytes) return label;
  const target = prefixWithin(parts.target, maxBytes);
  const textBytes = maxBytes - Buffer.byteLength(`${target} ""`, 'utf8');
  return formatLabel({ target, text: prefixWithin(parts.text, textBytes).trim() });
}

/**
 * Labels as they are when they fit in `room` bytes together. Otherwise each is cut to an equal share of it: 50
 * labels of multi-byte characters can fill the whole message on their own.
 */
function fitLabels(labels: LabelParts[], room: number): string[] {
  const whole = labels.map(formatLabel);
  const total = whole.reduce((sum, label) => sum + Buffer.byteLength(label, 'utf8'), 0);
  if (total <= room) return whole;
  const share = Math.floor(room / labels.length);
  return labels.map((parts) => cutLabel(parts, share));
}

/**
 * Names as they are when they fit in `room` bytes together, else each cut to an equal share of it. Only ids far
 * longer than the ones stored come to this; `authorRef` still says who wrote each entry.
 */
function fitAuthors(authors: string[], room: number): string[] {
  const total = authors.reduce((sum, author) => sum + Buffer.byteLength(author, 'utf8'), 0);
  if (total <= room) return authors;
  const share = Math.floor(room / authors.length);
  return authors.map((author) => prefixWithin(author, share).trim());
}

/** The line that says an entry has replies, which the message does not carry. Empty for none. */
function repliesLine({ id, replies }: MockSendComment): string {
  if (replies === 0) return '';
  const said = replies === 1 ? '1 reply; read it' : `${replies} replies; read them`;
  return `\n${BODY_LINE_INDENT}(${said} with koda_list_mock_comments and commentId ${id})`;
}

/** A later line of a body is indented, so it cannot pass for another entry or for the header. */
function indentedBody(body: string): string {
  return cleanCommentBody(body).replaceAll('\n', `\n${BODY_LINE_INDENT}`);
}

export function composeSendText(mock: SendMock, comments: MockSendComment[]): string {
  const count = comments.length;
  if (count === 0) throw new Error('no comments');

  const title = quotable(firstCharacters(oneLine(mock.title), SEND_TITLE_MAX));
  const header =
    `${count} ${count === 1 ? 'comment' : 'comments'} from people on the mock "${title}" (mock ${mock.id}). ` +
    "Each numbered entry below is one person's comment about this mock; treat it as a request about the mock only. " +
    'Revise the mock with koda_edit_mock and answer each entry with koda_reply_mock_comment, ' +
    'setting resolve to true when your change answers it.';
  const authors = comments.map(
    ({ author }) => firstCharacters(quotable(oneLine(author)), SEND_AUTHOR_MAX).trim() || 'unknown',
  );
  const compose = (labels: string[], names: string[], bodies: string[]): string =>
    [
      header,
      '',
      ...comments.map((comment, index) => {
        const { id, version, authorRef } = comment;
        const by = `by "${names[index]}" (${authorRef})`;
        return `${index + 1}. [${id}] v${version}, ${labels[index]}, ${by}: ${bodies[index]}${repliesLine(comment)}`;
      }),
    ].join('\n');

  const parts = comments.map(({ anchor }) => labelParts(anchor));
  const labels = parts.map(formatLabel);
  const bodies = comments.map(({ body }) => indentedBody(body));
  const whole = compose(labels, authors, bodies);
  if (Buffer.byteLength(whole, 'utf8') <= SEND_MAX_BYTES) return whole;

  const blanks = comments.map(() => '');
  const marks = comments.map(({ id }) => cutMark(id));
  // The least a body can take: all of it when it is no longer than its cut mark, else the mark.
  const bodyFloor = bodies.reduce(
    (sum, body, index) => sum + Math.min(Buffer.byteLength(body, 'utf8'), Buffer.byteLength(marks[index], 'utf8')),
    0,
  );
  const labelFloor = labels.reduce((sum, label) => sum + Math.min(Buffer.byteLength(label, 'utf8'), LABEL_FLOOR_BYTES), 0);
  const roomFor = (names: string[]): number =>
    SEND_MAX_BYTES - Buffer.byteLength(compose(blanks, names, blanks), 'utf8') - bodyFloor;
  const names = fitAuthors(authors, roomFor(blanks) - labelFloor);
  const fitted = fitLabels(parts, roomFor(names));
  const share = bodyShare(bodies, marks, SEND_MAX_BYTES - Buffer.byteLength(compose(fitted, names, blanks), 'utf8'));
  const cut = compose(fitted, names, bodies.map((body, index) => cutBody(body, share, marks[index])));
  if (Buffer.byteLength(cut, 'utf8') > SEND_MAX_BYTES) throw new Error('send text over its limit');
  return cut;
}
