import { Injectable, type OnModuleInit } from '@nestjs/common';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { isAgentPrincipal } from '../../../auth/principal/koda-principal.types';
import { MockException } from '../../mocks/mock.exception';
import { MOCK_LIMITS, type MockEdit } from '../../mocks/mock-rules';
import { MocksService, type Actor, type CallRef, type Published } from '../../mocks/mocks.service';
import { AssistantToolRegistry } from '../assistant-tool.registry';
import { KODA_EDIT_MOCK, KODA_GET_MOCK, KODA_LIST_MOCKS, KODA_PUBLISH_MOCK } from '../koda-tool-descriptors';
import { ToolActionError, ToolInputError, type AssistantTool, type ToolContext } from '../assistant-tool.types';
import { asRecord } from './tool-input';

/** The descriptor's bound on `mockId`. */
const MOCK_ID_MAX = 64;

interface PublishInput { title: string; html: string; mockId?: string; note?: string }
interface EditInput { mockId: string; edits: MockEdit[]; note?: string }
interface GetInput { mockId: string; version?: number }

/**
 * mocks-core: the four mock tools of a REPO or PROJECT thread. None is of kind `write`: a mock is a preview file, so
 * it is stored at once. The service writes the audit entry inside the executor's action context.
 */
@Injectable()
export class MockTools implements OnModuleInit {
  constructor(private readonly registry: AssistantToolRegistry, private readonly mocks: MocksService) {}

  onModuleInit(): void {
    const publish: AssistantTool<PublishInput> = {
      descriptor: KODA_PUBLISH_MOCK, key: 'mock.create',
      parse(raw) {
        const obj = asRecord(raw);
        return {
          title: text(obj['title'], 'title', 1, MOCK_LIMITS.titleMax),
          html: text(obj['html'], 'html', 1, MOCK_LIMITS.maxBytes),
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
      descriptor: KODA_EDIT_MOCK, key: 'mock.create',
      parse(raw) {
        const obj = asRecord(raw);
        return { mockId: mockIdOf(obj['mockId']), edits: editsOf(obj['edits']), ...noteOf(obj['note']) };
      },
      execute: async (ctx, input) => {
        const call = callRef(ctx);
        return publishedLine(await answer(() => this.mocks.edit(actorOf(ctx), call, input)));
      },
    };
    const list: AssistantTool<Record<string, never>> = {
      descriptor: KODA_LIST_MOCKS, key: 'mock.read',
      parse: () => ({}),
      execute: async (ctx) => {
        const { projectId, threadId } = callRef(ctx);
        const mocks = await this.mocks.listForThread(projectId, threadId);
        if (mocks.length === 0) return 'no mocks in this thread';
        return mocks.map((mock) => ctx.data(`${mock.id} ${mock.title} v${mock.latestVersion}`)).join('\n');
      },
    };
    const get: AssistantTool<GetInput> = {
      descriptor: KODA_GET_MOCK, key: 'mock.read',
      parse(raw) {
        const obj = asRecord(raw);
        const version = obj['version'];
        return {
          mockId: mockIdOf(obj['mockId']),
          ...(version === undefined ? {} : { version: versionOf(version) }),
        };
      },
      execute: async (ctx, { mockId, version }) => {
        const { projectId } = callRef(ctx);
        const { html } = await answer(() => this.mocks.readHtml(projectId, mockId, version));
        return ctx.data(html);
      },
    };
    this.registry.register(publish, edit, list, get);
  }
}

/** Only a thread call has a thread, a job and a call id; MCP has none of them. */
function callRef({ projectId, threadId, jobId, toolCallId }: ToolContext): CallRef {
  if (threadId === null || jobId === null || toolCallId === null) throw new ToolActionError('mock tools need a thread');
  return { threadId, projectId, jobId, toolCallId };
}

function actorOf({ actor }: ToolContext): Actor {
  return { type: isAgentPrincipal(actor) ? 'AGENT' : 'USER', id: actor.id };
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
