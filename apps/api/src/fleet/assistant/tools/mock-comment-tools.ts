import { randomBytes } from 'node:crypto';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { isAgentPrincipal } from '../../../auth/principal/koda-principal.types';
import { MockException } from '../../mocks/mock.exception';
import { anchorLabel, MOCK_COMMENT_LIMITS } from '../../mocks/mock-comment-rules';
import { MockCommentsService, type CommentActor, type CommentView } from '../../mocks/mock-comments.service';
import { MocksService } from '../../mocks/mocks.service';
import { RESULT_CAP_BYTES } from '../assistant-tool.executor';
import { AssistantToolRegistry } from '../assistant-tool.registry';
import { fenceData, maskSecrets } from '../assistant-tool-safety';
import { KODA_LIST_MOCK_COMMENTS, KODA_REPLY_MOCK_COMMENT } from '../koda-mock-tool-descriptors';
import { ToolActionError, ToolInputError, type AssistantTool, type ToolContext } from '../assistant-tool.types';
import { callRef, mockScopeOf, reachableScope, threadMockTool } from './mock-tools';
import { asRecord } from './tool-input';

/** The descriptor's bound on `mockId` and `commentId`. */
const ID_MAX = 64;
const REPLIES_SHOWN_MAX = 10;
const LATER_LINE_INDENT = '    ';
/** For a comment whose whole view would pass the result cap with the longer indent. */
const SHORT_INDENT = '\t';
/** Room kept under the result cap for the header line, the `more:` line and their newlines. */
const FRAME_BYTES = 512;

interface ListInput { mockId: string; open: boolean; page: number; commentId?: string }
/** At least one of `body` and `resolve` is set; the parser refuses a call with neither. */
interface ReplyInput { commentId: string; body?: string; resolve: boolean }

/** mock-comments: the comment tools of a thread. None is of kind `write`, as no mock tool is. */
@Injectable()
export class MockCommentTools implements OnModuleInit {
  private readonly logger = new Logger(MockCommentTools.name);

  constructor(
    private readonly registry: AssistantToolRegistry,
    private readonly comments: MockCommentsService,
    private readonly mocks: MocksService,
  ) {}

  onModuleInit(): void {
    const list: AssistantTool<ListInput> = {
      descriptor: KODA_LIST_MOCK_COMMENTS, ...threadMockTool('read'),
      parse: listInputOf,
      execute: async (ctx, { mockId, open, page, commentId }) => {
        callRef(ctx);
        const all = await answer(async () => this.comments.list(await reachableScope(this.mocks, ctx, mockId), mockId));
        const token = randomBytes(8).toString('hex');
        if (commentId !== undefined) return fullComment(mockId, all, commentId, token);
        const shown = open ? all.filter((comment) => !comment.deleted && comment.resolvedAt === null) : all;
        return listPage(mockId, shown, { open, page }, token);
      },
    };
    const reply: AssistantTool<ReplyInput> = {
      descriptor: KODA_REPLY_MOCK_COMMENT, ...threadMockTool('comment'),
      parse: replyInputOf,
      execute: (ctx, input) => this.answerComment(ctx, input),
    };
    this.registry.register(list, reply);
  }

  /** Replies, resolves, or both: the reply first, so a comment is never resolved without the answer given for it. */
  private async answerComment(ctx: ToolContext, { commentId, body, resolve }: ReplyInput): Promise<string> {
    callRef(ctx);
    const actor = commentActorOf(ctx);
    const scope = mockScopeOf(ctx);
    // Decided on an unlocked read, so a comment this call may not touch never takes its mock's lock.
    const { mockId, version } = await answer(async () => {
      const found = await this.comments.locate(scope, commentId);
      await reachableScope(this.mocks, ctx, found.mockId);
      return found;
    });
    const markResolved = () => answer(() => this.comments.setResolved(actor, scope, commentId, true));
    if (body === undefined) {
      await markResolved();
      return `comment ${commentId}: resolved`;
    }
    const created = await answer(() => this.comments.create(actor, scope, mockId, { version, body, parentId: commentId }));
    const replied = `reply ${created.id} on comment ${commentId}`;
    if (!resolve) return replied;
    try {
      await markResolved();
    } catch (error) {
      // The reply is stored, so the answer must say so: a retry of the whole call would add it twice.
      throw new ToolActionError(`reply ${created.id} stored; resolve failed: ${this.reasonOf(error)}`);
    }
    return `${replied}; resolved`;
  }

  /** Why a resolve failed, in words the agent may read. An unexpected failure is logged and not quoted. */
  private reasonOf(error: unknown): string {
    if (error instanceof ToolActionError) return error.text;
    if (error instanceof ToolInputError) return error.detail ?? error.reason;
    if (error instanceof NotFoundAppException) return 'comment not found';
    this.logger.error('resolving a mock comment after its reply failed', error instanceof Error ? error.stack : String(error));
    return 'unexpected error';
  }
}

