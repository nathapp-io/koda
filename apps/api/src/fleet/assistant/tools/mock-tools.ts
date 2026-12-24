import { randomBytes } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { isAgentPrincipal } from '../../../auth/principal/koda-principal.types';
import { MockException } from '../../mocks/mock.exception';
import { MOCK_LIMITS, type MockEdit } from '../../mocks/mock-rules';
import { mockKey, projectMockScope, type MockAction, type MockScope } from '../../mocks/mock-scope';
import type { ChatThreadKind } from '../../common/thread-jobs';
import { MocksService, type Actor, type CallRef, type Published } from '../../mocks/mocks.service';
import { RESULT_CAP_BYTES } from '../assistant-tool.executor';
import { AssistantToolRegistry } from '../assistant-tool.registry';
import { fenceData, maskSecrets } from '../assistant-tool-safety';
import { KODA_EDIT_MOCK, KODA_GET_MOCK, KODA_LIST_MOCKS, KODA_PUBLISH_MOCK } from '../koda-mock-tool-descriptors';
import { ToolActionError, ToolInputError, type AssistantTool, type ToolContext } from '../assistant-tool.types';
import { asRecord } from './tool-input';

/** What `maskSecrets` puts where a secret was; a document that holds it was copied from a masked read. */
const MASKED = '[masked]';
const PAGE_NOT_STORED = '[page not stored; call koda_get_mock again to read it]';

/** The descriptor's bound on `mockId`. */
const MOCK_ID_MAX = 64;

interface PublishInput { title: string; html: string; mockId?: string; note?: string }
interface EditInput { mockId: string; edits: MockEdit[]; note?: string }
interface GetInput { mockId: string; version?: number; offset: number }

/**
 * mocks-core: the four mock tools of a thread. None is of kind `write`: a mock is a preview file, so
 * it is stored at once. The service writes the audit entry inside the executor's action context.
 */
@Injectable()
export class MockTools implements OnModuleInit {
  constructor(private readonly registry: AssistantToolRegistry, private readonly mocks: MocksService) {}

  onModuleInit(): void {
    const publish: AssistantTool<PublishInput> = {
      descriptor: KODA_PUBLISH_MOCK, ...threadMockTool('create'),
      parse(raw) {
        const obj = asRecord(raw);
        return {
          title: text(obj['title'], 'title', 1, MOCK_LIMITS.titleMax),
          html: htmlOf(obj['html']),
          ...(obj['mockId'] === undefined ? {} : { mockId: mockIdOf(obj['mockId']) }),
          ...noteOf(obj['note']),
        };
      },
      execute: async (ctx, input) => {
        const call = callRef(ctx);
        return publishedLine(await answer(() => this.mocks.publish(actorOf(ctx), call, input)));
      },
    };
    const edit: AssistantTool<EditInput> = {
      descriptor: KODA_EDIT_MOCK, ...threadMockTool('create'),
      parse(raw) {
        const obj = asRecord(raw);
        const mockId = mockIdOf(obj['mockId']);
        const edits = editsOf(obj['edits']);
        if (edits.some((e) => e.newText.includes(MASKED))) throw new ToolInputError('edits', `contains ${MASKED}`);
        // Refused here, so an oversized call answers the agent rather than meeting the route's body limit.
        const size = edits.reduce((sum, e) => sum + utf8Bytes(e.oldText) + utf8Bytes(e.newText), 0);
        if (size > MOCK_LIMITS.maxBytes) throw new ToolInputError('edits', 'total size');
        return { mockId, edits, ...noteOf(obj['note']) };
      },
      execute: async (ctx, input) => {
        const call = callRef(ctx);
        return publishedLine(await answer(() => this.mocks.edit(actorOf(ctx), call, input)));
      },
    };
    const list: AssistantTool<Record<string, never>> = {
      descriptor: KODA_LIST_MOCKS, ...threadMockTool('read'),
      parse: () => ({}),
      execute: async (ctx) => {
        const { threadId } = callRef(ctx);
        const mocks = await this.mocks.listForThread(mockScopeOf(ctx), threadId);
        if (mocks.length === 0) return 'no mocks in this thread';
        // The service answers the most recently updated mock first, so those are the ones kept.
        // Each line is masked alone: a title such as `TOKEN="` must not mask the lines after it. So the joined text is
        // fenced here rather than through `ctx.data`, which would mask it again as a whole.
        const lines = mocks.map((mock) => {
          const approved = mock.approvedVersion ? ` approved v${mock.approvedVersion}` : '';
          return maskSecrets(`${mock.id} ${mock.title} v${mock.latestVersion}${approved}`);
        });
        const token = randomBytes(8).toString('hex');
        return fitList(lines, (text) => fenceData(text, token));
      },
    };
    const get: AssistantTool<GetInput> = {
      descriptor: KODA_GET_MOCK, ...threadMockTool('read'),
      parse(raw) {
        const obj = asRecord(raw);
        const version = obj['version'];
        return {
          mockId: mockIdOf(obj['mockId']),
          ...(version === undefined ? {} : { version: versionOf(version) }),
          offset: offsetOf(obj['offset']),
        };
      },
      execute: async (ctx, { mockId, version, offset }) => {
        callRef(ctx);
        const { html, version: stored } = await answer(async () =>
          this.mocks.readHtml(await reachableScope(this.mocks, ctx, mockId), mockId, version));
        // Masked as a whole before it is cut, so no page boundary can part a secret from what gives it away.
        // Offsets and the total are positions in the masked text.
        const masked = maskSecrets(html);
        if (offset > masked.length) throw new ToolInputError('offset');
        const start = pageStart(masked, offset);
        const end = pageEnd(masked, start);
        // Fenced here rather than through `ctx.data`, which would mask the slice again and could change its length.
        const lines = [
          `mock ${mockId} v${stored}: chars ${start}-${end} of ${masked.length}${maskedNote(html, masked)}`,
          fenceData(masked.slice(start, end), randomBytes(8).toString('hex')),
          ...(end < masked.length ? [`more: call koda_get_mock with version ${stored} and offset ${end}`] : []),
        ];
        return lines.join('\n');
      },
      // mocks-core: mock HTML never travels in the audit row, so only the page's header is kept.
      stored: (content) => `${content.split('\n', 1)[0]}\n${PAGE_NOT_STORED}`,
    };
    this.registry.register(publish, edit, list, get);
  }
}

