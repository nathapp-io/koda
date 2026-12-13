import { Injectable, Logger, Optional } from '@nestjs/common';
import { ValidationAppException, NotFoundAppException } from '@nathapp/nestjs-common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ConflictAppException } from '../common/exceptions/conflict-app.exception';
import { CreateProjectDto } from './dto/create-project.dto';
import { UpdateProjectDto } from './dto/update-project.dto';
import { ProjectResponseDto } from './dto/project-response.dto';
import { PrismaProjectRepository } from './prisma-project.repository';
import { ProjectAccessService } from './project-access.service';
import { ProjectDomain } from './domain/project.domain';
import { RagService } from '../rag/rag.service';
import { HybridRetrieverService } from '../rag/hybrid-retriever.service';
import { KodaPrincipal } from '../auth/principal/koda-principal.types';
import { AuditRecorder } from '../audit/audit-recorder.service';
import { fieldsSummary } from '../audit/audit-summary';
import { AfterCommitService } from '../permissions/after-commit.service';
import { PROJECT_SOFT_DELETED, type ProjectSoftDeletedEvent } from './project-events';
import { isUniqueViolation } from '../common/utils/prisma-errors';

/**
 * thread-web-tools US-002: the one backend that owns a project-configured search base URL. The full
 * list of accepted backends lives in `UpdateProjectDto`.
 */
const SEARXNG_SEARCH_BACKEND = 'searxng';

@Injectable()
export class ProjectsService {
  private readonly logger = new Logger(ProjectsService.name);

  constructor(
    private projectRepo: PrismaProjectRepository,
    private ragService: RagService,
    @Optional()
    private hybridRetrieverService: HybridRetrieverService | undefined,
    private access: ProjectAccessService,
    private readonly audit: AuditRecorder,
    private readonly afterCommit: AfterCommitService,
    private readonly events: EventEmitter2,
  ) {}

  async create(createProjectDto: CreateProjectDto) {
    // Validate name
    if (createProjectDto.name.length < 2) {
      throw new ValidationAppException({}, 'projects');
    }

    // Validate slug format (lowercase alphanumeric and hyphens only)
    const slugPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;
    if (!slugPattern.test(createProjectDto.slug)) {
      throw new ValidationAppException({}, 'projects');
    }

    // Validate key format (2-6 uppercase letters only)
    const keyPattern = /^[A-Z]{2,6}$/;
    if (!keyPattern.test(createProjectDto.key)) {
      throw new ValidationAppException({}, 'projects');
    }

    // Check slug uniqueness
    const existingSlug = await this.projectRepo.findBySlug(createProjectDto.slug);
    if (existingSlug) {
      throw new ConflictAppException({ field: 'slug' }, 'projects');
    }

    // Check key uniqueness
    const existingKey = await this.projectRepo.findByKey(createProjectDto.key);
    if (existingKey) {
      throw new ConflictAppException({ field: 'key' }, 'projects');
    }

    // Create project
    try {
      return await this.audit.audited(
        async () => ProjectResponseDto.from(await this.projectRepo.createProject({
          name: createProjectDto.name,
          slug: createProjectDto.slug,
          key: createProjectDto.key,
          description: createProjectDto.description,
          gitRemoteUrl: createProjectDto.gitRemoteUrl,
          autoIndexOnClose: createProjectDto.autoIndexOnClose ?? true,
          autoAssign: createProjectDto.autoAssign ?? 'OFF',
        })),
        (project) => ({ key: 'project.create', resourceType: 'project', resourceId: project.id, projectId: project.id, summary: `created ${project.key}` }),
      );
    } catch (error) {
      if (this.audit.isInTransaction()) throw error;
      this.throwUniqueProjectConflict(error);
      throw error;
    }
  }

