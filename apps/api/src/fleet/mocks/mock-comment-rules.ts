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
const SEND_MAX_BYTES = 30_000;
const CUT_MARK = ' [cut; read it with koda_list_mock_comments]';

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

type SendComment = { id: string; version: number; anchor: MockAnchor | null; body: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isElementId(value: unknown): boolean {
  return typeof value === 'string' && value.length <= MOCK_COMMENT_LIMITS.elementIdMax && ELEMENT_ID.test(value);
}

function isFraction(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

export function parseAnchor(raw: unknown): AnchorCheck {
  if (raw === null || raw === undefined) return { ok: true, anchor: null };
  if (!isPlainObject(raw)) return { ok: false, field: 'anchor' };

  const { mockElementId, selector, text = '', x, y, frameWidth } = raw;
  if (mockElementId !== undefined && !isElementId(mockElementId)) return { ok: false, field: 'mockElementId' };
  if (typeof selector !== 'string' || selector === '' || selector.length > MOCK_COMMENT_LIMITS.selectorMax) {
    return { ok: false, field: 'selector' };
  }
  if (typeof text !== 'string' || text.length > MOCK_COMMENT_LIMITS.textMax) return { ok: false, field: 'text' };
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

export function anchorLabel(anchor: MockAnchor | null): string {
  if (!anchor) return 'whole mock';
  const target = anchor.mockElementId ?? anchor.selector.split(SELECTOR_STEP).at(-1);
  return anchor.text ? `${target} "${anchor.text}"` : target;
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

/** Cuts a body to its share of bytes, the cut mark included. A body no longer than the mark is never cut. */
function cutBody(body: string, share: number): string {
  const markBytes = Buffer.byteLength(CUT_MARK, 'utf8');
  if (Buffer.byteLength(body, 'utf8') <= Math.max(share, markBytes)) return body;
  return prefixWithin(body, share - markBytes) + CUT_MARK;
}

export function composeSendText(mock: SendMock, comments: SendComment[]): string {
  const count = comments.length;
  if (count === 0) throw new Error('no comments');

  const header =
    `${count} ${count === 1 ? 'comment' : 'comments'} on the mock "${mock.title}" (mock ${mock.id}). ` +
    'Revise it with koda_edit_mock, reply to each with koda_reply_mock_comment, ' +
    'and resolve the ones your change answers with koda_resolve_mock_comment.';
  const prefixes = comments.map(
    ({ id, version, anchor }, index) => `${index + 1}. [${id}] v${version}, ${anchorLabel(anchor)}: `,
  );
  const compose = (bodies: string[]): string =>
    [header, '', ...bodies.map((body, index) => prefixes[index] + body)].join('\n');

  const bodies = comments.map(({ body }) => body);
  const whole = compose(bodies);
  if (Buffer.byteLength(whole, 'utf8') <= SEND_MAX_BYTES) return whole;

  const fixedBytes = Buffer.byteLength(compose(bodies.map(() => '')), 'utf8');
  const share = Math.floor((SEND_MAX_BYTES - fixedBytes) / count);
  return compose(bodies.map((body) => cutBody(body, share)));
}