/** Only a thread call has a thread, a job and a call id; MCP has none of them. */
export function callRef({ projectId, threadId, jobId, toolCallId }: ToolContext): CallRef {
  if (threadId === null || jobId === null || toolCallId === null) throw new ToolActionError('mock tools need a thread');
  return { threadId, projectId, jobId, toolCallId };
}

export function actorOf({ actor }: ToolContext): Actor {
  return { type: isAgentPrincipal(actor) ? 'AGENT' : 'USER', id: actor.id };
}

/** What every mock tool declares: it acts in the calling thread, under that thread kind's key for the action. */
export function threadMockTool(action: MockAction): Pick<AssistantTool, 'key' | 'keyFor' | 'scope'> {
  return {
    scope: 'thread',
    key: mockKey({ kind: 'project' }, action),
    keyFor: (threadKind: ChatThreadKind) => mockKey({ kind: threadKind === 'WORKSPACE' ? 'workspace' : 'project' }, action),
  };
}

/** The door of the calling thread: its creator's own for a workspace thread, else the home project's. */
export function mockScopeOf({ threadKind, actor, projectId }: ToolContext): MockScope {
  return threadKind === 'WORKSPACE' ? { kind: 'workspace', userId: actor.id } : projectMockScope(projectId);
}

/**
 * The door for a call that names a mock, once the call may touch that mock. A project thread reaches the mocks of its
 * project's threads, which the services check. A workspace thread reaches its own alone, and the workspace door covers
 * every workspace thread of its person, so the thread is checked here; another's mock answers as a missing one.
 */
export async function reachableScope(mocks: Pick<MocksService, 'get'>, ctx: ToolContext, mockId: string): Promise<MockScope> {
  const scope = mockScopeOf(ctx);
  if (scope.kind === 'workspace' && (await mocks.get(scope, mockId)).threadId !== ctx.threadId) {
    throw new MockException(404, 'mocks.notFound');
  }
  return scope;
}

function publishedLine({ mockId, version, slug, bytes, outsideRefs }: Published): string {
  const line = `mock ${mockId} v${version}: ${slug} (${bytes} bytes)`;
  if (outsideRefs === 0) return line;
  const references = outsideRefs === 1 ? 'reference' : 'references';
  return `${line}\nnote: ${outsideRefs} ${references} to outside resources will not load`;
}