/** A thread's tool call carries its requester's identity, so under a person it is the assistant that writes. */
function commentActorOf({ actor }: ToolContext): CommentActor {
  return { type: isAgentPrincipal(actor) ? 'AGENT' : 'ASSISTANT', id: actor.id };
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
  switch (error.prefix) {
    case 'mocks.notFound':
    case 'mocks.commentNotFound': return new NotFoundAppException({}, error.prefix);
    case 'mocks.archived': return new ToolActionError('mock is archived');
    case 'mocks.commentTooMany':
      return new ToolActionError(`this mock already has ${MOCK_COMMENT_LIMITS.perMock} comments`);
    case 'mocks.commentInvalid': return invalidField(error.args?.['field']) ?? error;
    default: return error;
  }
}

/** The service names the field of its own call: a reply's `parentId` and a resolve's `commentId` are both ours. */
function invalidField(field: unknown): ToolInputError | null {
  if (field === 'body') return new ToolInputError('body');
  if (field === 'parentId') return new ToolInputError('commentId', 'reply to the top-level comment');
  if (field === 'commentId') return new ToolInputError('commentId', 'only a top-level comment can be resolved');
  return null;
}

/**
 * One page of the list. A page holds at most `listPage` top-level comments, and fewer when their text would pass the
 * result cap; the pages are cut from the whole list, so the same comments give the same pages on every call.
 */
function listPage(
  mockId: string,
  comments: readonly CommentView[],
  asked: { open: boolean; page: number },
  token: string,
): string {
  const fence = (groups: readonly string[]): string => fenceData(groups.join('\n'), token);
  const fits = (groups: readonly string[]): boolean => Buffer.byteLength(fence(groups), 'utf8') <= RESULT_CAP_BYTES - FRAME_BYTES;
  const pages = comments
    .map((comment) => groupOf(comment, fits))
    .reduce<string[][]>((done, group) => {
      const last = done.at(-1);
      const joins = last !== undefined && last.length < MOCK_COMMENT_LIMITS.listPage && fits([...last, group]);
      return joins ? [...done.slice(0, -1), [...last, group]] : [...done, [group]];
    }, []);
  const total = Math.max(1, pages.length);
  // The open list shrinks as comments are resolved, so a page that is gone is not the agent's mistake.
  if (asked.page > total && !asked.open) throw new ToolInputError('page');
  const page = Math.min(asked.page, total);

  const header = `mock ${mockId}: ${comments.length} comments, page ${page} of ${total}`;
  const groups = pages[page - 1];
  if (groups === undefined) return header;
  const left = pages.slice(page).reduce((sum, rest) => sum + rest.length, 0);
  const more = page < total ? [moreLine(asked.open, left, page + 1)] : [];
  // Fenced here rather than through `ctx.data`, which would mask the joined text again as a whole.
  return [header, fence(groups), ...more].join('\n');
}

function moreLine(open: boolean, left: number, next: number): string {
  if (!open) return `more: call koda_list_mock_comments with page ${next}`;
  return (
    `more: ${left} more open comments. If you resolved the ones above, call koda_list_mock_comments with open true ` +
    `and page 1 again; otherwise use page ${next}.`
  );
}

/** A top-level comment and as many of its newest replies as are allowed and fit a page. */
function groupOf(comment: CommentView, fits: (groups: readonly string[]) => boolean): string {
  const shown = comment.deleted ? '' : cutText(maskSecrets(comment.body), comment.id);
  const top = lineOf(topHead(comment), shown, LATER_LINE_INDENT);
  const replies = comment.replies
    .slice(-REPLIES_SHOWN_MAX)
    .map((reply) => lineOf(replyHead(reply), cutText(maskSecrets(reply.body), reply.id), LATER_LINE_INDENT));
  const render = (count: number): string => {
    const left = comment.replies.length - count;
    const earlier = left > 0 ? [`  ... ${left} earlier replies; pass commentId ${comment.id} to read them`] : [];
    return [top, ...earlier, ...replies.slice(replies.length - count)].join('\n');
  };
  let count = replies.length;
  while (count > 0 && !fits([render(count)])) count -= 1;
  return render(count);
}

/**
 * One comment with its bodies uncut, named by its own id or a reply's. A reply that was asked for is always shown;
 * the others are added newest first while they fit the result cap. Each line is masked and formatted once, and only
 * its size is added up, so the work does not grow with the number of replies left out.
 */
