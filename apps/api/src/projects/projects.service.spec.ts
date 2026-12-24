import type { Mock, Mocked } from 'vitest';
import { HttpException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { ProjectsService } from './projects.service';
import { ProjectAccessService } from './project-access.service';
import type { PermissionService } from '../permissions/permission.service';
import { RagService } from '../rag/rag.service';
import {
  NotFoundAppException,
  ForbiddenAppException,
  ValidationAppException,
} from '@nathapp/nestjs-common';
import { ConflictAppException } from '../common/exceptions/conflict-app.exception';
import type { IProjectRepository } from './domain/project.domain';
import { AuditRecorder } from '../audit/audit-recorder.service';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { AfterCommitService, AfterCommitTask } from '../permissions/after-commit.service';
import { PROJECT_SOFT_DELETED } from './project-events';
import type { UpdateProjectDto } from './dto/update-project.dto';

/** The rejection of `promise`, or undefined when it resolved. */
async function rejectionOf(promise: Promise<unknown>): Promise<HttpException | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    if (error instanceof HttpException) return error;
    throw error;
  }
}

describe('ProjectsService', () => {
  let service: ProjectsService;
  let ragService: Mocked<RagService>;
  let mockProjectRepo: any;
  let can: Mock;
  let permissions: PermissionService;
  let afterCommit: { defer: Mock };
  let events: { emitAsync: Mock };
  const recordedEntries: unknown[] = [];
  const mockAudit = {
    isInTransaction: vi.fn(() => false),
    audited: vi.fn(async (fn: () => Promise<unknown>, entriesOf: (result: unknown) => unknown) => {
      const result = await fn();
      recordedEntries.push(entriesOf(result));
      return result;
    }),
  };

  beforeEach(() => {
    recordedEntries.length = 0;
    mockAudit.isInTransaction.mockReset().mockReturnValue(false);
    mockAudit.audited.mockReset().mockImplementation(async (fn, entriesOf) => {
      const result = await fn();
      recordedEntries.push(entriesOf(result));
      return result;
    });
    mockProjectRepo = {
      findBySlug: vi.fn(),
      findByKey: vi.fn(),
      findAll: vi.fn(),
      createProject: vi.fn(),
      updateBySlug: vi.fn(),
      // Review B3: the settings decision reads the project under the write transaction's row lock.
      lockBySlug: vi.fn(),
      softDeleteById: vi.fn(),
      findAllIds: vi.fn(),
      findMembershipRole: vi.fn(),
      isAgentOnRoster: vi.fn(),
    };

    ragService = {
      deleteAllBySourceType: vi.fn(),
      clearProjectCaches: vi.fn(),
    } as any;

    // US-001: every delete emits PROJECT_SOFT_DELETED after the commit; no scope is open by default.
    afterCommit = { defer: vi.fn(() => false) };
    events = { emitAsync: vi.fn().mockResolvedValue([]) };

    // US-001: project access is `project.read`; each case below answers it through this double.
    can = vi.fn(async () => ({ allowed: true, reason: 'granted' }));
    permissions = { can } as unknown as PermissionService;

    service = new ProjectsService(
      mockProjectRepo as any,
      ragService,
      undefined,
      new ProjectAccessService(mockProjectRepo as any, permissions),
      mockAudit as unknown as AuditRecorder,
      afterCommit as unknown as AfterCommitService,
      events as unknown as EventEmitter2,
    );
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('update', () => {
    const mockProject = {
      id: 'project-1',
      slug: 'test-project',
      name: 'Test Project',
      key: 'TP',
      description: 'A test project',
      gitRemoteUrl: null,
      autoIndexOnClose: true,
      autoAssign: 'OFF',
      ciWebhookToken: null,
      graphifyEnabled: true,
      graphifyLastImportedAt: null,
      deletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    it('records an update entry without a summary for an empty patch', async () => {
      mockProjectRepo.findBySlug.mockResolvedValue(mockProject);
      mockProjectRepo.updateBySlug.mockResolvedValue(mockProject);

      await service.update('test-project', {});

      expect(recordedEntries).toEqual([{
        key: 'project.update', resourceType: 'project', resourceId: 'project-1', projectId: 'project-1', summary: undefined,
      }]);
    });

    it('records sorted field names without project values', async () => {
      mockProjectRepo.findBySlug.mockResolvedValue(mockProject);
      mockProjectRepo.updateBySlug.mockResolvedValue({ ...mockProject, name: 'Renamed', description: 'd' });

      await service.update('test-project', { name: 'Renamed', description: 'd' });

      expect(recordedEntries).toEqual([{
        key: 'project.update', resourceType: 'project', resourceId: 'project-1', projectId: 'project-1', summary: 'fields: description, name',
      }]);
      expect(JSON.stringify(recordedEntries)).not.toContain('Renamed');
    });

    it('summarizes CI token patches by field name only', async () => {
      mockProjectRepo.findBySlug.mockResolvedValue(mockProject);
      mockProjectRepo.updateBySlug.mockResolvedValue({ ...mockProject, ciWebhookToken: 'random-secret-token' });

      await service.update('test-project', { ciWebhookToken: 'random-secret-token' });

      expect(recordedEntries[0]).toMatchObject({
        key: 'project.update', resourceType: 'project', resourceId: 'project-1', projectId: 'project-1', summary: 'fields: ciWebhookToken',
      });
      expect(JSON.stringify(recordedEntries)).not.toContain('random-secret-token');
    });

    it('should call deleteAllBySourceType when graphifyEnabled changes from true to false', async () => {
      mockProjectRepo.findBySlug.mockResolvedValueOnce(mockProject);
      mockProjectRepo.updateBySlug.mockResolvedValueOnce({
        ...mockProject,
        graphifyEnabled: false,
      });

      await service.update('test-project', { graphifyEnabled: false });

      expect(ragService.deleteAllBySourceType).toHaveBeenCalledWith(
        'project-1',
        'code'
      );
    });

    it('should not call deleteAllBySourceType when graphifyEnabled is not present in update payload', async () => {
      mockProjectRepo.findBySlug.mockResolvedValueOnce(mockProject);
      mockProjectRepo.updateBySlug.mockResolvedValueOnce(mockProject);

      await service.update('test-project', { name: 'Updated Name' });

      expect(ragService.deleteAllBySourceType).not.toHaveBeenCalled();
    });

    it('should not call deleteAllBySourceType when graphifyEnabled changes from false to true', async () => {
      const projectWithGraphifyDisabled = {
        ...mockProject,
        graphifyEnabled: false,
      };
      mockProjectRepo.findBySlug.mockResolvedValueOnce(projectWithGraphifyDisabled);
      mockProjectRepo.updateBySlug.mockResolvedValueOnce(mockProject);

      await service.update('test-project', { graphifyEnabled: true });

      expect(ragService.deleteAllBySourceType).not.toHaveBeenCalled();
    });

    it('should not call deleteAllBySourceType when graphifyEnabled is true in both current and update payload', async () => {
      mockProjectRepo.findBySlug.mockResolvedValueOnce(mockProject);
      mockProjectRepo.updateBySlug.mockResolvedValueOnce(mockProject);

      await service.update('test-project', { graphifyEnabled: true });

      expect(ragService.deleteAllBySourceType).not.toHaveBeenCalled();
    });

    it('should log at warn level when deleteAllBySourceType throws, and not re-throw', async () => {
      mockProjectRepo.findBySlug.mockResolvedValueOnce(mockProject);
      mockProjectRepo.updateBySlug.mockResolvedValueOnce({
        ...mockProject,
        graphifyEnabled: false,
      });
      ragService.deleteAllBySourceType.mockRejectedValueOnce(
        new Error('RAG service error')
      );

      const warnSpy = vi.spyOn(service['logger'], 'warn');

      const result = await service.update('test-project', {
        graphifyEnabled: false,
      });

      expect(ragService.deleteAllBySourceType).toHaveBeenCalledWith(
        'project-1',
        'code'
      );
      expect(warnSpy).toHaveBeenCalled();
      expect(result).toBeDefined();

      warnSpy.mockRestore();
    });

    it('should throw NotFoundAppException when project is not found', async () => {
      mockProjectRepo.findBySlug.mockResolvedValueOnce(null);

      await expect(
        service.update('non-existent', { name: 'Updated' })
      ).rejects.toThrow(NotFoundAppException);
    });

    // US-001 (fleet S5b): `brief` rides the existing PATCH. An empty string is
    // stored as given, and `null` clears the column; a request that omits the
    // field must leave it untouched (undefined, so Prisma skips the column).
    it('forwards a brief — including the empty string — to updateBySlug and returns it', async () => {
      mockProjectRepo.findBySlug.mockResolvedValueOnce({ ...mockProject, brief: 'old' });
      mockProjectRepo.updateBySlug.mockResolvedValueOnce({ ...mockProject, brief: '' });

      const result = await service.update('test-project', { brief: '' });

      expect(mockProjectRepo.updateBySlug).toHaveBeenCalledWith(
        'test-project',
        expect.objectContaining({ brief: '' })
      );
      expect(result.brief).toBe('');
    });

    it('forwards a null brief and returns null, clearing the column', async () => {
      mockProjectRepo.findBySlug.mockResolvedValueOnce({ ...mockProject, brief: 'old' });
      mockProjectRepo.updateBySlug.mockResolvedValueOnce({ ...mockProject, brief: null });

      const result = await service.update('test-project', { brief: null });

      expect(mockProjectRepo.updateBySlug).toHaveBeenCalledWith(
        'test-project',
        expect.objectContaining({ brief: null })
      );
      expect(result.brief).toBeNull();
    });

    it('leaves the brief undefined when the request omits it', async () => {
      mockProjectRepo.findBySlug.mockResolvedValueOnce({ ...mockProject, brief: 'kept' });
      mockProjectRepo.updateBySlug.mockResolvedValueOnce({ ...mockProject, brief: 'kept' });

      const result = await service.update('test-project', { name: 'Renamed' });

      const [, data] = mockProjectRepo.updateBySlug.mock.calls[0];
      expect(data.brief).toBeUndefined();
      expect(result.brief).toBe('kept');
    });
  });

  describe('softDelete audit timing', () => {
    it('clears project caches only after audited resolves', async () => {
      const project = { id: 'project-1', slug: 'test-project', key: 'TP', deletedAt: null };
      const deleted = { ...project, deletedAt: new Date() };
      mockProjectRepo.findBySlug.mockResolvedValue(project);
      mockProjectRepo.updateBySlug.mockResolvedValue(deleted);
      const clear = vi.fn();
      ragService.clearProjectCaches = clear as unknown as typeof ragService.clearProjectCaches;
      let auditResolved = false;
      mockAudit.audited.mockImplementation(async (fn, entriesOf) => {
        const result = await fn();
        entriesOf(result);
        auditResolved = true;
        return result;
      });
      clear.mockImplementation(() => {
        expect(auditResolved).toBe(true);
      });

      await service.softDelete('test-project');

      expect(mockAudit.audited).toHaveBeenCalledTimes(1);
      expect(clear).toHaveBeenCalledWith('project-1');
    });
  });

  describe('findProjectIdBySlug', () => {
    it('throws NotFoundAppException when project is null', async () => {
      mockProjectRepo.findBySlug.mockResolvedValue(null);
      await expect(service.findProjectIdBySlug('missing')).rejects.toBeInstanceOf(NotFoundAppException);
    });

    it('throws NotFoundAppException when project is soft-deleted', async () => {
      mockProjectRepo.findBySlug.mockResolvedValue({
        id: 'p1', slug: 'proj', deletedAt: new Date(),
      });
      await expect(service.findProjectIdBySlug('proj')).rejects.toBeInstanceOf(NotFoundAppException);
    });

    it('returns project id for an active project', async () => {
      mockProjectRepo.findBySlug.mockResolvedValue({
        id: 'p1', slug: 'proj', deletedAt: null,
      });
      expect(await service.findProjectIdBySlug('proj')).toBe('p1');
    });
  });

  describe('findAllProjectIds', () => {
    it('delegates to projectRepo.findAllIds and returns the result', async () => {
      const ids = [{ id: 'p1' }, { id: 'p2' }];
      mockProjectRepo.findAllIds.mockResolvedValue(ids);
      expect(await service.findAllProjectIds()).toBe(ids);
    });
  });

  describe('findCiWebhookToken (H3)', () => {
    it('throws NotFoundAppException when project is null', async () => {
      mockProjectRepo.findBySlug.mockResolvedValue(null);
      await expect(service.findCiWebhookToken('missing')).rejects.toBeInstanceOf(NotFoundAppException);
    });

    it('throws NotFoundAppException when project is soft-deleted', async () => {
      mockProjectRepo.findBySlug.mockResolvedValue({
        id: 'p1', slug: 'proj', deletedAt: new Date(),
      });
      await expect(service.findCiWebhookToken('proj')).rejects.toBeInstanceOf(NotFoundAppException);
    });

    it('returns the token for an active project', async () => {
      mockProjectRepo.findBySlug.mockResolvedValue({
        id: 'p1', slug: 'proj', deletedAt: null, ciWebhookToken: 'tok',
      });
      expect(await service.findCiWebhookToken('proj')).toBe('tok');
    });

    it('returns null when project has no token', async () => {
      mockProjectRepo.findBySlug.mockResolvedValue({
        id: 'p1', slug: 'proj', deletedAt: null, ciWebhookToken: null,
      });
      expect(await service.findCiWebhookToken('proj')).toBeNull();
    });
  });

  // US-004: a duplicate slug/key is a 409 state conflict, not a 400 validation
  // error, and updating a soft-deleted project is a 404 — the same AppException
  // types the HTTP layer maps to those statuses.
  describe('US-004: conflict and soft-delete responses', () => {
    const activeProject = {
      id: 'project-1',
      slug: 'alpha',
      name: 'Alpha',
      key: 'ALPH',
      description: null,
      gitRemoteUrl: null,
      autoIndexOnClose: true,
      autoAssign: 'OFF',
      ciWebhookToken: null,
      graphifyEnabled: false,
      graphifyLastImportedAt: null,
      deletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const otherProject = {
      ...activeProject,
      id: 'project-2',
      slug: 'other',
      key: 'OTHR',
    };

    describe('create', () => {
      it('AC1: throws ConflictAppException (409) when the slug already exists', async () => {
        mockProjectRepo.findBySlug.mockResolvedValue(otherProject);

        const error = await rejectionOf(service.create({ name: 'Beta', slug: 'other', key: 'BETA' }));

        expect(error).toBeInstanceOf(ConflictAppException);
        expect(error?.getStatus()).toBe(409);
        expect(mockProjectRepo.createProject).not.toHaveBeenCalled();
      });

      it('AC2: throws ConflictAppException (409) when the key already exists', async () => {
        mockProjectRepo.findBySlug.mockResolvedValue(null);
        mockProjectRepo.findByKey.mockResolvedValue(otherProject);

        const error = await rejectionOf(service.create({ name: 'Beta', slug: 'beta', key: 'OTHR' }));

        expect(error).toBeInstanceOf(ConflictAppException);
        expect(error?.getStatus()).toBe(409);
        expect(mockProjectRepo.createProject).not.toHaveBeenCalled();
      });

      it('keeps invalid-format validation at 400 (ValidationAppException)', async () => {
        const error = await rejectionOf(service.create({ name: 'Beta', slug: 'Not-A-Slug', key: 'BETA' }));

        expect(error).toBeInstanceOf(ValidationAppException);
        expect(error?.getStatus()).toBe(400);
      });

      it.each([
        ['slug race', ['slug'], 'slug'],
        ['key race', ['key'], 'key'],
        ['slug index-name race', 'Project_slug_key', 'slug'],
      ])('maps audited create %s to the matching conflict field', async (_label, target, field) => {
        mockProjectRepo.findBySlug.mockResolvedValue(null);
        mockProjectRepo.findByKey.mockResolvedValue(null);
        mockProjectRepo.createProject.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('duplicate', {
          code: 'P2002', clientVersion: 'test', meta: { target },
        }));

        const error = await rejectionOf(service.create({ name: 'Beta', slug: 'beta', key: 'BETA' }));

        expect(error).toBeInstanceOf(ConflictAppException);
        expect(error?.getStatus()).toBe(409);
        expect(error).toMatchObject({ args: { field }, prefix: 'projects' });
      });

      it('creates the project when slug and key are free', async () => {
        mockProjectRepo.findBySlug.mockResolvedValue(null);
        mockProjectRepo.findByKey.mockResolvedValue(null);
        mockProjectRepo.createProject.mockResolvedValue(activeProject);

        await expect(service.create({ name: 'Alpha', slug: 'alpha', key: 'ALPH' })).resolves.toMatchObject({
          slug: 'alpha',
          key: 'ALPH',
        });
      });
    });

    describe('update', () => {
      it('AC3: throws NotFoundAppException (404) when the project is soft-deleted', async () => {
        mockProjectRepo.findBySlug.mockResolvedValue({ ...activeProject, deletedAt: new Date() });
        // Keeps the RED run on an assertion: an implementation without the
        // soft-delete guard resolves here instead of throwing.
        mockProjectRepo.updateBySlug.mockResolvedValue(activeProject);

        const error = await rejectionOf(service.update('alpha', { name: 'Renamed' }));

        expect(error).toBeInstanceOf(NotFoundAppException);
        expect(error?.getStatus()).toBe(404);
        expect(mockProjectRepo.updateBySlug).not.toHaveBeenCalled();
      });

      it('AC15: throws ConflictAppException (409) when the requested slug belongs to another project', async () => {
        mockProjectRepo.findBySlug.mockImplementation(async (slug: string) =>
          slug === 'alpha' ? activeProject : otherProject,
        );
        mockProjectRepo.updateBySlug.mockResolvedValue(activeProject);

        const error = await rejectionOf(service.update('alpha', { slug: 'other' }));

        expect(error).toBeInstanceOf(ConflictAppException);
        expect(error?.getStatus()).toBe(409);
        expect(mockProjectRepo.updateBySlug).not.toHaveBeenCalled();
      });

      it('AC15: throws ConflictAppException (409) when the requested key belongs to another project', async () => {
        mockProjectRepo.findBySlug.mockResolvedValue(activeProject);
        mockProjectRepo.findByKey.mockResolvedValue(otherProject);
        mockProjectRepo.updateBySlug.mockResolvedValue(activeProject);

        const error = await rejectionOf(service.update('alpha', { key: 'OTHR' }));

        expect(error).toBeInstanceOf(ConflictAppException);
        expect(error?.getStatus()).toBe(409);
        expect(mockProjectRepo.updateBySlug).not.toHaveBeenCalled();
      });

      it.each([
        ['slug race', ['slug'], 'slug'],
        ['key race', ['key'], 'key'],
      ])('maps audited update %s to the matching conflict field', async (_label, target, field) => {
        mockProjectRepo.findBySlug.mockResolvedValue(activeProject);
        mockProjectRepo.updateBySlug.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('duplicate', {
          code: 'P2002', clientVersion: 'test', meta: { target },
        }));

        const error = await rejectionOf(service.update('alpha', { name: 'Renamed' }));

        expect(error).toBeInstanceOf(ConflictAppException);
        expect(error?.getStatus()).toBe(409);
        expect(error).toMatchObject({ args: { field }, prefix: 'projects' });
      });

      it('allows re-submitting the project’s own slug and key', async () => {
        mockProjectRepo.findBySlug.mockResolvedValue(activeProject);
        mockProjectRepo.findByKey.mockResolvedValue(activeProject);
        mockProjectRepo.updateBySlug.mockResolvedValue(activeProject);

        await expect(service.update('alpha', { slug: 'alpha', key: 'ALPH' })).resolves.toBeDefined();
        expect(mockProjectRepo.updateBySlug).toHaveBeenCalled();
      });
    });
  });

  // US-001 (review P2 remainder): both delete entry points emit PROJECT_SOFT_DELETED after the
  // delete committed, so the fleet listener's transaction never joins the delete's transaction.
  describe('US-001: PROJECT_SOFT_DELETED after the delete commits', () => {
    const deletedProject = {
      id: 'p1',
      slug: 'alpha',
      name: 'Alpha',
      key: 'ALPH',
      description: null,
      gitRemoteUrl: null,
      autoIndexOnClose: true,
      autoAssign: 'OFF',
      ciWebhookToken: null,
      graphifyEnabled: false,
      graphifyLastImportedAt: null,
      deletedAt: new Date('2026-11-01T00:00:00.000Z'),
      createdAt: new Date('2026-10-01T00:00:00.000Z'),
      updatedAt: new Date('2026-11-01T00:00:00.000Z'),
    };

    it('AC-1: exports PROJECT_SOFT_DELETED as the in-process project-deletion event', () => {
      expect(PROJECT_SOFT_DELETED).toBe('projects.project.soft-deleted');
    });

    it('AC-2: softDeleteById emits once when no after-commit scope is open', async () => {
      mockProjectRepo.softDeleteById.mockResolvedValue(deletedProject);

      await service.softDeleteById('p1');

      expect(afterCommit.defer).toHaveBeenCalledTimes(1);
      expect(events.emitAsync).toHaveBeenCalledTimes(1);
      expect(events.emitAsync).toHaveBeenCalledWith(PROJECT_SOFT_DELETED, { projectId: 'p1' });
    });

    it('AC-3: softDeleteById defers the emit until the deferred task runs', async () => {
      const deferred: AfterCommitTask[] = [];
      afterCommit.defer.mockImplementation((task: AfterCommitTask) => {
        deferred.push(task);
        return true;
      });
      mockProjectRepo.softDeleteById.mockResolvedValue(deletedProject);

      await service.softDeleteById('p1');

      expect(events.emitAsync).not.toHaveBeenCalled();
      expect(deferred).toHaveLength(1);

      await deferred[0]();

      expect(events.emitAsync).toHaveBeenCalledTimes(1);
      expect(events.emitAsync).toHaveBeenCalledWith(PROJECT_SOFT_DELETED, { projectId: 'p1' });
    });

    it('AC-4: softDeleteById throws NotFoundAppException for a project that is not there', async () => {
      mockProjectRepo.softDeleteById.mockResolvedValue(null);

      await expect(service.softDeleteById('missing')).rejects.toBeInstanceOf(NotFoundAppException);
    });

    it('AC-5: softDeleteById never emits for a project that is not there', async () => {
      mockProjectRepo.softDeleteById.mockResolvedValue(null);

      await expect(service.softDeleteById('missing')).rejects.toBeInstanceOf(NotFoundAppException);

      expect(afterCommit.defer).not.toHaveBeenCalled();
      expect(events.emitAsync).not.toHaveBeenCalled();
    });

    it('AC-6: softDelete (by slug) emits the deleted project id', async () => {
      mockProjectRepo.findBySlug.mockResolvedValue({ ...deletedProject, deletedAt: null });
      mockProjectRepo.updateBySlug.mockResolvedValue(deletedProject);

      await service.softDelete('alpha');

      expect(events.emitAsync).toHaveBeenCalledTimes(1);
      expect(events.emitAsync).toHaveBeenCalledWith(PROJECT_SOFT_DELETED, { projectId: 'p1' });
    });
  });

  // thread-web-tools US-002: the three project web columns and the cross-field searxng rule.
  // The rule is applied only when the patch carries `webSearchBackend` or `webSearchBaseUrl`, so an
  // unrelated patch — the settings switch included — never rewrites a stored search base URL.
  describe('thread-web-tools US-002: project web settings', () => {
    const webProject = {
      id: 'project-web',
      slug: 'web-project',
      name: 'Web Project',
      key: 'WEB',
      description: null,
      gitRemoteUrl: null,
      autoIndexOnClose: true,
      autoAssign: 'OFF',
      ciWebhookToken: null,
      graphifyEnabled: false,
      graphifyLastImportedAt: null,
      webEnabled: false,
      webSearchBackend: null as string | null,
      webSearchBaseUrl: null as string | null,
      deletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    /** The patch `updateBySlug` received on the last update. */
    const patchedData = (): Record<string, unknown> => {
      const [, data] = mockProjectRepo.updateBySlug.mock.calls[0] as [string, Record<string, unknown>];
      return data;
    };

    const given = (overrides: Record<string, unknown> = {}) => {
      const project = { ...webProject, ...overrides };
      mockProjectRepo.findBySlug.mockResolvedValue(project);
      mockProjectRepo.lockBySlug.mockResolvedValue(project);
      mockProjectRepo.updateBySlug.mockResolvedValue(project);
      return project;
    };

    it('AC-8 forwards the recommended profile chain to updateBySlug', async () => {
      given({ recommendedProfiles: [] });

      await service.update('web-project', { recommendedProfiles: ['native'] });

      expect(patchedData().recommendedProfiles).toEqual(['native']);
    });

    it('forwards the three web fields and answers with them', async () => {
      given({ webEnabled: true, webSearchBackend: 'tavily', webSearchBaseUrl: null });

      const result = await service.update('web-project', {
        webEnabled: true,
        webSearchBackend: 'tavily',
        webSearchBaseUrl: null,
      });

      expect(patchedData()).toMatchObject({
        webEnabled: true,
        webSearchBackend: 'tavily',
        webSearchBaseUrl: null,
      });
      expect(result).toMatchObject({ webEnabled: true, webSearchBackend: 'tavily', webSearchBaseUrl: null });
    });

    it('leaves both search columns undefined for a webEnabled-only patch', async () => {
      given({ webEnabled: false });

      await service.update('web-project', { webEnabled: true });

      expect(patchedData().webEnabled).toBe(true);
      expect(patchedData().webSearchBackend).toBeUndefined();
      expect(patchedData().webSearchBaseUrl).toBeUndefined();
    });

    it('leaves all three web columns undefined for an unrelated patch', async () => {
      given({ webSearchBackend: 'searxng', webSearchBaseUrl: 'https://search.example.com' });

      await service.update('web-project', { name: 'Renamed' });

      expect(patchedData().webEnabled).toBeUndefined();
      expect(patchedData().webSearchBackend).toBeUndefined();
      expect(patchedData().webSearchBaseUrl).toBeUndefined();
    });

    it.each<[string, UpdateProjectDto]>([
      ['the patch sets another backend', { webSearchBackend: 'tavily', webSearchBaseUrl: 'https://search.example.com' }],
      ['the stored backend is another one', { webSearchBaseUrl: 'https://search.example.com' }],
    ])('answers 400 projects.webSearchBaseUrlNeedsSearxng when %s', async (_label, patch) => {
      given({ webSearchBackend: 'tavily' });

      const error = await rejectionOf(service.update('web-project', patch));

      expect(error).toBeInstanceOf(ValidationAppException);
      expect(error?.getStatus()).toBe(400);
      expect(error).toMatchObject({ prefix: 'projects.webSearchBaseUrlNeedsSearxng' });
      expect(mockProjectRepo.updateBySlug).not.toHaveBeenCalled();
    });

    it('accepts a base URL when the stored backend is searxng', async () => {
      given({ webSearchBackend: 'searxng', webSearchBaseUrl: 'https://old.example.com' });

      const result = await service.update('web-project', { webSearchBaseUrl: 'https://search.example.com' });

      expect(patchedData().webSearchBaseUrl).toBe('https://search.example.com');
      expect(patchedData().webSearchBackend).toBeUndefined();
      expect(result.webSearchBaseUrl).toBe('https://old.example.com');
    });

    it.each<[string, UpdateProjectDto]>([
      ['another backend', { webSearchBackend: 'brave' }],
      ['null', { webSearchBackend: null }],
    ])('clears the stored base URL when the patch sets the backend to %s', async (_label, patch) => {
      given({ webSearchBackend: 'searxng', webSearchBaseUrl: 'https://search.example.com' });

      await service.update('web-project', patch);

      expect(patchedData().webSearchBackend).toBe((patch as { webSearchBackend: string | null }).webSearchBackend);
      expect(patchedData().webSearchBaseUrl).toBeNull();
    });

    it('keeps the base URL when the patch keeps the searxng backend', async () => {
      given({ webSearchBackend: 'searxng', webSearchBaseUrl: 'https://search.example.com' });

      await service.update('web-project', {
        webSearchBackend: 'searxng',
        webSearchBaseUrl: 'https://search.example.com',
      });

      expect(patchedData().webSearchBaseUrl).toBe('https://search.example.com');
    });

    // Review B3: two concurrent PATCHes could both validate the stored backend against the pre-read,
    // so a URL-only patch and a switch to tavily that clears the URL both passed and the URL write
    // landed last — tavily with a base URL. The decision now reads the row the write transaction has
    // locked, so the loser of that race sees the newer backend and is refused.
    it('decides from the locked re-read, so a switch that committed first refuses the URL patch', async () => {
      const before = given({ webSearchBackend: 'searxng', webSearchBaseUrl: null });
      mockProjectRepo.lockBySlug.mockResolvedValue({ ...before, webSearchBackend: 'tavily', webSearchBaseUrl: null });

      const error = await rejectionOf(service.update('web-project', { webSearchBaseUrl: 'http://searx.lan:8080' }));

      expect(error).toBeInstanceOf(ValidationAppException);
      expect(error).toMatchObject({ prefix: 'projects.webSearchBaseUrlNeedsSearxng' });
      expect(mockProjectRepo.updateBySlug).not.toHaveBeenCalled();
    });

    it('takes the lock inside the audited write, before the update it decides', async () => {
      const project = given({ webSearchBackend: 'searxng', webSearchBaseUrl: null });
      let insideAudited = false;
      let lockTakenInside = false;
      mockAudit.audited.mockImplementation(async (fn: () => Promise<unknown>, entriesOf: (result: unknown) => unknown) => {
        insideAudited = true;
        try {
          const result = await fn();
          recordedEntries.push(entriesOf(result));
          return result;
        } finally {
          insideAudited = false;
        }
      });
      mockProjectRepo.lockBySlug.mockImplementation(async () => {
        lockTakenInside = insideAudited;
        return project;
      });

      await service.update('web-project', { webSearchBaseUrl: 'https://search.example.com' });

      expect(lockTakenInside).toBe(true);
      expect(mockProjectRepo.lockBySlug).toHaveBeenCalledWith('web-project');
      expect(mockProjectRepo.lockBySlug.mock.invocationCallOrder[0])
        .toBeLessThan(mockProjectRepo.updateBySlug.mock.invocationCallOrder[0]);
    });

    it('does not take the row lock for a patch that carries no search field', async () => {
      given({ webSearchBackend: 'searxng', webSearchBaseUrl: 'https://search.example.com' });

      await service.update('web-project', { name: 'Renamed' });

      expect(mockProjectRepo.lockBySlug).not.toHaveBeenCalled();
    });
  });

  describe('#145 dead code', () => {
    it('has no unscoped findAll (findAllForPrincipal is the only list method)', () => {
      expect('findAll' in ProjectsService.prototype).toBe(false);
      expect(typeof ProjectsService.prototype.findAllForPrincipal).toBe('function');
    });
  });
});