/** Runs one service call, turning its refusals into the ones the executor answers as data. */
async function answer<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw error instanceof MockException ? refusalOf(error) : error;
  }
}

function refusalOf(error: MockException): Error {
  const args = error.args ?? {};
  switch (error.prefix) {
    case 'mocks.notFound': return new NotFoundAppException({}, 'mocks.notFound');
    case 'mocks.invalidHtml': return new ToolInputError('html', String(args['reason']));
    case 'mocks.titleInvalid': return new ToolInputError('title', 'one line of visible text');
    case 'mocks.notThisThread': return new ToolInputError('mockId');
    // The service counts edits from 0; the agent counts them from 1.
    case 'mocks.editFailed':
      return new ToolActionError(`edit ${Number(args['index']) + 1} not applied: ${String(args['reason'])}; nothing was stored`);
    case 'mocks.archived': return new ToolActionError('mock is archived');
    case 'mocks.tooMany': return new ToolActionError(`this thread already has ${MOCK_LIMITS.activePerThread} mocks`);
    case 'mocks.versionExpired': return new ToolActionError('that version was removed to save space');
    default: return error;
  }
}

const utf8Bytes = (value: string): number => Buffer.byteLength(value, 'utf8');

/** The size limit of a document is in bytes, which the descriptor's `maxLength` (characters) does not bound. */
function htmlOf(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1) throw new ToolInputError('html');
  if (utf8Bytes(value) > MOCK_LIMITS.maxBytes) throw new ToolInputError('html', 'too large');
  if (value.includes(MASKED)) throw new ToolInputError('html', `contains ${MASKED}`);
  return value;
}

/**
 * All the lines in one data fence when that fits the result cap; else as many leading lines as fit, then a line
 * outside the fence counting the rest.
 */
function fitList(lines: readonly string[], fence: (text: string) => string): string {
  const render = (shown: number): string => {
    const fenced = fence(lines.slice(0, shown).join('\n'));
    return shown === lines.length ? fenced : `${fenced}\n${lines.length - shown} more mocks not shown`;
  };
  const whole = render(lines.length);
  if (utf8Bytes(whole) <= RESULT_CAP_BYTES) return whole;
  let low = 0;
  let high = lines.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (utf8Bytes(render(middle)) <= RESULT_CAP_BYTES) low = middle;
    else high = middle - 1;
  }
  return render(low);
}

function text(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) throw new ToolInputError(field);
  return value;
}

const mockIdOf = (value: unknown): string => text(value, 'mockId', 1, MOCK_ID_MAX);

const noteOf = (value: unknown): { note?: string } =>
  value === undefined ? {} : { note: text(value, 'note', 0, MOCK_LIMITS.noteMax) };

function versionOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new ToolInputError('version');
  return value;
}

function offsetOf(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new ToolInputError('offset');
  return value;
}

const placeholders = (value: string): number => value.split(MASKED).length - 1;

/** The header's count of the values this read masked; empty when it masked none. */
function maskedNote(stored: string, masked: string): string {
  const count = placeholders(masked) - placeholders(stored);
  return count > 0 ? `, ${count} masked` : '';
}

/** `offset`, moved back one when it lands on the low half of a surrogate pair. */
function pageStart(html: string, offset: number): number {
  return offset > 0 && (html.codePointAt(offset - 1) ?? 0) > 0xffff ? offset - 1 : offset;
}

/** The end (exclusive) of the page at `offset`, moved back one when it would part a surrogate pair. */
function pageEnd(html: string, offset: number): number {
  const end = Math.min(offset + MOCK_LIMITS.getPageChars, html.length);
  // A code point above U+FFFF read at `end - 1` is a pair whose low half is at `end`.
  return end < html.length && (html.codePointAt(end - 1) ?? 0) > 0xffff ? end - 1 : end;
}

function editsOf(value: unknown): MockEdit[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MOCK_LIMITS.maxEdits) throw new ToolInputError('edits');
  return value.map((entry: unknown) => {
    const edit = asRecord(entry);
    return {
      oldText: text(edit['oldText'], 'oldText', 1, MOCK_LIMITS.editTextMax),
      newText: text(edit['newText'], 'newText', 0, MOCK_LIMITS.editTextMax),
    };
  });
}
