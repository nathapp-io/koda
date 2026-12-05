import type { Mock } from 'vitest';
/**
 * US-005 — AC2: `@UseGuards(ProjectMembershipGuard)` on RetrievalController.
 *
 * Boots a real Fastify HTTP server (mocked providers, no database, no network)
 * so the guard runs inside Nest's real guard chain, in production order (global
 * guards, then controller guards, then the handler). The principal is injected
 * by a global test guard that stands in for CombinedAuthGuard, so `@Principal()`
 * and ProjectMembershipGuard read the same `request.user`.
 *
 * Before this story the controller carried a private `checkProjectMembership`
 * copy of the membership rule. After it, ProjectMembershipGuard is the only
 * place the membership rule is evaluated for this route.
 *
 * US-007: the route also carries `retrieval.evaluate`. Only a Project Admin holds it
 * (through `*`): a Developer's or Viewer's `*.read` grant does not reach it, so the
 * stub below refuses that key for those roles and the evaluate route answers 403.
 */
import { CanActivate, ExecutionContext } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { RetrievalController } from './retrieval.controller';
import { EvaluationService } from './evaluation.service';
import { ProjectAccessService, PROJECT_ACCESS_KEY } from '../projects/project-access.service';
import { PrismaProjectRepository } from '../projects/prisma-project.repository';
import { ProjectMembershipGuard } from '../projects/project-membership.guard';
import { PermissionService } from '../permissions/permission.service';
import { KodaPrincipal, UserPrincipal } from '../auth/principal/koda-principal.types';

interface ProjectRepositoryStub {
  findBySlug: Mock;
  findMembershipRole: Mock;
}

interface EvaluationServiceStub {
  runQueries: Mock;
}

function makeUserPrincipal(id: string, role: 'ADMIN' | 'MEMBER'): UserPrincipal {
  return {
    actorType: 'user',
    id,
    name: `${id}@koda.dev`,
    email: `${id}@koda.dev`,
    role,
    blacklisted: false,
    revoked: false,
    authorities: [role],
    extra: {},
  };
}

