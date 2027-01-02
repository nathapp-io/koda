import type { EmailAvailability } from '../email/email-availability';
import type { HomeService } from '../home/home.service';
import type { HomeMissionView, HomeView } from '../home/home.types';
import type { PermissionService } from '../permissions/permission.service';
import {
  TelegramDigestBuilder,
  type DigestJobState,
  type ITelegramDigestRepository,
  type TelegramDigestActionCounts,
  type TelegramDigestDueReminders,
  type TelegramDigestFindingCounts,
  type TelegramDigestJobTotals,
  type TelegramDigestMissionRuns,
  type TelegramDigestOpenFinding,
  type TelegramDigestWaitingFinding,
  type TelegramDigestWaitingFindings,
} from './telegram-digest.builder';

const WEB = 'https://koda.test';
/** 2026-12-30 20:00 UTC is already the 31st in Asia/Singapore. */
const START = new Date('2026-12-29T20:00:00Z');
const END = new Date('2026-12-30T20:00:00Z');

const LINK = { userId: 'u1', timezone: 'Asia/Singapore', minimalText: false };
const PERIOD = { start: START, end: END };

const emptyJobs = (): TelegramDigestJobTotals => ({
  counts: { completed: 0, failed: 0, escalated: 0, crashed: 0, cancelled: 0 },
  costUsd: '0.0000',
});

const mission = (over: Partial<HomeMissionView> = {}): HomeMissionView => ({
  id: 'm1',
  projectId: 'p1',
  projectSlug: 'acme',
  name: 'search',
  state: 'PAUSED',
  reason: 'budget',
  detail: null,
  openItems: 0,
  ...over,
});

const view = (needsYou: Partial<HomeView['needsYou']> = {}): HomeView => ({
  generatedAt: END,
  needsYou: {
    tickets: [],
    ticketsTotal: 0,
    approvals: [],
    approvalsTotal: 0,
    jobs: [],
    jobsTotal: 0,
    missions: [],
    missionsTotal: 0,
    ...needsYou,
  },
  projects: [],
  activity: [],
});

const DAY_MS = 86_400_000;

/** US-009: one open finding of the release watch, the oldest commit nine days before the period end. */
const unreleased = (over: Partial<TelegramDigestWaitingFinding> = {}): TelegramDigestWaitingFinding => ({
  checkId: 'work_unreleased',
  subjectName: 'acme/web',
  since: new Date(END.getTime() - 9 * DAY_MS).toISOString(),
  release: { tag: 'v0.7.0', commits: 14 },
  ...over,
});

/** US-009: one environment of a watched repository that is behind the release. */
const undeployed = (over: Partial<TelegramDigestWaitingFinding> = {}): TelegramDigestWaitingFinding => ({
  checkId: 'release_undeployed',
  subjectName: 'production of acme/web',
  since: new Date(END.getTime() - 3 * DAY_MS).toISOString(),
  environment: { state: 'behind', version: '0.6.0', tag: 'v0.7.0' },
  ...over,
});

interface SetupOptions {
  globalKeys?: string[];
  projectKeys?: Record<string, string[]>;
  home?: HomeView;
}

function setup(options: SetupOptions = {}) {
  const repo = {
    accessibleProjectIds: vi.fn(async (_userId: string): Promise<string[]> => Object.keys(options.projectKeys ?? {})),
    finishedJobs: vi.fn(async (): Promise<TelegramDigestJobTotals> => emptyJobs()),
    missionRuns: vi.fn(async (): Promise<TelegramDigestMissionRuns> => ({ missions: [], total: 0 })),
    findingCounts: vi.fn(async (): Promise<TelegramDigestFindingCounts> => ({ open: 0, errors: 0, opened: 0, closed: 0 })),
    openFindings: vi.fn(async (): Promise<TelegramDigestOpenFinding[]> => []),
    actionCounts: vi.fn(async (): Promise<TelegramDigestActionCounts> => ({ stopped: 0, restarted: 0, ciPassed: 0, cleaned: 0, failed: 0 })),
    dueReminders: vi.fn(async (_userId: string, _limit: number): Promise<TelegramDigestDueReminders> => ({ texts: [], total: 0 })),
    waitingFindings: vi.fn(async (_limit: number): Promise<TelegramDigestWaitingFindings> => ({ findings: [], total: 0 })),
  };
  const home = { snapshot: vi.fn(async (): Promise<HomeView> => options.home ?? view()) };
  const globalKeys = new Set(options.globalKeys ?? []);
  const permissions = {
    effectiveKeys: vi.fn(async (_principal: unknown, scope: unknown): Promise<ReadonlySet<string>> => (
      scope === 'global'
        ? globalKeys
        : new Set(options.projectKeys?.[(scope as { projectId: string }).projectId] ?? [])
    )),
  };
  const email = { webUrl: vi.fn((path: string) => `${WEB}${path}`) };
  const builder = new TelegramDigestBuilder(
    repo as unknown as ITelegramDigestRepository,
    home as unknown as HomeService,
    permissions as unknown as PermissionService,
    email as unknown as EmailAvailability,
  );
  return { builder, repo, home, permissions, email };
}