function fullComment(mockId: string, comments: readonly CommentView[], commentId: string, token: string): string {
  const comment = comments.find((top) => top.id === commentId || top.replies.some((reply) => reply.id === commentId));
  if (!comment) throw new NotFoundAppException({}, 'mocks.commentNotFound');
  const { replies } = comment;
  const total = replies.length;
  const asked = replies.findIndex((reply) => reply.id === commentId);
  const showing = asked < 0 ? '' : `, showing reply ${commentId}`;
  const header = `mock ${mockId}: comment ${comment.id}, ${total} replies${showing}`;
  const gapLine = (count: number): string =>
    asked < 0 ? `  ... ${count} earlier replies not shown` : `  ... ${count} replies not shown`;

  /* A line's size inside the fence: after the fence's escaping, and with the newline that follows it. */
  const frame = Buffer.byteLength(fenceData('', token), 'utf8');
  const sizeOf = (line: string): number => Buffer.byteLength(fenceData(line, token), 'utf8') - frame + 1;
  // The last line has no newline after it, hence `frame - 1`. A requested reply can leave a gap on each side.
  const gapRoom = (asked < 0 ? 1 : 2) * sizeOf(gapLine(total));
  const budget = RESULT_CAP_BYTES - Buffer.byteLength(`${header}\n`, 'utf8') - (frame - 1) - gapRoom;

  const head = topHead(comment);
  const body = comment.deleted ? '' : maskSecrets(comment.body);
  const reply = replies[asked];
  const wanted = reply && { head: replyHead(reply), body: maskSecrets(reply.body) };
  const first = (shown: string, indent: string): string[] =>
    [lineOf(head, shown, indent), ...(wanted ? [lineOf(wanted.head, wanted.body, indent)] : [])];
  const sum = (lines: readonly string[]): number => lines.reduce((bytes, line) => bytes + sizeOf(line), 0);

  const indent = sum(first(body, LATER_LINE_INDENT)) <= budget ? LATER_LINE_INDENT : SHORT_INDENT;
  // A long top-level body and a long reply can pass the cap together. The reply asked for stays whole, and the
  // top-level body is cut with the marker that says how to read it.
  const cutTop = wanted !== undefined && sum(first(body, indent)) > budget;
  const [top = '', requested] = first(cutTop ? cutText(body, comment.id) : body, indent);

  const shown = new Map<number, string>(requested === undefined ? [] : [[asked, requested]]);
  let used = sum([top, ...shown.values()]);
  for (let index = total - 1; index >= 0; index -= 1) {
    const other = replies[index];
    if (index === asked || other === undefined) continue;
    const line = lineOf(replyHead(other), maskSecrets(other.body), indent);
    used += sizeOf(line);
    if (used > budget) break;
    shown.set(index, line);
  }

  const lines = [top];
  let next = 0;
  for (const [index, line] of [...shown].sort(([a], [b]) => a - b)) {
    if (index > next) lines.push(gapLine(index - next));
    lines.push(line);
    next = index + 1;
  }
  if (next < total) lines.push(gapLine(total - next));
  return `${header}\n${fenceData(lines.join('\n'), token)}`;
}

/*
 * The head of a line and the body after it are masked apart. Masked together, an element named `password-input` would
 * read as a secret's key and hide the first word of the comment on it.
 */
function topHead(comment: CommentView): string {
  const { id, version } = comment;
  if (comment.deleted) return `[${id}] v${version} deleted`;
  const state = comment.resolvedAt === null ? 'open' : 'resolved';
  return maskSecrets(`[${id}] v${version} ${state} by ${authorOf(comment)}, ${anchorLabel(comment.anchor)}`);
}

const replyHead = (reply: CommentView): string => `  ${maskSecrets(`[${reply.id}] by ${authorOf(reply)}`)}`;

/** A head and its body, the body's later lines indented so none can pass for another comment. A deleted one has none. */
function lineOf(head: string, body: string, indent: string): string {
  return body === '' ? head : `${head}: ${body.replaceAll('\n', `\n${indent}`)}`;
}

const authorOf = ({ author }: CommentView): string => `${author.type.toLowerCase()}:${author.id}`;

/** A masked body as listed. It is masked before it is cut, so a cut cannot part a secret from what gives it away. */
function cutText(masked: string, commentId: string): string {
  const characters = Array.from(masked);
  const max = MOCK_COMMENT_LIMITS.listBodyMax;
  if (characters.length <= max) return masked;
  return `${characters.slice(0, max).join('')} [cut; pass commentId ${commentId} to read it in full]`;
}

function listInputOf(raw: unknown): ListInput {
  const obj = asRecord(raw);
  const mockId = idOf(obj['mockId'], 'mockId');
  // One comment is asked for by id: `open` and `page` choose among many, and are ignored.
  if (obj['commentId'] !== undefined) return { mockId, open: false, page: 1, commentId: idOf(obj['commentId'], 'commentId') };
  return { mockId, open: openOf(obj['open']), page: pageOf(obj['page']) };
}

function textOf(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) throw new ToolInputError(field);
  return value;
}

const idOf = (value: unknown, field: string): string => textOf(value, field, ID_MAX);

function openOf(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new ToolInputError('open');
  return value;
}

function replyInputOf(raw: unknown): ReplyInput {
  const obj = asRecord(raw);
  const commentId = idOf(obj['commentId'], 'commentId');
  const body = obj['body'] === undefined ? undefined : textOf(obj['body'], 'body', MOCK_COMMENT_LIMITS.bodyMax);
  const resolve = obj['resolve'] ?? false;
  if (typeof resolve !== 'boolean') throw new ToolInputError('resolve');
  if (body === undefined && !resolve) throw new ToolInputError('body', 'give a body, resolve: true, or both');
  return { commentId, resolve, ...(body === undefined ? {} : { body }) };
}

function pageOf(value: unknown): number {
  if (value === undefined) return 1;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new ToolInputError('page');
  return value;
}