describe('RetrievalController membership gate (US-005 AC2)', () => {
  let testingModule: TestingModule;
  let app: NestFastifyApplication;

  let currentPrincipal: KodaPrincipal;

  let projectRepo: ProjectRepositoryStub;
  let evaluationService: EvaluationServiceStub;

  /** The catalog keys the stub refuses; each case sets the ones its role does not hold (US-007). */
  let refusedKeys: ReadonlySet<string>;
  const can = vi.fn(async (_principal: unknown, key: string, ctx?: { projectId?: string }) => {
    // US-001: a project-scoped source does not answer the global `project.read` ask, so the display
    // role below still comes from the membership row rather than becoming ADMIN.
    if (key === PROJECT_ACCESS_KEY && ctx?.projectId === undefined) {
      return { allowed: false, reason: 'not-granted' };
    }
    return refusedKeys.has(key)
      ? { allowed: false, reason: 'not-granted' }
      : { allowed: true, reason: 'granted' };
  });

  // Records every execution of the real guard: the only way to observe, from
  // the outside, that ProjectMembershipGuard sits in this route's guard chain.
  const guardCanActivate = vi.spyOn(ProjectMembershipGuard.prototype, 'canActivate');

  const projectAdminUser = makeUserPrincipal('user-project-admin', 'MEMBER');

  beforeAll(async () => {
    projectRepo = { findBySlug: vi.fn(), findMembershipRole: vi.fn() };
    evaluationService = { runQueries: vi.fn() };

    testingModule = await Test.createTestingModule({
      controllers: [RetrievalController],
      providers: [
        { provide: EvaluationService, useValue: evaluationService },
        // The real access service over a stubbed repository: the guard's
        // membership decision is driven by the fake ProjectMember rows below.
        ProjectAccessService,
        { provide: PrismaProjectRepository, useValue: projectRepo },
        // Register the guards so NestJS applies them to the route's
        // @UseGuards(ProjectMembershipGuard, RequiresGuard).
        ProjectMembershipGuard,
        { provide: PermissionService, useValue: { can } },
      ],
    }).compile();

    app = testingModule.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.setGlobalPrefix('api');
    // Stands in for the global CombinedAuthGuard: it runs before controller
    // guards and is what puts the principal on the request.
    const principalInjector: CanActivate = {
      canActivate: (ctx: ExecutionContext) => {
        ctx.switchToHttp().getRequest<{ user?: KodaPrincipal }>().user = currentPrincipal;
        return true;
      },
    };
    app.useGlobalGuards(principalInjector);

    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    // One loopback listener for the file: supertest would otherwise bind an unspecified-address listener
    // per request, which a host HTTP proxy can answer itself (the intermittent 407 gate failure).
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    if (app) await app.close();
    guardCanActivate.mockRestore();
  });

  beforeEach(() => {
    vi.clearAllMocks();

    // The caller holds `retrieval.evaluate`; membership is what this spec varies.
    currentPrincipal = projectAdminUser;
    refusedKeys = new Set();

    // `alpha` is an active project and the caller is a PROJECT ADMIN member.
    projectRepo.findBySlug.mockResolvedValue({ id: 'proj-1', slug: 'alpha', deletedAt: null });
    projectRepo.findMembershipRole.mockResolvedValue('ADMIN');
    evaluationService.runQueries.mockResolvedValue({
      precisionAt5_avg: 1,
      precisionAt5_p50: 1,
      precisionAt5_p95: 1,
      totalQueries: 0,
      results: [],
    });
  });

  it('AC2: POST /api/projects/:slug/kb/evaluate/retrieval returns 403 for a caller without project.read', async () => {
    // US-001: project access is `project.read`, so that is the key a non-member is refused.
    refusedKeys = new Set([PROJECT_ACCESS_KEY]);

    const res = await request(app.getHttpServer()).post(
      '/api/projects/alpha/kb/evaluate/retrieval',
    );

    expect(res.status).toBe(403);
    // The refusal happens before the handler: no evaluation is run for a
    // principal who is not a member of the project, and the route's own key is never asked.
    expect(evaluationService.runQueries).not.toHaveBeenCalled();
    expect(can.mock.calls.map(([, key]) => key)).toEqual([PROJECT_ACCESS_KEY]);
    // ProjectMembershipGuard — not a private controller check — produced it.
    expect(guardCanActivate).toHaveBeenCalledTimes(1);
  });

  it('AC2 boundary: POST /api/projects/:slug/kb/evaluate/retrieval returns 200 for a PROJECT ADMIN member', async () => {
    const res = await request(app.getHttpServer()).post(
      '/api/projects/alpha/kb/evaluate/retrieval',
    );

    expect(res.status).toBe(200);
    expect(evaluationService.runQueries).toHaveBeenCalledTimes(1);
    expect(guardCanActivate).toHaveBeenCalledTimes(1);
    expect(can).toHaveBeenCalledWith(projectAdminUser, 'retrieval.evaluate', { projectId: 'proj-1' });
  });

  it('AC2: the membership rule is evaluated exactly once per request, by ProjectMembershipGuard', async () => {
    const res = await request(app.getHttpServer()).post(
      '/api/projects/alpha/kb/evaluate/retrieval',
    );

    expect(res.status).toBe(200);
    // The guard resolves the caller's ProjectMember row once. The controller's
    // deleted `checkProjectMembership` used to run the same lookup a second time.
    expect(projectRepo.findMembershipRole).toHaveBeenCalledTimes(1);
    expect(projectRepo.findMembershipRole).toHaveBeenCalledWith('proj-1', 'user-project-admin');
  });

  it('AC2 boundary: an unknown slug returns 404 (the project-existence check is preserved)', async () => {
    projectRepo.findBySlug.mockResolvedValue(null);

    const res = await request(app.getHttpServer()).post(
      '/api/projects/no-such-project/kb/evaluate/retrieval',
    );

    expect(res.status).toBe(404);
    expect(evaluationService.runQueries).not.toHaveBeenCalled();
  });

  // US-007: `retrieval.evaluate` is a Project Admin key. A Developer's and a Viewer's `*.read` grant does not reach
  // it, so both are refused with the permissions code before the handler runs.
  it.each([
    ['DEVELOPER', 'user-dev'],
    ['VIEWER', 'user-viewer'],
  ])('US-007: a member whose project role is %s is refused the evaluation (403 permissions)', async (role, id) => {
    projectRepo.findMembershipRole.mockResolvedValue(role);
    refusedKeys = new Set(['retrieval.evaluate']);
    currentPrincipal = makeUserPrincipal(id, 'MEMBER');

    const res = await request(app.getHttpServer()).post(
      '/api/projects/alpha/kb/evaluate/retrieval',
    );

    expect(res.status).toBe(403);
    expect(res.body).toEqual(expect.objectContaining({ code: 40003, prefix: 'permissions' }));
    expect(evaluationService.runQueries).not.toHaveBeenCalled();
  });
});