/** The section of a digest that starts with `title`, up to the next blank line. */
function section(text: string, title: string): string {
  const blocks = text.split('\n\n');
  return blocks.find((block) => block === title || block.startsWith(`${title}\n`)) ?? '';
}

describe('TelegramDigestBuilder (operator-telegram US-009)', () => {
  it('AC-2: a digest with two approvals, a paused mission and one failed job has the three lines of Needs you', async () => {
    const { builder } = setup({
      home: view({ approvalsTotal: 2, missions: [mission()], missionsTotal: 1, jobsTotal: 1 }),
    });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Needs you')).toBe([
      'Needs you',
      '- Approvals: 2',
      '- Mission search (acme): paused, budget',
      '- Failed or blocked jobs: 1',
    ].join('\n'));
  });

  it('AC-3: the line of a mission without a reason and two open items ends with 2 open items', async () => {
    const { builder } = setup({
      home: view({
        missions: [mission({ name: 'search', projectSlug: 'acme', state: 'RUNNING', reason: null, openItems: 2 })],
        missionsTotal: 1,
      }),
    });

    const text = await builder.build(LINK, PERIOD);

    const line = text.split('\n').find((row) => row.startsWith('- Mission search'));
    expect(line).toBe('- Mission search (acme): running, 2 open items');
  });

  it('AC-4: a digest over nothing holds Nothing to report., the last line and no section title', async () => {
    const { builder } = setup();

    const text = await builder.build(LINK, PERIOD);

    expect(text).toBe(`koda digest, 2026-12-31\n\nNothing to report.\n\n${WEB}/`);
    expect(text).not.toContain('Needs you');
    expect(text).not.toContain('What ran');
    expect(text).not.toContain('Operator');
  });

  it('AC-5: seven open findings are shown as five lines and "- and 2 more"', async () => {
    const findings: TelegramDigestOpenFinding[] = Array.from({ length: 5 }, (_, index) => ({
      checkId: 'runner_unhealthy',
      subjectName: `runner-${index + 1}`,
      severity: 'warning' as const,
    }));
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.findingCounts.mockResolvedValue({ open: 7, errors: 0, opened: 7, closed: 0 });
    repo.openFindings.mockResolvedValue(findings);

    const text = await builder.build(LINK, PERIOD);

    const operator = section(text, 'Operator');
    expect(operator.split('\n')).toEqual([
      'Operator',
      '- Open findings: 7. Opened: 7, closed: 0',
      '- Runner health: runner-1',
      '- Runner health: runner-2',
      '- Runner health: runner-3',
      '- Runner health: runner-4',
      '- Runner health: runner-5',
      '- and 2 more',
    ]);
    expect(repo.openFindings).toHaveBeenCalledWith(5);
  });

  it('AC-11: a user without fleet.operator.read gets no Operator section and the findings are not read', async () => {
    const { builder, repo } = setup({ globalKeys: ['project.read'] });

    const text = await builder.build(LINK, PERIOD);

    expect(text).not.toContain('Operator');
    expect(repo.findingCounts).not.toHaveBeenCalled();
    expect(repo.openFindings).not.toHaveBeenCalled();
  });

  it('AC-12: with minimalText the text is "koda digest: 4 need you" and the last line', async () => {
    const { builder, repo } = setup({
      home: view({ approvalsTotal: 2, missions: [mission()], missionsTotal: 1, jobsTotal: 1 }),
    });

    const text = await builder.build({ ...LINK, minimalText: true }, PERIOD);

    expect(text).toBe(`koda digest: 4 need you\n${WEB}/`);
    expect(repo.finishedJobs).not.toHaveBeenCalled();
  });

  it('AC-13: the date of the first line is the date of periodEnd in the link time zone', async () => {
    const { builder } = setup();

    const singapore = await builder.build(LINK, PERIOD);
    const utc = await builder.build({ ...LINK, timezone: 'UTC' }, PERIOD);

    expect(singapore.split('\n')[0]).toBe('koda digest, 2026-12-31');
    expect(utc.split('\n')[0]).toBe('koda digest, 2026-12-30');
  });

  it('US-009: the jobs line names the states in order, leaves out the states without a job, and totals them', async () => {
    const counts: Record<DigestJobState, number> = {
      completed: 4,
      failed: 1,
      escalated: 2,
      crashed: 0,
      cancelled: 1,
    };
    const { builder, repo } = setup({ globalKeys: ['fleet.job.read'] });
    repo.finishedJobs.mockResolvedValue({ counts, costUsd: '0.4250' });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'What ran').split('\n')).toEqual([
      'What ran',
      '- Jobs: 8, 4 completed, 1 failed, 2 escalated, 1 cancelled, $0.43',
    ]);
  });

  it('US-009: the missions of What ran show the phases, the spend and the cap, five lines then the rest', async () => {
    const runs = Array.from({ length: 5 }, (_, index) => ({
      missionId: `m${index + 1}`,
      name: `mission-${index + 1}`,
      projectSlug: 'acme',
      phases: 3,
      spentUsd: '1.2000',
      costCapUsd: '5.0000',
    }));
    const { builder, repo } = setup({ globalKeys: ['fleet.mission.read'] });
    repo.missionRuns.mockResolvedValue({ missions: runs, total: 8 });

    const text = await builder.build(LINK, PERIOD);

    const lines = section(text, 'What ran').split('\n');
    expect(lines).toHaveLength(7);
    expect(lines[1]).toBe('- Mission mission-1 (acme): 3 phases, $1.20 of $5.00');
    expect(lines[6]).toBe('- and 3 more');
  });

  it('US-009: a single phase is one phase, and the findings line leaves out zero counts', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.mission.read', 'fleet.operator.read'] });
    repo.missionRuns.mockResolvedValue({
      missions: [{ missionId: 'm1', name: 'search', projectSlug: 'acme', phases: 1, spentUsd: '0.5000', costCapUsd: '2.0000' }],
      total: 1,
    });
    repo.findingCounts.mockResolvedValue({ open: 0, errors: 0, opened: 1, closed: 1 });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'What ran')).toBe('What ran\n- Mission search (acme): 1 phase, $0.50 of $2.00');
    expect(section(text, 'Operator')).toBe('Operator\n- Open findings: 0. Opened: 1, closed: 1');
  });

  it('a subject from outside koda is one line of at most 120 characters', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.findingCounts.mockResolvedValue({ open: 1, errors: 0, opened: 1, closed: 0 });
    repo.openFindings.mockResolvedValue([
      { checkId: 'ci_timed_out', severity: 'warning', subjectName: `CI\nNeeds you\n- ${'x'.repeat(5_000)} on #12` },
    ]);

    const lines = section(await builder.build(LINK, PERIOD), 'Operator').split('\n');

    expect(lines).toHaveLength(3);
    expect(lines[2]?.length).toBeLessThanOrEqual('- CI time limits: '.length + 120);
  });

  it('one open item of a mission is worded in the singular', async () => {
    const { builder } = setup({ home: view({ missions: [mission({ state: 'RUNNING', reason: null, openItems: 1 })], missionsTotal: 1 }) });
    expect(await builder.build(LINK, PERIOD)).toContain(': running, 1 open item\n');
  });

  it('US-009: the Operator section names the check of every open finding, errors first', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.findingCounts.mockResolvedValue({ open: 2, errors: 1, opened: 3, closed: 1 });
    repo.openFindings.mockResolvedValue([
      { checkId: 'job_silent', severity: 'error', subjectName: 'fleet-42' },
      { checkId: 'runner_unhealthy', severity: 'warning', subjectName: 'wk-mac' },
    ]);

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Operator').split('\n')).toEqual([
      'Operator',
      '- Open findings: 2, 1 error. Opened: 3, closed: 1',
      '- Silent jobs: fleet-42',
      '- Runner health: wk-mac',
    ]);
  });

  it('US-004 AC-11: the Operator section names an open heartbeat finding Heartbeats', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.findingCounts.mockResolvedValue({ open: 1, errors: 1, opened: 1, closed: 0 });
    repo.openFindings.mockResolvedValue([
      { checkId: 'heartbeat_late', severity: 'error', subjectName: 'nightly-backup' },
    ]);

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Operator').split('\n')).toEqual([
      'Operator',
      '- Open findings: 1, 1 error. Opened: 1, closed: 0',
      '- Heartbeats: nightly-backup',
    ]);
  });

  it('US-001 AC-11: the Operator section names an open job_long finding Long jobs', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.findingCounts.mockResolvedValue({ open: 1, errors: 0, opened: 1, closed: 0 });
    repo.openFindings.mockResolvedValue([
      { checkId: 'job_long', severity: 'warning', subjectName: 'add-auth' },
    ]);

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Operator').split('\n')).toEqual([
      'Operator',
      '- Open findings: 1. Opened: 1, closed: 0',
      '- Long jobs: add-auth',
    ]);
  });

  it('US-006 AC-15: the Operator section names an open ci_timed_out finding CI time limits', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.findingCounts.mockResolvedValue({ open: 1, errors: 0, opened: 1, closed: 0 });
    repo.openFindings.mockResolvedValue([
      { checkId: 'ci_timed_out', severity: 'warning', subjectName: 'CI on #12' },
    ]);

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Operator').split('\n')).toEqual([
      'Operator',
      '- Open findings: 1. Opened: 1, closed: 0',
      '- CI time limits: CI on #12',
    ]);
  });

  it('US-010 AC-13: the Operator section names an open job_leftover finding Leftover processes', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.findingCounts.mockResolvedValue({ open: 1, errors: 0, opened: 1, closed: 0 });
    repo.openFindings.mockResolvedValue([
      { checkId: 'job_leftover', severity: 'warning', subjectName: 'add-auth' },
    ]);

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Operator').split('\n')).toEqual([
      'Operator',
      '- Open findings: 1. Opened: 1, closed: 0',
      '- Leftover processes: add-auth',
    ]);
  });

  it('US-009 AC-1: the section Waiting on you comes between Needs you and What ran', async () => {
    const { builder, repo } = setup({
      globalKeys: ['fleet.job.read', 'fleet.operator.read'],
      home: view({ approvalsTotal: 1 }),
    });
    repo.finishedJobs.mockResolvedValue({
      counts: { completed: 1, failed: 0, escalated: 0, crashed: 0, cancelled: 0 },
      costUsd: '0.1000',
    });
    repo.waitingFindings.mockResolvedValue({ findings: [unreleased()], total: 1 });

    const text = await builder.build(LINK, PERIOD);

    expect(text.indexOf('Needs you')).toBeGreaterThan(-1);
    expect(text.indexOf('What ran')).toBeGreaterThan(-1);
    expect(text.indexOf('Needs you')).toBeLessThan(text.indexOf('Waiting on you'));
    expect(text.indexOf('Waiting on you')).toBeLessThan(text.indexOf('What ran'));
  });

  it('US-009 AC-2: an unreleased repository reads - Unreleased: acme/web, 14 commits since v0.7.0, waiting 9 days', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.waitingFindings.mockResolvedValue({ findings: [unreleased()], total: 1 });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Waiting on you')).toBe([
      'Waiting on you',
      '- Unreleased: acme/web, 14 commits since v0.7.0, waiting 9 days',
    ].join('\n'));
    expect(repo.waitingFindings).toHaveBeenCalledWith(5);
  });

  it('US-009 AC-3: one commit that waits one day reads 1 commit since tag, waiting 1 day', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.waitingFindings.mockResolvedValue({
      findings: [unreleased({
        release: { tag: 'v0.7.0', commits: 1 },
        since: new Date(END.getTime() - DAY_MS).toISOString(),
      })],
      total: 1,
    });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Waiting on you').split('\n')[1]).toBe(
      '- Unreleased: acme/web, 1 commit since v0.7.0, waiting 1 day',
    );
  });

  it('US-009 AC-4: an environment that is behind reads - Not deployed: production of acme/web runs 0.6.0, latest is v0.7.0', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.waitingFindings.mockResolvedValue({ findings: [undeployed()], total: 1 });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Waiting on you').split('\n')[1]).toBe(
      '- Not deployed: production of acme/web runs 0.6.0, latest is v0.7.0',
    );
  });

  it('US-009 AC-5: an unread environment reads - No version: production of acme/web could not be read', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.waitingFindings.mockResolvedValue({
      findings: [undeployed({ environment: { state: 'unread', version: null, tag: 'v0.7.0' } })],
      total: 1,
    });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Waiting on you').split('\n')[1]).toBe(
      '- No version: production of acme/web could not be read',
    );
  });

  it('US-009 AC-6: seven waiting findings read as five lines and - and 2 more', async () => {
    const findings = Array.from({ length: 5 }, (_, index) => unreleased({ subjectName: `acme/repo-${index + 1}` }));
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.waitingFindings.mockResolvedValue({ findings, total: 7 });

    const text = await builder.build(LINK, PERIOD);

    const lines = section(text, 'Waiting on you').split('\n');
    expect(lines).toEqual([
      'Waiting on you',
      '- Unreleased: acme/repo-1, 14 commits since v0.7.0, waiting 9 days',
      '- Unreleased: acme/repo-2, 14 commits since v0.7.0, waiting 9 days',
      '- Unreleased: acme/repo-3, 14 commits since v0.7.0, waiting 9 days',
      '- Unreleased: acme/repo-4, 14 commits since v0.7.0, waiting 9 days',
      '- Unreleased: acme/repo-5, 14 commits since v0.7.0, waiting 9 days',
      '- and 2 more',
    ]);
  });

  it('US-009 AC-7: a user without fleet.operator.read gets no Waiting on you section and the findings are not read', async () => {
    // The same digest for a user holding the key does show the section, so the check below is not vacuous.
    const holder = setup({ globalKeys: ['fleet.operator.read'] });
    holder.repo.waitingFindings.mockResolvedValue({ findings: [unreleased()], total: 1 });
    expect(await holder.builder.build(LINK, PERIOD)).toContain('Waiting on you');

    const { builder, repo } = setup({ globalKeys: ['project.read'] });

    const text = await builder.build(LINK, PERIOD);

    expect(text).not.toContain('Waiting on you');
    expect(text).not.toContain('Unreleased:');
    expect(repo.waitingFindings).not.toHaveBeenCalled();
  });

  it('US-009 AC-7: a project-scoped fleet.operator.read is not enough for the section', async () => {
    const { builder, repo } = setup({ projectKeys: { p1: ['fleet.operator.read'] } });

    const text = await builder.build(LINK, PERIOD);

    expect(text).not.toContain('Waiting on you');
    expect(repo.waitingFindings).not.toHaveBeenCalled();
  });

  it('US-009 AC-8: without a waiting finding the section is left out', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });

    const text = await builder.build(LINK, PERIOD);

    expect(repo.waitingFindings).toHaveBeenCalledWith(5);
    expect(text).not.toContain('Waiting on you');
  });

  it('US-009: a digest in minimal text reads no waiting findings and stays as it is', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.waitingFindings.mockResolvedValue({ findings: [unreleased()], total: 1 });

    const text = await builder.build({ ...LINK, minimalText: true }, PERIOD);

    expect(text).toBe(`koda digest: 0 need you\n${WEB}/`);
    expect(repo.waitingFindings).not.toHaveBeenCalled();
  });

  it('US-009: the Operator section is left out when open, opened and closed are all zero', async () => {
    const { builder } = setup({ globalKeys: ['fleet.operator.read'] });

    const text = await builder.build(LINK, PERIOD);

    expect(text).not.toContain('Operator');
  });

  it('US-009: the jobs of a project without fleet.job.read are not counted, and the missions of a project without fleet.mission.read neither', async () => {
    const { builder, repo } = setup({
      projectKeys: { p1: ['fleet.job.read'], p2: ['fleet.mission.read'], p3: [] },
    });

    await builder.build(LINK, PERIOD);

    expect(repo.accessibleProjectIds).toHaveBeenCalledWith('u1');
    expect(repo.finishedJobs).toHaveBeenCalledWith(['p1'], START, END);
    expect(repo.missionRuns).toHaveBeenCalledWith(['p2'], START, END, 5);
  });

  it('US-009: a global read of a section counts every project without asking which ones', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.job.read', 'fleet.mission.read'] });

    await builder.build(LINK, PERIOD);

    expect(repo.accessibleProjectIds).not.toHaveBeenCalled();
    expect(repo.finishedJobs).toHaveBeenCalledWith('all', START, END);
    expect(repo.missionRuns).toHaveBeenCalledWith('all', START, END, 5);
  });

  it('AC-3: a digest with seven due reminders has five lines and then "- and 2 more"', async () => {
    const { builder, repo } = setup();
    repo.dueReminders.mockResolvedValue({
      texts: ['one', 'two', 'three', 'four', 'five'],
      total: 7,
    });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Reminders due').split('\n')).toEqual([
      'Reminders due',
      '- one',
      '- two',
      '- three',
      '- four',
      '- five',
      '- and 2 more',
    ]);
    expect(repo.dueReminders).toHaveBeenCalledWith('u1', 5);
  });

  it('AC-4: a digest without a due reminder has no section Reminders due', async () => {
    const { builder, repo } = setup();
    repo.dueReminders.mockResolvedValue({ texts: [], total: 0 });

    const text = await builder.build(LINK, PERIOD);

    expect(repo.dueReminders).toHaveBeenCalledWith('u1', 5);
    expect(text).not.toContain('Reminders due');
  });

  it('AC-5: a text with a line break is one line of the digest', async () => {
    const { builder, repo } = setup();
    repo.dueReminders.mockResolvedValue({ texts: ['first line\nsecond line'], total: 1 });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Reminders due').split('\n')).toEqual([
      'Reminders due',
      '- first line second line',
    ]);
  });

  it('AC-6: a text of 300 characters is cut to 120 characters that end with an ellipsis', async () => {
    const { builder, repo } = setup();
    repo.dueReminders.mockResolvedValue({ texts: ['a'.repeat(300)], total: 1 });

    const text = await builder.build(LINK, PERIOD);

    const line = section(text, 'Reminders due').split('\n')[1];
    expect(line).toBe(`- ${'a'.repeat(119)}…`);
    expect(line.slice(2)).toHaveLength(120);
  });

  it('AC-7: a digest with minimal text does not call dueReminders', async () => {
    const { builder, repo } = setup();

    await builder.build({ ...LINK, minimalText: true }, PERIOD);
    expect(repo.dueReminders).not.toHaveBeenCalled();

    // ... while a full digest of the same setup does read them, so the check above is not vacuous.
    await builder.build(LINK, PERIOD);
    expect(repo.dueReminders).toHaveBeenCalledWith('u1', 5);
  });

  it('AC-8: when dueReminders rejects, build rejects', async () => {
    const { builder, repo } = setup();
    repo.dueReminders.mockRejectedValue(new Error('reminders unreadable'));

    await expect(builder.build(LINK, PERIOD)).rejects.toThrow('reminders unreadable');
  });

  it('AC-3: actions are appended after findings with plural and singular wording', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.findingCounts.mockResolvedValue({ open: 1, errors: 0, opened: 1, closed: 0 });
    repo.openFindings.mockResolvedValue([{ checkId: 'job_silent', subjectName: 'job-1', severity: 'warning' }]);
    repo.actionCounts.mockResolvedValue({ stopped: 2, restarted: 1, ciPassed: 0, cleaned: 0, failed: 1 });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Operator').split('\n')).toEqual([
      'Operator',
      '- Open findings: 1. Opened: 1, closed: 0',
      '- Silent jobs: job-1',
      '- Actions: 2 jobs stopped, 1 runner restarted, 1 failed',
    ]);
    expect(repo.actionCounts).toHaveBeenCalledWith(START, END);
  });

  it('AC-4: a single stopped job is singular and zero action parts are omitted', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.actionCounts.mockResolvedValue({ stopped: 1, restarted: 0, ciPassed: 0, cleaned: 0, failed: 0 });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Operator')).toBe('Operator\n- Actions: 1 job stopped');
  });

  it('US-016 AC-3: cleaned jobs follow CI runs in the actions line with plural wording', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.actionCounts.mockResolvedValue({ stopped: 0, restarted: 0, ciPassed: 1, cleaned: 2, failed: 0 });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Operator')).toBe('Operator\n- Actions: 1 CI run passed after a rerun, 2 jobs cleaned up');
  });

  it('US-016 AC-4: one cleaned job uses singular wording', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.actionCounts.mockResolvedValue({ stopped: 0, restarted: 0, ciPassed: 0, cleaned: 1, failed: 0 });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Operator')).toBe('Operator\n- Actions: 1 job cleaned up');
  });

  it('US-016 AC-5: zero cleaned jobs add no cleaned-up part to an existing actions line', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.actionCounts.mockResolvedValue({ stopped: 0, restarted: 0, ciPassed: 1, cleaned: 0, failed: 0 });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Operator')).toBe('Operator\n- Actions: 1 CI run passed after a rerun');
  });

  it('US-011 AC-6: a passed rerun appears between restarted runners and failures', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.actionCounts.mockResolvedValue({ stopped: 1, restarted: 0, ciPassed: 1, cleaned: 0, failed: 1 });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Operator')).toContain('- Actions: 1 job stopped, 1 CI run passed after a rerun, 1 failed');
  });

  it('US-011 AC-7: multiple passed reruns use plural wording', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.actionCounts.mockResolvedValue({ stopped: 0, restarted: 0, ciPassed: 2, cleaned: 0, failed: 0 });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Operator')).toBe('Operator\n- Actions: 2 CI runs passed after a rerun');
  });

  it('AC-5: zero action counts do not add an Actions line', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });

    const text = await builder.build(LINK, PERIOD);

    expect(section(text, 'Operator')).toBe('');
  });

  it('AC-6: a user without fleet.operator.read does not read action counts', async () => {
    const { builder, repo } = setup({ globalKeys: ['project.read'] });

    await builder.build(LINK, PERIOD);

    expect(repo.actionCounts).not.toHaveBeenCalled();
  });

  it('AC-7: an unreadable action count rejects the digest build', async () => {
    const { builder, repo } = setup({ globalKeys: ['fleet.operator.read'] });
    repo.actionCounts.mockRejectedValue(new Error('actions unreadable'));

    await expect(builder.build(LINK, PERIOD)).rejects.toThrow('actions unreadable');
  });

  it('US-009: the whole text of a digest with every section, and the last line of the app', async () => {
    const { builder, repo } = setup({
      globalKeys: ['fleet.job.read', 'fleet.mission.read', 'fleet.operator.read'],
      home: view({ approvalsTotal: 1, missions: [mission()], missionsTotal: 1, jobsTotal: 1 }),
    });
    repo.finishedJobs.mockResolvedValue({
      counts: { completed: 4, failed: 1, escalated: 0, crashed: 0, cancelled: 0 },
      costUsd: '0.4200',
    });
    repo.missionRuns.mockResolvedValue({
      missions: [{ missionId: 'm1', name: 'search', projectSlug: 'acme', phases: 3, spentUsd: '1.2000', costCapUsd: '5.0000' }],
      total: 1,
    });
    repo.findingCounts.mockResolvedValue({ open: 1, errors: 1, opened: 3, closed: 1 });
    repo.openFindings.mockResolvedValue([
      { checkId: 'runner_unhealthy', severity: 'error', subjectName: 'wk-mac' },
    ]);

    const text = await builder.build(LINK, PERIOD);

    expect(text).toBe([
      'koda digest, 2026-12-31',
      '',
      'Needs you',
      '- Approvals: 1',
      '- Mission search (acme): paused, budget',
      '- Failed or blocked jobs: 1',
      '',
      'What ran',
      '- Jobs: 5, 4 completed, 1 failed, $0.42',
      '- Mission search (acme): 3 phases, $1.20 of $5.00',
      '',
      'Operator',
      '- Open findings: 1, 1 error. Opened: 3, closed: 1',
      '- Runner health: wk-mac',
      '',
      `${WEB}/`,
    ].join('\n'));
  });
});