  /**
   * US-002: list projects scoped to the calling principal.
   *  - A principal that holds `project.read` globally (with the seeded roles: Owner and Admin) sees
   *    every non-deleted project. That is the key, not the `role` claim (Permissions P1 US-002).
   *  - Otherwise users and agents see only projects accessible through their role bindings.
   *  - Soft-deleted projects are never returned.
   *
   * Returns domain objects; callers wrap them in the HTTP DTO at the boundary.
   */
  async findReachableById(principal: KodaPrincipal, projectId: string): Promise<ProjectDomain | null> {
    const project = await this.projectRepo.findLiveById(projectId);
    if (!project) return null;
    if (await this.access.readsEveryProject(principal)) return project;
    const type = principal.actorType === 'agent' ? 'AGENT' : principal.actorType === 'user' ? 'USER' : null;
    if (!type || !(await this.projectRepo.isAccessible({ type, id: principal.id }, projectId))) return null;
    return project;
  }

  async findAllForPrincipal(principal: KodaPrincipal): Promise<ProjectDomain[]> {
    if (await this.access.readsEveryProject(principal)) {
      return this.projectRepo.findAll();
    }
    if (principal.actorType === 'agent') {
      return this.projectRepo.findAllForAgent(principal.id);
    }
    return this.projectRepo.findAllForUser(principal.id);
  }

  async findBySlug(slug: string) {
    const project = await this.projectRepo.findBySlug(slug);

    // Filter out soft-deleted projects
    if (!project || project.deletedAt) {
      throw new NotFoundAppException({}, 'projects');
    }

    return ProjectResponseDto.from(project);
  }

  async update(slug: string, updateProjectDto: UpdateProjectDto) {
    // Find the current project
    const currentProject = await this.projectRepo.findBySlug(slug);

    if (!currentProject || currentProject.deletedAt) {
      throw new NotFoundAppException({}, 'projects');
    }

    // Validate name if provided
    if (
      updateProjectDto.name !== undefined &&
      updateProjectDto.name.length < 2
    ) {
      throw new ValidationAppException({}, 'projects');
    }

    // Validate slug format if provided (lowercase alphanumeric and hyphens only)
    if (updateProjectDto.slug !== undefined) {
      const slugPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;
      if (!slugPattern.test(updateProjectDto.slug)) {
        throw new ValidationAppException({}, 'projects');
      }

      // Check slug uniqueness (unless it's the same as current)
      if (updateProjectDto.slug !== currentProject.slug) {
        const existingSlug = await this.projectRepo.findBySlug(updateProjectDto.slug);
        if (existingSlug && existingSlug.id !== currentProject.id) {
          throw new ConflictAppException({ field: 'slug' }, 'projects');
        }
      }
    }

    // Validate key format if provided (2-6 uppercase letters only)
    if (updateProjectDto.key !== undefined) {
      const keyPattern = /^[A-Z]{2,6}$/;
      if (!keyPattern.test(updateProjectDto.key)) {
        throw new ValidationAppException({}, 'projects');
      }

      // Check key uniqueness (unless it's the same as current)
      if (updateProjectDto.key !== currentProject.key) {
        const existingKey = await this.projectRepo.findByKey(updateProjectDto.key);
        if (existingKey && existingKey.id !== currentProject.id) {
          throw new ConflictAppException({ field: 'key' }, 'projects');
        }
      }
    }

    // thread-web-tools US-002 (review B3): the searxng rule depends on the *stored* backend, so the
    // read it decides from, the decision and the write have to be one transaction over the same
    // locked row. Without the lock two concurrent PATCHes both validate against the pre-state — a
    // URL-only patch and a switch to tavily that clears the URL — and the URL write lands last,
    // leaving tavily holding a base URL. `resolveWebSearchPatch` therefore runs inside the audited
    // write, against the row read under `FOR UPDATE`.
    let updatedProject: ProjectDomain;
    try {
      updatedProject = await this.audit.audited(
        async () => {
          const webSearchBaseUrl = this.resolveWebSearchPatch(
            updateProjectDto,
            await this.webSettingsSource(slug, updateProjectDto, currentProject),
          );
          return this.projectRepo.updateBySlug(slug, {
            name: updateProjectDto.name,
            slug: updateProjectDto.slug,
            key: updateProjectDto.key,
            description: updateProjectDto.description,
            brief: updateProjectDto.brief,
            gitRemoteUrl: updateProjectDto.gitRemoteUrl,
            autoIndexOnClose: updateProjectDto.autoIndexOnClose,
            autoAssign: updateProjectDto.autoAssign,
            ciWebhookToken: updateProjectDto.ciWebhookToken,
            graphifyEnabled: updateProjectDto.graphifyEnabled,
            webEnabled: updateProjectDto.webEnabled,
            webSearchBackend: updateProjectDto.webSearchBackend,
            webSearchBaseUrl,
            threadPrKodaLink: updateProjectDto.threadPrKodaLink,
            recommendedProfiles: updateProjectDto.recommendedProfiles,
          });
        },
        (project) => ({ key: 'project.update', resourceType: 'project', resourceId: project.id, projectId: project.id, summary: fieldsSummary(updateProjectDto) }),
      );
    } catch (error) {
      if (this.audit.isInTransaction()) throw error;
      this.throwUniqueProjectConflict(error);
      throw error;
    }

    // Handle graphifyEnabled transition from true to false
    if (
      updateProjectDto.graphifyEnabled !== undefined &&
      currentProject.graphifyEnabled === true &&
      updateProjectDto.graphifyEnabled === false
    ) {
      try {
        await this.ragService.deleteAllBySourceType(currentProject.id, 'code');
      } catch (error) {
        this.logger.warn(
          `Failed to delete code nodes for project ${currentProject.id}: ${error instanceof Error ? error.message : String(error)}`
        );
        // Do not re-throw - the flag change persists regardless
      }
    }

    // Invalidate graphifyEnabled cache when the flag is updated
    if (updateProjectDto.graphifyEnabled !== undefined && this.hybridRetrieverService) {
      this.hybridRetrieverService.invalidateGraphifyEnabledCache(updatedProject.id);
    }

    return ProjectResponseDto.from(updatedProject);
  }

