import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import type { Readable } from 'node:stream';
import { CHAT_THREAD_REPOSITORY, type ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import type { MockDto } from './dto/mock.dto';
import { MockException } from './mock.exception';
import { MocksService, type MockSummary, type VersionSummary } from './mocks.service';

/** A version path parameter: digits only, and a positive 32-bit integer once read. */
const VERSION_PATH = /^[1-9][0-9]{0,9}$/;
const MAX_VERSION = 2_147_483_647;

/** The bytes of one version, with the file name they download as. */
export interface MockContent {
  fileName: string;
  bytes: number;
  body: Readable;
}

/**
 * The HTTP reads of mocks. `MocksService` fences by project only, so this adds the thread read rule: a mock is
 * visible when its thread is visible in the project's scope, as a thread image is.
 */
@Injectable()
export class MockReadService {
  constructor(
    private readonly mocks: MocksService,
    @Inject(CHAT_THREAD_REPOSITORY) private readonly threads: Pick<ChatThreadRepository, 'get'>,
  ) {}

  async listForThread(projectId: string, threadId: string): Promise<MockDto[]> {
    if (!(await this.seesThread(projectId, threadId))) throw new NotFoundAppException({}, 'threads.notFound');
    return (await this.mocks.listForThread(projectId, threadId)).map(toDto);
  }

  async get(projectId: string, mockId: string): Promise<MockDto> {
    return toDto(await this.requireVisible(projectId, mockId));
  }

  async readContent(projectId: string, mockId: string, rawVersion: string): Promise<MockContent> {
    const version = Number(rawVersion);
    if (!VERSION_PATH.test(rawVersion) || version > MAX_VERSION) {
      throw new ValidationAppException({ reason: 'version' }, 'mocks.input');
    }
    const { slug } = await this.requireVisible(projectId, mockId);
    const { bytes, body } = await this.mocks.readContent(projectId, mockId, version);
    // The slug is [a-z0-9-] only, so the file name needs no escaping in a header.
    return { fileName: `${slug}-v${version}.html`, bytes, body };
  }

  private async requireVisible(projectId: string, mockId: string): Promise<MockSummary & { versions: VersionSummary[] }> {
    const mock = await this.mocks.get(projectId, mockId);
    // A hidden thread answers as a missing mock, so the id says nothing about the thread.
    if (!(await this.seesThread(projectId, mock.threadId))) throw new MockException(404, 'mocks.notFound');
    return mock;
  }

  private async seesThread(projectId: string, threadId: string): Promise<boolean> {
    return (await this.threads.get({ kind: 'project', projectId }, threadId)) !== null;
  }
}

function toDto({ versions, ...mock }: MockSummary & { versions: VersionSummary[] }): MockDto {
  return { ...mock, versions: versions.map(({ jobId: _jobId, ...version }) => version) };
}
