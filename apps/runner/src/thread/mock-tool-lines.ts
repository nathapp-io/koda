/**
 * What the thread stream may carry of the mock tools. A mock's HTML stays between the agent and the API: a
 * stream line keeps the call's identity and sizes, never the page or the edit text.
 */
const PUBLISH_TOOL = 'koda_publish_mock';
const WRITE_TOOLS = [PUBLISH_TOOL, 'koda_edit_mock'];
const READ_TOOL = 'koda_get_mock';
const FIELD_MAX_CHARS = 200;
const RESULT_MAX_CHARS = 300;
const OMITTED = '[mock content omitted from the stream]';
export const OMITTED_UNIDENTIFIED = '[output omitted from the stream: the tool could not be identified]';
/**
 * The thread tools the runner registers (`tools/`). A cut input is shown only under one of these, or under a
 * koda tool's name; nothing else about a call (its name's syntax, its preview) clears it.
 */
export const TRUSTED_TOOL_NAMES: readonly string[] = [
  'list_files', 'search_repo', 'load_skill', 'read_skill_file', 'write_doc', 'delete_doc', 'koda_open_worktree',
];
/** The koda tools the API defines and the runner proxies. */
const KODA_TOOL_NAME = /^koda_[a-z_]+$/;
/**
 * The keys an ACP backend names a tool-host call by in the call's input (Codex, then Cursor), as
 * `@nathapp/nax-agent-acp`'s `own-tool-calls` reads them. Its display name for the call is not verified.
 */
const CALL_SHAPES = [
  { server: 'server', tool: 'tool' },
  { server: 'providerIdentifier', tool: 'toolName' },
] as const;

/**
 * True when `tool` stands in `name` as a whole token: at either end, next to a character no identifier holds, or
 * after the `__` of a backend's prefixed form (`mcp__<server>__<tool>`).
 */
function namesTool(name: string, tool: string): boolean {
  return new RegExp(`(?:(?<![A-Za-z0-9_])|(?<=__))${tool}(?![A-Za-z0-9_])`).test(name);
}

export function isMockWriteTool(name: string): boolean {
  return WRITE_TOOLS.some((tool) => namesTool(name, tool));
}

export function isMockReadTool(name: string): boolean {
  return namesTool(name, READ_TOOL);
}

function mockKind(name: string): 'write' | 'read' | null {
  if (isMockWriteTool(name)) return 'write';
  return isMockReadTool(name) ? 'read' : null;
}

/** Whether a name, plain or as its last `__` segment, is a known tool that is not a mock tool. */
function isTrustedName(name: string): boolean {
  const tool = name.slice(name.lastIndexOf('__') === -1 ? 0 : name.lastIndexOf('__') + 2);
  return mockKind(name) === null && (TRUSTED_TOOL_NAMES.includes(tool) || KODA_TOOL_NAME.test(tool));
}

/** The string values `key` takes in the JSON text of a cut-off input; escaped quotes (file content) never match. */
function jsonValues(json: string, key: string): string[] {
  return [...json.matchAll(new RegExp(`"${key}":"([^"\\\\]+)"`, 'g'))].map((match) => match[1]);
}

/** The JSON text of an input the ACP client cut because it was over its byte cap (a mock page usually is). */
function cutPreview(input: unknown): string | null {
  return isPlainObject(input) && input.truncated === true && typeof input.preview === 'string' ? input.preview : null;
}

/** The tool names of the complete server/tool pairs an input carries, in either call shape. */
function calledTools(input: unknown): string[] {
  if (!isPlainObject(input)) return [];
  const cut = cutPreview(input);
  return CALL_SHAPES.flatMap(({ server, tool }) => {
    const values = (key: string): string[] => {
      if (cut !== null) return jsonValues(cut, key);
      const value = input[key];
      return typeof value === 'string' && value !== '' ? [value] : [];
    };
    return values(server).length === 0 ? [] : values(tool);
  });
}

/** The mock tools an input of one of the call shapes names, a write before a read. */
function mockToolNames(input: unknown): string[] {
  const tools = calledTools(input);
  return [...tools.filter(isMockWriteTool), ...tools.filter(isMockReadTool)];
}

/** An input the ACP client replaced because it was over its byte cap. */
function isCutInput(input: unknown): boolean {
  return isPlainObject(input) && input.truncated === true;
}

/** A cut input that neither names a mock tool nor came under a trusted name: it may hold anything. */
export function isUnidentifiedCall(name: string, input: unknown): boolean {
  return isCutInput(input) && mockKind(name) === null && mockToolNames(input).length === 0 && !isTrustedName(name);
}

/** Whether an input names a mock tool call by its shape, and which kind. */
export function mockToolFromInput(input: unknown): 'write' | 'read' | null {
  const [tool] = mockToolNames(input);
  return tool === undefined ? null : mockKind(tool);
}

/** What replaces the body of a call's result, or null when the result may be streamed. */
export function withheldResultMarker(name: string, input: unknown): string | null {
  if (isMockReadTool(name) || mockToolNames(input).some(isMockReadTool)) return OMITTED;
  return isUnidentifiedCall(name, input) ? OMITTED_UNIDENTIFIED : null;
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

/** An input replaced whole: the mock tool it names, if it names one, and its size. */
function omittedInput(tool: string | undefined, input: unknown): Record<string, unknown> {
  const named = tool === undefined ? {} : { tool: cutTo(tool, FIELD_MAX_CHARS) };
  return { ...named, omitted: true, inputBytes: serializedBytes(input) };
}

/**
 * The input of a call that is not named a mock write. It is omitted when its shape names a mock write, or when it
 * is cut and is not known to be safe: a pair read from a cut preview never lets the preview through.
 */
function redactOtherInput(name: string, input: unknown): unknown {
  const [tool] = mockToolNames(input);
  if (tool !== undefined && isMockWriteTool(tool)) return omittedInput(tool, input);
  if (isMockReadTool(name)) return input;
  if (isCutInput(input) && (tool !== undefined || !isTrustedName(name))) return omittedInput(tool, input);
  return input;
}

/**
 * A write tool's input reduced to names and sizes. One that is not a plain object is omitted whole, since its
 * content cannot be told apart. Any other tool's input comes back as it was unless `redactOtherInput` omits it.
 */
export function redactMockToolInput(name: string, input: unknown): unknown {
  if (!isMockWriteTool(name)) return redactOtherInput(name, input);
  if (!isPlainObject(input)) return omittedInput(undefined, input);
  if (namesTool(name, PUBLISH_TOOL)) {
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

/** A withheld result's first line (a mock read's header), then a marker in place of the rest. */
export function redactMockToolResult(text: string, marker: string = OMITTED): string {
  const end = text.indexOf('\n');
  const first = end === -1 ? text : text.slice(0, end);
  return `${cutTo(first, RESULT_MAX_CHARS)}\n${marker}`;
}