  /**
   * Review B3: the project row the searxng rule decides from, read under the write transaction's row
   * lock, so a concurrent settings patch cannot change the stored backend between this decision and
   * its write. A patch that carries neither search field rewrites neither column, so it keeps the
   * pre-read — there is nothing to serialise.
   */
  private async webSettingsSource(
    slug: string,
    patch: UpdateProjectDto,
    currentProject: ProjectDomain,
  ): Promise<ProjectDomain> {
    if (patch.webSearchBackend === undefined && patch.webSearchBaseUrl === undefined) return currentProject;

    const locked = await this.projectRepo.lockBySlug(slug);
    if (!locked || locked.deletedAt) throw new NotFoundAppException({}, 'projects');
    return locked;
  }

  /**
   * thread-web-tools US-002: the base URL a patch stores for the project's search backend.
   *
   * The rules apply only to a patch that carries `webSearchBackend` or `webSearchBaseUrl`, so an
   * unrelated patch — the settings switch included — leaves all three columns as they are:
   *  - a non-null base URL needs the effective backend (the patch's own, else the stored one) to be
   *    `searxng`, and that conflict is refused *before* anything is cleared;
   *  - a patch that sets the backend to anything else (null included) also stores the base URL null.
   *
   * Answers `undefined` when the patch carries neither field, which keeps the column untouched.
   */
  private resolveWebSearchPatch(
    patch: UpdateProjectDto,
    currentProject: ProjectDomain,
  ): string | null | undefined {
    if (patch.webSearchBackend === undefined && patch.webSearchBaseUrl === undefined) return undefined;

    const effectiveBackend = patch.webSearchBackend !== undefined
      ? patch.webSearchBackend
      : currentProject.webSearchBackend ?? null;
    if (
      patch.webSearchBaseUrl !== undefined &&
      patch.webSearchBaseUrl !== null &&
      effectiveBackend !== SEARXNG_SEARCH_BACKEND
    ) {
      throw new ValidationAppException({}, 'projects.webSearchBaseUrlNeedsSearxng');
    }

    if (patch.webSearchBackend !== undefined && patch.webSearchBackend !== SEARXNG_SEARCH_BACKEND) return null;
    return patch.webSearchBaseUrl;
  }

