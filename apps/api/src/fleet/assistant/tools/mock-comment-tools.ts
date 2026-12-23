import { randomBytes } from 'node:crypto';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { MockException } from '../../mocks/mock.exception';
import { anchorLabel, MOCK_COMMENT_LIMITS } from '../../mocks/mock-comment-rules';
import { MockCommentsService, type CommentView } from '../../mocks/mock-comments.service';
import { RESULT_CAP_BYTES } from '../assistant-tool.executor';
import { AssistantToolRegistry } from '../assistant-tool.registry';
import { fenceData, maskSecrets } from '../assistant-tool-safety';
import { KODA_LIST_MOCK_COMMENTS, KODA_REPLY_MOCK_COMMENT } from '../koda-mock-tool-descriptors';
import { ToolActionError, ToolInputError, type AssistantTool, type ToolContext } from '../assistant-tool.types';
import { actorOf, callRef } from './mock-tools';
import { asRecord } from './tool-input';

/** The descriptor's bound on `mockId` and `commentId`. */
const ID_MAX = 64;
const REPLIES_SHOWN_MAX = 10;
const CUT_MARK = ' [cut]';
const LATER_LINE_INDENT = '    ';
/** Room kept under the result cap for the header line, the `more:` line and their newlines. */
const FRAME_BYTES = 512;

interface ListInput { mockId: string; open: boolean; page: number }
/** At least one of `body` and `resolve` is set; the parser refuses a call with neither. */
interface ReplyInput { commentId: string; body?: string; resolve: boolean }

/** mock-comments: the comment tools of a REPO or PROJECT thread. None is of kind `write`, as no mock tool is. */
@Injectable()
export class MockCommentTools implements OnModuleInit {
  private readonly logger = new Logger(MockCommentTools.name);

  constructor(private readonly registry: AssistantToolRegistry, private readonly comments: MockCommentsService) {}

  onModuleInit(): void {
    const list: AssistantTool<ListInput> = {
      descriptor: KODA_LIST_MOCK_COMMENTS, key: 'mock.read',
      parse(raw) {
        const obj = asRecord(raw);
        return { mockId: idOf(obj['mockId'], 'mockId'), open: openOf(obj['open']), page: pageOf(obj['page']) };
      },
      execute: async (ctx, { mockId, open, page }) => {
        const { projectId } = callRef(ctx);
        const all = await answer(() => this.comments.list(projectId, mockId));
        const shown = open ? all.filter((comment) => !comment.deleted && comment.resolvedAt === null) : all;
        return listPage(mockId, shown, page, randomBytes(8).toString('hex'));
      },
    };
    const reply: AssistantTool<ReplyInput> = {
      descriptor: KODA_REPLY_MOCK_COMMENT, key: 'mock.comment',
      parse: replyInputOf,
      execute: (ctx, input) => this.answerComment(ctx, input),
    };
    this.registry.register(list, reply);
  }

  /** Replies, resolves, or both: the reply first, so a comment is never resolved without the answer given for it. */
  private async answerComment(ctx: ToolContext, { commentId, body, resolve }: ReplyInput): Promise<string> {
    const { projectId } = callRef(ctx);
    const actor = actorOf(ctx);
    const markResolved = () => answer(() => this.comments.setResolved(actor, projectId, commentId, true));
    if (body === undefined) {
      await markResolved();
      return `comment ${commentId}: resolved`;
    }
    const created = await answer(async () => {
      const { mockId, version } = await this.comments.locate(projectId, commentId);
      return this.comments.create(actor, projectId, mockId, { version, body, parentId: commentId });
    });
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
function listPage(mockId: string, comments: readonly CommentView[], page: number, token: string): string {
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
  if (page > total) throw new ToolInputError('page');

  const header = `mock ${mockId}: ${comments.length} comments, page ${page} of ${total}`;
  const groups = pages[page - 1];
  if (groups === undefined) return header;
  const more = page < total ? [`more: call koda_list_mock_comments with page ${page + 1}`] : [];
  // Fenced here rather than through `ctx.data`, which would mask the joined text again as a whole.
  return [header, fence(groups), ...more].join('\n');
}

/** A top-level comment and as many of its first replies as are allowed and fit a page. */
function groupOf(comment: CommentView, fits: (groups: readonly string[]) => boolean): string {
  const top = topLine(comment);
  const replies = comment.replies.slice(0, REPLIES_SHOWN_MAX).map(replyLine);
  const render = (count: number): string => {
    const left = comment.replies.length - count;
    return [top, ...replies.slice(0, count), ...(left > 0 ? [`  ... ${left} more replies`] : [])].join('\n');
  };
  let count = replies.length;
  while (count > 0 && !fits([render(count)])) count -= 1;
  return render(count);
}

/*
 * The head of a line and the body after it are masked apart. Masked together, an element named `password-input` would
 * read as a secret's key and hide the first word of the comment on it.
 */
function topLine(comment: CommentView): string {
  const { id, version } = comment;
  if (comment.deleted) return `[${id}] v${version} deleted`;
  const state = comment.resolvedAt === null ? 'open' : 'resolved';
  const head = `[${id}] v${version} ${state} by ${authorOf(comment)}, ${anchorLabel(comment.anchor)}`;
  return `${maskSecrets(head)}: ${bodyOf(comment.body)}`;
}

function replyLine(reply: CommentView): string {
  return `  ${maskSecrets(`[${reply.id}] by ${authorOf(reply)}`)}: ${bodyOf(reply.body)}`;
}

const authorOf = ({ author }: CommentView): string => `${author.type.toLowerCase()}:${author.id}`;

/**
 * A comment's body as listed: masked before it is cut, so a cut cannot part a secret from what gives it away, and with
 * its later lines indented, so none can pass for another comment.
 */
function bodyOf(body: string): string {
  const characters = Array.from(maskSecrets(body));
  const max = MOCK_COMMENT_LIMITS.listBodyMax;
  const cut = characters.length > max ? `${characters.slice(0, max).join('')}${CUT_MARK}` : characters.join('');
  return cut.replaceAll('\n', `\n${LATER_LINE_INDENT}`);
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
