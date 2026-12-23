/**
 * What the thread stream may carry of the mock tools. A mock's HTML stays between the agent and the API: a
 * stream line keeps the call's identity and sizes, never the page or the edit text.
 */
const WRITE_TOOLS = ['koda_publish_mock', 'koda_edit_mock'];
const READ_TOOL = 'koda_get_mock';
const FIELD_MAX_CHARS = 200;
const RESULT_MAX_CHARS = 300;
const OMITTED = '[mock content omitted from the stream]';

/** True for the tool's own name, or a backend's prefixed form of it (`mcp__<server>__<tool>`). */
function isTool(name: string, tool: string): boolean {
  return name === tool || name.endsWith(`__${tool}`);
}

export function isMockWriteTool(name: string): boolean {
  return WRITE_TOOLS.some((tool) => isTool(name, tool));
}

export function isMockReadTool(name: string): boolean {
  return isTool(name, READ_TOOL);
}

/** Cuts by code point, so a surrogate pair is never split. */
function cutTo(value: string, max: number): string {
  const chars = [...value];
  return chars.length <= max ? value : chars.slice(0, max).join('');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function utf8Bytes(value: unknown): number {
  return typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0;
}

/** The named fields that are strings, each cut short; absent ones are omitted. */
function shortFields(input: Record<string, unknown>, keys: readonly string[]): Record<string, string> {
  return Object.fromEntries(keys.flatMap((key) => {
    const value = input[key];
    return typeof value === 'string' ? [[key, cutTo(value, FIELD_MAX_CHARS)]] : [];
  }));
}

function editByteTotal(edits: readonly unknown[]): number {
  return edits.reduce<number>(
    (total, edit) => (isPlainObject(edit) ? total + utf8Bytes(edit.oldText) + utf8Bytes(edit.newText) : total),
    0,
  );
}

/** The size of an input's JSON form; null when it has none. */
function serializedBytes(input: unknown): number | null {
  try {
    const json: string | undefined = JSON.stringify(input);
    return json === undefined ? null : utf8Bytes(json);
  } catch {
    // A cycle or a BigInt: only the size is lost, and the content is omitted either way.
    return null;
  }
}

/**
 * A write tool's input reduced to names and sizes. One that is not a plain object is omitted whole, since its
 * content cannot be told apart. Any other tool's input comes back as it was.
 */
export function redactMockToolInput(name: string, input: unknown): unknown {
  if (!isMockWriteTool(name)) return input;
  if (!isPlainObject(input)) return { omitted: true, inputBytes: serializedBytes(input) };
  if (isTool(name, 'koda_publish_mock')) {
    const htmlBytes = typeof input.html === 'string' ? utf8Bytes(input.html) : null;
    return { ...shortFields(input, ['title', 'mockId', 'note']), htmlBytes };
  }
  const edits: readonly unknown[] | null = Array.isArray(input.edits) ? input.edits : null;
  return {
    ...shortFields(input, ['mockId', 'note']),
    edits: edits === null ? null : edits.length,
    editBytes: edits === null ? 0 : editByteTotal(edits),
  };
}

/** A mock read result's first line (its header), then a marker in place of the page. */
export function redactMockToolResult(text: string): string {
  const end = text.indexOf('\n');
  const first = end === -1 ? text : text.slice(0, end);
  return `${cutTo(first, RESULT_MAX_CHARS)}\n${OMITTED}`;
}