  private throwUniqueProjectConflict(error: unknown): void {
    // Test slug first: the Project_slug_key index name also contains "key".
    if (isUniqueViolation(error, 'slug')) {
      throw new ConflictAppException({ field: 'slug' }, 'projects');
    }
    if (isUniqueViolation(error, 'key')) {
      throw new ConflictAppException({ field: 'key' }, 'projects');
    }
  }

  findProjectIdBySlug(slug: string): Promise<string> {
    return this.access.findProjectIdBySlug(slug);
  }

  async findCiWebhookToken(slug: string): Promise<string | null> {
    const project = await this.projectRepo.findBySlug(slug);

    // Filter out soft-deleted projects
    if (!project || project.deletedAt) {
      throw new NotFoundAppException({}, 'projects');
    }

    return project.ciWebhookToken ?? null;
  }

  async findAllProjectIds(): Promise<{ id: string }[]> {
    return this.projectRepo.findAllIds();
  }

  /** Approval commands freeze this id; the repository tests identity and mutates atomically. */
  async softDeleteById(id: string): Promise<ProjectResponseDto> {
    const deletedProject = await this.audit.audited(
      async () => {
        const deleted = await this.projectRepo.softDeleteById(id);
        if (!deleted) throw new NotFoundAppException({}, 'projects');
        return deleted;
      },
      (deleted) => ({ key: 'project.delete', resourceType: 'project', resourceId: deleted.id, projectId: deleted.id, summary: `deleted ${deleted.key}` }),
    );
    await this.announceDeleted(deletedProject.id);
    this.ragService.clearProjectCaches(deletedProject.id);
    this.hybridRetrieverService?.invalidateGraphifyEnabledCache(deletedProject.id);
    return ProjectResponseDto.from(deletedProject);
  }

  async softDelete(slug: string) {
    // Find the project
    const project = await this.projectRepo.findBySlug(slug);

    if (!project) {
      throw new NotFoundAppException({}, 'projects');
    }

    // Soft delete by setting deletedAt
    const deletedProject = await this.audit.audited(
      () => this.projectRepo.updateBySlug(slug, { deletedAt: new Date() }),
      (deleted) => ({ key: 'project.delete', resourceType: 'project', resourceId: deleted.id, projectId: deleted.id, summary: `deleted ${deleted.key}` }),
    );

    await this.announceDeleted(deletedProject.id);
    this.ragService.clearProjectCaches(deletedProject.id);
    this.hybridRetrieverService?.invalidateGraphifyEnabledCache(deletedProject.id);

    return ProjectResponseDto.from(deletedProject);
  }

  /**
   * US-001: tells the listeners the project is gone, once its delete committed.
   *
   * `audited` has already closed the transaction, so a listener's own transaction is a new one and its
   * failure cannot roll the delete back; `emitAsync` additionally makes the delete resolve only after the
   * listeners settled, so a follow-up request never races the quiesce. A delete executed inside an
   * approval's after-commit scope defers the emit to that scope's flush, which is after the commit too —
   * the same `if (!defer(task)) await task()` shape `AgentsService.invalidateAfterCommit` uses.
   */
  private async announceDeleted(projectId: string): Promise<void> {
    const task = async () => {
      await this.events.emitAsync(PROJECT_SOFT_DELETED, { projectId } satisfies ProjectSoftDeletedEvent);
    };
    if (!this.afterCommit.defer(task)) await task();
  }
}
