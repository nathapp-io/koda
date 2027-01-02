import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Fleet slice 4a contract (overview D116-D120): the committed openapi.json must carry what the CLI
 * and web build on. Regenerate with `bun run api:export-spec` from the repo root.
 */
interface SchemaNode {
  type?: string;
  required?: string[];
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  enum?: unknown[];
  pattern?: string;
  maxItems?: number;
  minItems?: number;
  maxLength?: number;
  description?: string;
  minimum?: number;
  maximum?: number;
  oneOf?: SchemaNode[];
}
interface Operation {
  parameters?: Array<{ name: string; in: string; required?: boolean }>;
  requestBody?: { content?: Record<string, { schema?: SchemaNode }> };
}
interface Spec {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, { properties?: Record<string, unknown>; required?: string[] }> };
}

const spec = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', '..', 'openapi.json'), 'utf-8')) as Spec;

describe('fleet OpenAPI contract', () => {
  it('US-005: documents the nax flow create body as the spec form and the handoff form, one of the two', () => {
    const body = spec.paths['/api/fleet/flows']?.['post']?.requestBody?.content?.['application/json']?.schema;
    const alternatives = body?.oneOf ?? [];
    expect(alternatives).toHaveLength(2);
    const [specForm, handoffForm] = alternatives;
    // The two forms are exclusive: the spec form asks for the specs, the handoff form for the
    // record, and neither asks for the other's key.
    expect(specForm.required).toEqual(expect.arrayContaining(['features', 'specSha', 'roles', 'costCapUsd', 'remoteUrl', 'branch']));
    expect(handoffForm.required).toEqual(expect.arrayContaining(['handoff', 'roles', 'costCapUsd', 'remoteUrl', 'branch']));
    expect(handoffForm.required).not.toContain('features');
    expect(specForm.required).not.toContain('handoff');
    // The shared top-level fields are the same in both forms.
    for (const key of ['roles', 'costCapUsd', 'remoteUrl', 'branch']) {
      expect(handoffForm.properties?.[key]).toEqual(specForm.properties?.[key]);
    }
    // The handoff's own shape: the feature, the lowercase head sha and the bounded record.
    const handoff = handoffForm.properties?.['handoff'];
    expect(handoff?.required).toEqual(['feature', 'headSha', 'record']);
    expect(handoff?.properties?.['headSha']?.pattern).toBe('^[a-f0-9]{40}$');
    const record = handoff?.properties?.['record'];
    expect(record?.minItems).toBe(1);
    // The limit is on the runs, not on the files: a run carries the two files of the protocol's
    // list, so a full record holds 20 runs of 2 files each.
    expect(record?.maxItems).toBe(40);
    expect(record?.description).toContain('20 distinct runs');
    expect(record?.items?.properties?.['file']?.enum).toEqual(['result.json', 'ledger.md']);
    expect(record?.items?.required).toEqual(['runId', 'file', 'mtimeMs', 'content']);
    // The mtime is the Date range `utimes` accepts, so the schema carries the parser's bound.
    expect(record?.items?.properties?.['mtimeMs']?.minimum).toBe(0);
    expect(record?.items?.properties?.['mtimeMs']?.maximum).toBe(8640000000000000);
  });

  it('US-004 AC-8: documents AGENT dispatch input and required agent fields', () => {
    const requestBody = spec.paths['/api/projects/{slug}/fleet/jobs']?.['post'] as {
      requestBody?: { content?: { 'application/json'?: { schema?: { $ref?: string } } } };
    } | undefined;
    const requestRef = requestBody?.requestBody?.content?.['application/json']?.schema?.$ref;
    const requestSchemaName = requestRef?.split('/').pop();
    const dispatch = requestSchemaName ? spec.components.schemas[requestSchemaName] : undefined;
    expect((dispatch?.properties?.['command'] as { enum?: string[] } | undefined)?.enum).toContain('AGENT');
    const agentRef = (dispatch?.properties?.['agent'] as { $ref?: string } | undefined)?.$ref;
    const agentSchemaName = agentRef?.split('/').pop();
    const agent = agentSchemaName ? spec.components.schemas[agentSchemaName] : undefined;
    expect(Object.keys(agent?.properties ?? {}).sort()).toEqual(expect.arrayContaining(['name', 'task']));
    expect(agent?.required).toEqual(expect.arrayContaining(['name', 'task']));
  });

  it('US-004 AC-11: exposes requester and thread labels on FleetJobDto', () => {
    expect(Object.keys(spec.components.schemas['FleetJobDto']?.properties ?? {})).toEqual(
      expect.arrayContaining(['requesterName', 'threadTitle']),
    );
  });

  it('exposes the job post-run stages (S2b (j) D433, D435; US-003 workflowStep)', () => {
    expect(Object.keys(spec.components.schemas['FleetJobDto']?.properties ?? {})).toContain('postRun');
    expect(Object.keys(spec.components.schemas['FleetJobPostRunDto']?.properties ?? {}).sort())
      .toEqual(['acceptance', 'finish', 'regression', 'workflowStep']);
  });

  it('declares the slug path param on every project-scoped fleet operation (D120)', () => {
    const scoped = Object.entries(spec.paths).filter(([path]) => path.startsWith('/api/projects/{slug}/fleet'));
    expect(scoped.length).toBeGreaterThanOrEqual(7);
    for (const [path, methods] of scoped) {
      for (const [method, op] of Object.entries(methods)) {
        const slug = (op.parameters ?? []).find((p) => p.name === 'slug' && p.in === 'path');
        expect({ path, method, slug: Boolean(slug?.required) }).toEqual({ path, method, slug: true });
      }
    }
  });

  it('exposes the runner boot fields and online state (#158, D116, D117)', () => {
    expect(Object.keys(spec.components.schemas['RunnerDto']?.properties ?? {})).toEqual(expect.arrayContaining(['bootId', 'bootedAt', 'online']));
  });

  it('US-001 AC-11: the ThreadDto kind enum carries the WORKSPACE kind', () => {
    const kind = spec.components.schemas['ThreadDto']?.properties?.['kind'] as { enum?: string[] } | undefined;
    expect(kind?.enum).toContain('WORKSPACE');
    expect(Object.keys(spec.components.schemas['ThreadDto']?.properties ?? {})).toContain('projectId');
  });

  it('exposes the project runner summaries and the repo check (D118, D119)', () => {
    expect(spec.paths['/api/projects/{slug}/fleet/runners']?.['get']).toBeDefined();
    expect(spec.paths['/api/fleet/repos/{id}/check']?.['post']).toBeDefined();
    expect(Object.keys(spec.components.schemas['RunnerSummaryDto']?.properties ?? {}).sort())
      .toEqual(['arch', 'enabled', 'id', 'labels', 'name', 'online', 'os', 'profileDescriptions', 'profiles', 'projectThreads', 'threadBackends', 'workspaceThreads']);
    expect(Object.keys(spec.components.schemas['RepoCheckResultDto']?.properties ?? {}).sort())
      .toEqual(['checkedAt', 'reachable', 'reason', 'repoId']);
  });

  it('exposes the auto-review route, its patch body and the six repo fields (US-003)', () => {
    // Fleet auto-review K1 part B: the settings live on the repo row, so the route answers the repo
    // and the listing carries the same six fields.
    const operation = spec.paths['/api/fleet/repos/{id}/auto-review']?.['patch'];
    expect(operation).toBeDefined();
    expect(Object.keys(spec.components.schemas['FleetRepoDto']?.properties ?? {}))
      .toEqual(expect.arrayContaining([
        'autoReview', 'autoReviewProfiles', 'autoReviewMaxCostUsd',
        'autoReviewEnabledById', 'autoReviewEnabledByType', 'autoReviewEnabledAt',
      ]));
    expect(Object.keys(spec.components.schemas['UpdateAutoReviewDto']?.properties ?? {}).sort())
      .toEqual(['enabled', 'intervalMinutes', 'maxCostUsd', 'profiles', 'trigger']);
    expect(JSON.stringify(operation)).toContain('#/components/schemas/UpdateAutoReviewDto');
    expect(JSON.stringify(operation)).toContain('#/components/schemas/FleetRepoDto');
  });

  it('exposes the review-settings routes, their body and the review fields a repo carries (US-002)', () => {
    // The instance default and the per-repo override: a read, an approval-gated write with its own
    // body DTO, and the four read fields the repos page and the auto-review dialog render.
    const read = spec.paths['/api/fleet/review-settings']?.['get'];
    const write = spec.paths['/api/fleet/review-settings']?.['patch'];
    expect(read).toBeDefined();
    expect(write).toBeDefined();
    expect(JSON.stringify(read)).toContain('#/components/schemas/FleetReviewSettingsDto');
    expect(JSON.stringify(write)).toContain('#/components/schemas/UpdateReviewSettingsDto');
    expect(JSON.stringify(write)).toContain('#/components/schemas/FleetReviewSettingsDto');
    // The write may answer 202 with the pending approval, like every other gated fleet write.
    expect(JSON.stringify(write)).toContain('202');
    expect(Object.keys(spec.components.schemas['UpdateReviewSettingsDto']?.properties ?? {}).sort())
      .toEqual(['intervalMinutes', 'trigger']);
    expect(Object.keys(spec.components.schemas['FleetReviewSettingsDto']?.properties ?? {}).sort())
      .toEqual(['githubWebhookConfigured', 'githubWebhookUrl', 'intervalMinutes', 'trigger', 'webhookBaseUrl']);
    expect(Object.keys(spec.components.schemas['FleetRepoDto']?.properties ?? {}))
      .toEqual(expect.arrayContaining([
        'autoReviewTrigger', 'autoReviewIntervalMinutes', 'autoReviewLastPolledAt', 'gitlabWebhookSecretSet',
      ]));
  });

  it('exposes the fix-checks route, its body and the repo field (fleet FIX US-001)', () => {
    // The repo-level, default-off switch `nax bot fix` reads: a patch route with its own body DTO,
    // and the setting on the repo the listing and the route answer.
    const operation = spec.paths['/api/fleet/repos/{id}/fix-checks']?.['patch'];
    expect(operation).toBeDefined();
    expect(Object.keys(spec.components.schemas['FleetRepoDto']?.properties ?? {}))
      .toEqual(expect.arrayContaining(['fixTrustDetectedChecks']));
    expect(Object.keys(spec.components.schemas['UpdateFixChecksDto']?.properties ?? {}))
      .toEqual(['trustDetectedChecks']);
    expect(JSON.stringify(operation)).toContain('#/components/schemas/UpdateFixChecksDto');
    expect(JSON.stringify(operation)).toContain('#/components/schemas/FleetRepoDto');
  });

  it('exposes the fix-unprotected route, its body and the repo field', () => {
    const operation = spec.paths['/api/fleet/repos/{id}/fix-unprotected']?.['patch'];
    expect(operation).toBeDefined();
    expect(Object.keys(spec.components.schemas['FleetRepoDto']?.properties ?? {}))
      .toEqual(expect.arrayContaining(['fixAllowUnprotected']));
    expect(Object.keys(spec.components.schemas['UpdateFixUnprotectedDto']?.properties ?? {}))
      .toEqual(['allowUnprotected']);
    expect(JSON.stringify(operation)).toContain('#/components/schemas/UpdateFixUnprotectedDto');
    expect(JSON.stringify(operation)).toContain('#/components/schemas/FleetRepoDto');
  });

  it('exposes the rule-override routes, their body and the repo summary (US-007)', () => {
    // #370: the three rule-override routes, the body they take and the summary a repo listing
    // carries. The read is not gated, so it has no 202; the two writes have one.
    const read = spec.paths['/api/fleet/repos/{id}/rule-override']?.['get'];
    const set = spec.paths['/api/fleet/repos/{id}/rule-override']?.['put'];
    const clear = spec.paths['/api/fleet/repos/{id}/rule-override']?.['delete'];
    expect(read).toBeDefined();
    expect(set).toBeDefined();
    expect(clear).toBeDefined();
    expect(JSON.stringify(read)).toContain('#/components/schemas/RuleOverrideDto');
    expect(JSON.stringify(set)).toContain('#/components/schemas/FleetRepoDto');
    expect(JSON.stringify(clear)).toContain('#/components/schemas/FleetRepoDto');
    expect(Object.keys(spec.components.schemas['RuleOverrideDto']?.properties ?? {}).sort())
      .toEqual(['context', 'rules', 'rulesMode', 'sha256', 'updatedAt']);
    expect(Object.keys(spec.components.schemas['RuleOverrideSummaryDto']?.properties ?? {}).sort())
      .toEqual(['contextMode', 'ruleFiles', 'rulesMode', 'sha256', 'updatedAt']);
    expect(Object.keys(spec.components.schemas['FleetRepoDto']?.properties ?? {})).toContain('ruleOverride');
  });

  it('exposes the rule override a job was assigned (US-008)', () => {
    // #370: the job page reads the summary of the repo rule override a job was assigned. The summary is
    // a null-able object on the job, never the rule bodies.
    expect(Object.keys(spec.components.schemas['FleetJobDto']?.properties ?? {})).toContain('ruleOverride');
    expect(Object.keys(spec.components.schemas['JobRuleOverrideSummaryDto']?.properties ?? {}).sort())
      .toEqual(['contextMode', 'ruleFiles', 'rulesMode', 'sha256']);
  });

  it('exposes the thread run route and its body (US-007)', () => {
    expect(spec.paths['/api/projects/{slug}/threads/{id}/run']?.['post']).toBeDefined();
    const schemas = spec.components.schemas as Record<string, unknown>;
    expect(JSON.stringify(schemas['RunThreadDto'])).toContain('escalate');
  });

  it('exposes the web-facing thread facts: detail refusal and the list kill-switch flag (US-001)', () => {
    expect(Object.keys(spec.components.schemas['ThreadDetailDto']?.properties ?? {})).toContain('sendRefusal');
    expect(Object.keys(spec.components.schemas['ThreadDetailDto']?.properties ?? {})).toContain('handoff');
    expect(Object.keys(spec.components.schemas['ThreadListDto']?.properties ?? {})).toContain('threadsEnabled');
  });

  it('exposes the thread detail pending actions and their entry shape (S5b US-004, 2a-D12)', () => {
    expect(Object.keys(spec.components.schemas['ThreadDetailDto']?.properties ?? {})).toContain('pendingActions');
    expect(Object.keys(spec.components.schemas['PendingActionDto']?.properties ?? {}).sort())
      .toEqual(['approvalId', 'createdAt', 'expiresAt', 'id', 'preview', 'projectSlug', 'tool']);
    expect(JSON.stringify(spec.components.schemas['ThreadDetailDto']?.properties?.['pendingActions']))
      .toContain('#/components/schemas/PendingActionDto');
  });

  it('exposes the thread pending approvals and their entry shape (thread-agents-modes US-007)', () => {
    expect(Object.keys(spec.components.schemas['ThreadDto']?.properties ?? {})).toContain('pendingApprovals');
    expect(Object.keys(spec.components.schemas['WorkspaceThreadDto']?.properties ?? {})).toContain('pendingApprovals');
    expect(Object.keys(spec.components.schemas['ThreadPendingApprovalDto']?.properties ?? {}).sort())
      .toEqual(['command', 'delivery', 'expiresAt', 'reason', 'requestId', 'summary', 'tool', 'unsandboxed', 'webExposure', 'webReview']);
    expect(spec.components.schemas['ThreadPendingApprovalDto']?.required).toEqual(['requestId', 'tool', 'summary', 'expiresAt']);
    // B3: the decision's delivery outcome is a nested schema, and it is what tells the card a decision was refused.
    expect(JSON.stringify(spec.components.schemas['ThreadPendingApprovalDto']?.properties?.['delivery']))
      .toContain('#/components/schemas/ThreadApprovalDeliveryDto');
    expect(Object.keys(spec.components.schemas['ThreadApprovalDeliveryDto']?.properties ?? {}).sort())
      .toEqual(['at', 'decision', 'detail', 'result']);
  });

  it('exposes the web trust review and the optional grant on the thread approval contract (thread-web-trust US-006)', () => {
    const pending = spec.components.schemas['ThreadPendingApprovalDto'];
    // AC-1: the pending entry publishes the optional *typed* review the page renders before trusting.
    const review = pending?.properties?.['webReview'];
    expect(JSON.stringify(review)).toContain('#/components/schemas/ThreadWebReviewDto');
    expect(pending?.required).not.toContain('webReview');
    expect(Object.keys(spec.components.schemas['ThreadWebReviewDto']?.properties ?? {}).sort())
      .toEqual(['incomplete', 'readCount', 'reads']);
    expect(spec.components.schemas['ThreadWebReviewDto']?.required).toEqual(['readCount', 'incomplete', 'reads']);
    const reads = spec.components.schemas['ThreadWebReviewDto']?.properties?.['reads'] as SchemaNode | undefined;
    expect(reads?.type).toBe('array');
    expect(JSON.stringify(reads?.items)).toContain('#/components/schemas/ThreadWebReviewReadDto');
    expect(Object.keys(spec.components.schemas['ThreadWebReviewReadDto']?.properties ?? {}).sort())
      .toEqual(['seq', 'title', 'url']);

    // AC-2: the decision body documents the optional grant, and confirmOmitted with it.
    const decision = spec.components.schemas['DecideThreadApprovalDto'];
    const webTrust = decision?.properties?.['webTrust'] as SchemaNode | undefined;
    expect(webTrust).toBeDefined();
    expect(webTrust?.type).toBe('object');
    expect(webTrust?.description).toContain('throughReadCount');
    expect(webTrust?.description).toContain('confirmOmitted');
    expect(decision?.required).toEqual(['decision']);
  });

  it('exposes the budget routes on both prefixes and the budget_paused misfit (S1b §2.3, §2.4)', () => {
    for (const base of ['/api/fleet/budgets', '/api/projects/{slug}/fleet/budgets']) {
      expect(spec.paths[base]?.['get']).toBeDefined();
      expect(spec.paths[base]?.['post']).toBeDefined();
      expect(spec.paths[`${base}/{id}`]?.['patch']).toBeDefined();
      expect(spec.paths[`${base}/{id}`]?.['delete']).toBeDefined();
      expect(spec.paths[`${base}/{id}/resume`]?.['post']).toBeDefined();
    }
    expect(Object.keys(spec.components.schemas['BudgetPolicyDto']?.properties ?? {}))
      .toEqual(expect.arrayContaining(['scopeType', 'windowKind', 'amountUsd', 'spentUsd', 'windowStart', 'paused', 'warnReached']));
    expect(JSON.stringify(spec.components.schemas['PlacementMisfitDto'])).toContain('budget_paused');
  });

  it('exposes thread modes on create/response and both misfit enums', () => {
    for (const schema of ['PlacementMisfitDto', 'AttentionReasonDto']) expect(JSON.stringify(spec.components.schemas[schema])).toContain('thread_modes');
    for (const schema of ['ThreadDto', 'CreateThreadDto']) expect(spec.components.schemas[schema]?.properties?.mode).toMatchObject({ enum: ['read', 'ask', 'full'] });
  });

  it('exposes the project_threads misfit on the dispatch and dashboard enums (US-005)', () => {
    expect(JSON.stringify(spec.components.schemas['PlacementMisfitDto'])).toContain('project_threads');
    expect(JSON.stringify(spec.components.schemas['AttentionReasonDto'])).toContain('project_threads');
  });

  it('exposes the schedule routes, the job schedule filter and the job schedule fields (S1b §3.4)', () => {
    const base = '/api/projects/{slug}/fleet/schedules';
    expect(spec.paths[base]?.['get']).toBeDefined();
    expect(spec.paths[base]?.['post']).toBeDefined();
    expect(spec.paths[`${base}/{id}`]?.['get']).toBeDefined();
    expect(spec.paths[`${base}/{id}`]?.['patch']).toBeDefined();
    expect(spec.paths[`${base}/{id}`]?.['delete']).toBeDefined();
    expect(spec.paths[`${base}/{id}/enable`]?.['post']).toBeDefined();
    expect(spec.paths[`${base}/{id}/disable`]?.['post']).toBeDefined();
    expect(Object.keys(spec.components.schemas['ScheduleDto']?.properties ?? {}))
      .toEqual(expect.arrayContaining(['cron', 'timezone', 'feature', 'enabled', 'nextFireAt', 'disabledReason', 'noProgressTicks', 'lastPassedCount', 'totalCostUsd']));
    expect(Object.keys(spec.components.schemas['FleetJobDto']?.properties ?? {})).toEqual(expect.arrayContaining(['scheduleId', 'coalescedCount']));
    const listParams = spec.paths['/api/projects/{slug}/fleet/jobs']?.['get']?.parameters ?? [];
    expect(listParams.map((p) => p.name)).toContain('scheduleId');
  });

  it('keeps the test-only hooks out of the contract (3b D213)', () => {
    expect(Object.keys(spec.paths).filter((path) => path.includes('test-hooks'))).toEqual([]);
  });

  it('AC-2: removes the retired fleet approval adapter routes and schemas (US-010)', () => {
    expect(Object.keys(spec.paths).filter((path) =>
      path.startsWith('/api/fleet/approvals') ||
      path.startsWith('/api/projects/{slug}/fleet/approvals') ||
      path.startsWith('/api/fleet/approval-counts'),
    )).toEqual([]);
    for (const name of ['FleetApprovalDto', 'DecideApprovalDto', 'ApprovalCountsDto', 'ProjectApprovalCountDto', 'RequeueCandidateDto']) {
      expect(spec.components.schemas).not.toHaveProperty(name);
    }
  });

  it('exposes the log read routes and their schemas (S2a §3)', () => {
    const base = '/api/projects/{slug}/fleet/jobs/{id}/logs';
    expect(spec.paths[base]?.['get']).toBeDefined();
    expect(spec.paths[`${base}/{stream}/entries`]?.['get']).toBeDefined();
    expect(spec.paths[`${base}/{stream}/raw`]?.['get']).toBeDefined();
    expect((spec.paths[`${base}/{stream}/entries`]?.['get']?.parameters ?? []).map((p) => p.name))
      .toEqual(expect.arrayContaining(['slug', 'id', 'stream', 'leaseEpoch', 'cursor', 'direction', 'limit', 'level', 'storyId', 'stage', 'role', 'q']));
    expect(Object.keys(spec.components.schemas['FleetJobLogEntriesDto']?.properties ?? {}).sort())
      .toEqual(['atEnd', 'complete', 'entries', 'nextCursor', 'scannedFrom', 'scannedTo', 'size', 'truncated']);
    expect(Object.keys(spec.components.schemas['FleetJobLogStreamDto']?.properties ?? {}))
      .toEqual(expect.arrayContaining(['stream', 'sizeBytes', 'complete', 'truncated', 'source', 'expired', 'updatedAt']));
  });

  it('exposes the analytics routes and their response shapes (S2b §4, D377, D382, D383)', () => {
    for (const route of ['spend', 'quality', 'stories', 'jobs', 'ingest']) {
      expect(spec.paths[`/api/projects/{slug}/fleet/analytics/${route}`]?.['get']).toBeDefined();
    }
    expect(spec.paths['/api/projects/{slug}/fleet/jobs/{id}/analytics']?.['get']).toBeDefined();
    expect(spec.paths['/api/fleet/analytics/spend']?.['get']).toBeDefined();
    expect(spec.paths['/api/fleet/analytics']?.['delete']).toBeDefined();
    const props = (name: string) => Object.keys(spec.components.schemas[name]?.properties ?? {}).sort();
    expect(props('SpendAnalyticsDto')).toEqual(['bucket', 'groupBy', 'series', 'totals', 'window']);
    expect(props('SpendSeriesDto')).toEqual(['costUsd', 'folded', 'key', 'label', 'points', 'tokens']);
    expect(props('StoriesAnalyticsDto')).toEqual(['rows', 'window']);
    expect(props('JobAnalyticsRowDto')).toEqual(['command', 'costUsd', 'driftUsd', 'featureName', 'finishedAt', 'jobId', 'ledgerCostUsd', 'state']);
    expect(props('JobAnalyticsDto')).toEqual(['byModel', 'byRole', 'byStage', 'corrected', 'ingest', 'jobId', 'ledgerCostUsd', 'liveCostUsd', 'reviews', 'stories']);
    expect(props('SpendTotalsDto')).toEqual(['cacheShare', 'costUsd', 'jobs', 'medianJobCostUsd', 'tokens']);
    expect(props('IngestHealthDto')).toEqual(['failed', 'pending', 'window']);
    const spendParams = (path: string) => (spec.paths[path]?.['get']?.parameters ?? []).map((p) => p.name);
    expect(spendParams('/api/projects/{slug}/fleet/analytics/spend')).toContain('top');
    expect(spendParams('/api/fleet/analytics/spend')).toContain('top');
  });

  it('AC-10 and AC-11: dashboard job schemas document nullable thread titles', () => {
    const active = spec.components.schemas['DashboardActiveJobDto'];
    const recent = spec.components.schemas['DashboardRecentJobDto'];
    expect(active?.required).toContain('threadTitle');
    expect(active?.properties?.['threadTitle']).toMatchObject({ type: 'string', nullable: true });
    expect(recent?.required).toContain('threadTitle');
    expect(recent?.properties?.['threadTitle']).toMatchObject({ type: 'string', nullable: true });
  });

  it('exposes the dashboard routes and schemas (S2b (c) §1-§2)', () => {
    expect(spec.paths['/api/fleet/dashboard']?.['get']).toBeDefined();
    expect(spec.paths['/api/projects/{slug}/fleet/dashboard']?.['get']).toBeDefined();
    expect(Object.keys(spec.components.schemas['FleetDashboardDto']?.properties ?? {}).sort())
      .toEqual(['activeJobs', 'activeTruncated', 'attention', 'counts', 'generatedAt', 'recentJobs', 'recentTruncated', 'runners']);
    expect(Object.keys(spec.components.schemas['AttentionItemDto']?.properties ?? {}))
      .toEqual(expect.arrayContaining(['key', 'kind', 'severity', 'subjectType', 'since', 'stage', 'verdict', 'reasons', 'reasonsTotal', 'conditions']));
    expect(JSON.stringify(spec.components.schemas['AttentionItemDto'])).toContain('fits_not_placed');
    expect(Object.keys(spec.components.schemas['RunnerConditionDto']?.properties ?? {}))
      .toEqual(expect.arrayContaining(['type', 'jobsHeld', 'providerId', 'why', 'version', 'latest']));
    expect(spec.components.schemas['AttentionReasonDto']).toBeDefined();
  });

  it('exposes the operator routes and the findings page schema (operator findings US-004)', () => {
    // B3: the findings answer is a page of OperatorFindingDto, so a schema-based client can read both
    // the six envelope fields and each finding, whose item is the dashboard's AttentionItemDto.
    const findings = spec.paths['/api/fleet/operator/findings']?.['get'];
    expect(findings).toBeDefined();
    expect(JSON.stringify(findings)).toContain('#/components/schemas/OperatorFindingPageDto');
    const page = spec.components.schemas['OperatorFindingPageDto'];
    expect(Object.keys(page?.properties ?? {}).sort())
      .toEqual(['current', 'hasNext', 'hasPrev', 'records', 'size', 'total']);
    expect(page?.required ?? []).toEqual(expect.arrayContaining(['records', 'total', 'current', 'size', 'hasNext', 'hasPrev']));
    expect(JSON.stringify(page?.properties?.['records'])).toContain('#/components/schemas/OperatorFindingDto');
    const finding = spec.components.schemas['OperatorFindingDto'];
    expect(Object.keys(finding?.properties ?? {}).sort())
      .toEqual(['checkId', 'closeReason', 'closedAt', 'id', 'item', 'lastSeenAt', 'openedAt', 'severity']);
    expect(JSON.stringify(finding?.properties?.['item'])).toContain('#/components/schemas/AttentionItemDto');
    expect(Object.keys(spec.components.schemas['OperatorOverviewDto']?.properties ?? {}).sort())
      .toEqual(['actions', 'checks', 'generatedAt', 'projects']);
  });

  it('exposes the operator action log and the action switch routes (operator-actions US-011)', () => {
    const list = spec.paths['/api/fleet/operator/actions']?.['get'];
    expect(list).toBeDefined();
    expect(JSON.stringify(list)).toContain('#/components/schemas/OperatorActionPageDto');
    expect((list?.parameters ?? []).map((p) => p.name)).toEqual(
      expect.arrayContaining(['current', 'size', 'projectId']),
    );
    const page = spec.components.schemas['OperatorActionPageDto'];
    expect(Object.keys(page?.properties ?? {}).sort())
      .toEqual(['current', 'hasNext', 'hasPrev', 'records', 'size', 'total']);
    expect(JSON.stringify(page?.properties?.['records'])).toContain('#/components/schemas/OperatorActionDto');
    // No user and no boot id: the ten fields of the log row, and nothing of the stored evidence else.
    // operator-leftovers US-013: the log row also carries the leftover report's count and programs.
    expect(Object.keys(spec.components.schemas['OperatorActionDto']?.properties ?? {}).sort()).toEqual([
      'ciJobs', 'finishedAt', 'id', 'ignoredCancels', 'kind', 'outcome', 'processes', 'programs',
      'projectSlug', 'silentSec', 'startedAt', 'subjectId', 'subjectName', 'url',
    ]);
    const patch = spec.paths['/api/fleet/operator/actions/{id}']?.['patch'];
    expect(patch).toBeDefined();
    expect(JSON.stringify(patch)).toContain('#/components/schemas/UpdateOperatorActionDto');
    expect(JSON.stringify(patch)).toContain('#/components/schemas/OperatorActionSwitchDto');
    expect(JSON.stringify(patch)).toContain('202');
    expect(Object.keys(spec.components.schemas['UpdateOperatorActionDto']?.properties ?? {})).toEqual(['enabled']);
    expect(Object.keys(spec.components.schemas['OperatorActionSwitchDto']?.properties ?? {}).sort())
      .toEqual(['enabled', 'id']);
  });

  it('documents the CI target and sync token routes, and no token in an answer', () => {
    const routes: Array<[string, string, string]> = [
      ['/api/fleet/secrets/{id}/targets', 'get', 'fleet.secret.read'],
      ['/api/fleet/secrets/{id}/targets', 'post', 'fleet.secret.update'],
      ['/api/fleet/secrets/{id}/targets/{targetId}', 'delete', 'fleet.secret.update'],
      ['/api/fleet/secrets/{id}/sync', 'post', 'fleet.secret.update'],
      ['/api/projects/{slug}/secrets/{id}/targets', 'get', 'project.secret.read'],
      ['/api/projects/{slug}/secrets/{id}/targets', 'post', 'project.secret.update'],
      ['/api/projects/{slug}/secrets/{id}/targets/{targetId}', 'delete', 'project.secret.update'],
      ['/api/projects/{slug}/secrets/{id}/sync', 'post', 'project.secret.update'],
      ['/api/projects/{slug}/fleet/repos/{repoId}/ci-token', 'get', 'project.secret.read'],
      ['/api/projects/{slug}/fleet/repos/{repoId}/ci-token', 'put', 'project.secret.update'],
      ['/api/projects/{slug}/fleet/repos/{repoId}/ci-token', 'delete', 'project.secret.update'],
    ];
    for (const [path, method, key] of routes) {
      const operation = spec.paths[path]?.[method] as { summary?: string; responses?: Record<string, unknown> } | undefined;
      expect([path, method, operation?.summary]).toEqual([path, method, expect.stringContaining(`(${key})`)]);
      expect(operation?.responses).toHaveProperty('403');
    }
    expect(Object.keys(spec.components.schemas['CiTokenDto']?.properties ?? {})).not.toContain('token');
    expect(Object.keys(spec.components.schemas['CiTargetDto']?.properties ?? {})).not.toContain('leaseUntil');
  });

  it('secret-store-core: documents the key and the 403 of every secret route, and no value in an answer', () => {
    const routes: Array<[string, string, string]> = [
      ['/api/fleet/secrets', 'get', 'fleet.secret.read'],
      ['/api/fleet/secrets', 'post', 'fleet.secret.create'],
      ['/api/fleet/secrets/{id}', 'patch', 'fleet.secret.update'],
      ['/api/fleet/secrets/{id}', 'delete', 'fleet.secret.delete'],
      ['/api/projects/{slug}/secrets', 'get', 'project.secret.read'],
      ['/api/projects/{slug}/secrets', 'post', 'project.secret.create'],
      ['/api/projects/{slug}/secrets/{id}', 'patch', 'project.secret.update'],
      ['/api/projects/{slug}/secrets/{id}', 'delete', 'project.secret.delete'],
    ];
    const documented = routes.map(([path, method, key]) => {
      const op = (spec.paths[path]?.[method] ?? {}) as { summary?: string; responses?: Record<string, unknown> };
      return { path, method, key, summary: op.summary ?? null, forbidden: op.responses?.['403'] !== undefined };
    });
    expect(documented).toEqual(
      routes.map(([path, method, key]) => ({ path, method, key, summary: expect.stringContaining(`(${key}`), forbidden: true })),
    );
    const answer = Object.keys(spec.components.schemas['SecretDto']?.properties ?? {});
    expect(answer).toContain('name');
    expect(answer).not.toContain('value');
    expect(answer).not.toContain('storeKey');
    // The level is fixed: the patch body does not offer it.
    expect(Object.keys(spec.components.schemas['UpdateSecretDto']?.properties ?? {})).not.toContain('level');
  });

  it('documents the permission key and the 403 of every project fleet read (P1d US-004)', () => {
    // The committed spec is the CLI's and web's contract, so a migrated route must read as one that
    // needs its catalog key — a stale openapi.json still advertises "project member" (R10) and no 403.
    const routes: Array<[string, string, string]> = [
      ['/api/projects/{slug}/fleet/jobs/{id}/logs', 'get', 'fleet.job.logs.read'],
      ['/api/projects/{slug}/fleet/jobs/{id}/logs/{stream}/entries', 'get', 'fleet.job.logs.read'],
      ['/api/projects/{slug}/fleet/jobs/{id}/logs/{stream}/raw', 'get', 'fleet.job.logs.read'],
      ['/api/projects/{slug}/fleet/jobs/{id}/bundle', 'get', 'fleet.job.bundle.read'],
      ['/api/projects/{slug}/fleet/analytics/spend', 'get', 'fleet.analytics.read'],
      ['/api/projects/{slug}/fleet/analytics/quality', 'get', 'fleet.analytics.read'],
      ['/api/projects/{slug}/fleet/analytics/stories', 'get', 'fleet.analytics.read'],
      ['/api/projects/{slug}/fleet/analytics/jobs', 'get', 'fleet.analytics.read'],
      ['/api/projects/{slug}/fleet/analytics/ingest', 'get', 'fleet.analytics.read'],
      ['/api/projects/{slug}/fleet/jobs/{id}/analytics', 'get', 'fleet.analytics.read'],
      ['/api/projects/{slug}/fleet/dashboard', 'get', 'fleet.dashboard.read'],
      ['/api/projects/{slug}/fleet/model-providers', 'get', 'project.credential.read'],
      ['/api/projects/{slug}/fleet/runners', 'get', 'fleet.runner.read'],
      ['/api/projects/{slug}/fleet/repos', 'get', 'fleet.repo.read'],
    ];
    const documented = routes.map(([path, method, key]) => {
      const op = (spec.paths[path]?.[method] ?? {}) as {
        summary?: string;
        responses?: Record<string, unknown>;
      };
      return { path, key, summary: op.summary ?? null, forbidden: op.responses?.['403'] !== undefined };
    });
    expect(documented).toEqual(
      routes.map(([path, , key]) => ({ path, key, summary: expect.stringContaining(`(${key}`), forbidden: true })),
    );
  });

  it('documents the permission key and the 403 of every global fleet admin route (P1d US-008)', () => {
    // The global counterpart of the US-004 case above: every route this story migrated names its
    // catalog key in its summary and documents the refusal, so the committed spec keeps saying the
    // key decides instead of the legacy "global admin" gate.
    const routes: Array<[string, string, string]> = [
      ['/api/fleet/analytics/spend', 'get', 'fleet.analytics.read'],
      ['/api/fleet/analytics', 'delete', 'fleet.analytics.delete'],
      ['/api/fleet/dashboard', 'get', 'fleet.dashboard.read'],
      ['/api/fleet/credential-board', 'get', 'fleet.credential.read'],
      ['/api/fleet/ingest', 'get', 'fleet.ingest.read'],
      ['/api/fleet/ingest/backfill', 'post', 'fleet.ingest.backfill'],
      ['/api/fleet/ingest/jobs/{jobId}/rerun', 'post', 'fleet.ingest.rerun'],
      ['/api/fleet/ingest/rerun-outdated', 'post', 'fleet.ingest.rerun'],
      ['/api/fleet/repos', 'get', 'fleet.repo.read'],
      ['/api/fleet/repos', 'post', 'fleet.repo.create'],
      ['/api/fleet/repos/{id}/check', 'post', 'fleet.repo.check'],
      ['/api/fleet/repos/{id}/auto-review', 'patch', 'fleet.repo.review.configure'],
      ['/api/fleet/repos/{id}/fix-checks', 'patch', 'fleet.repo.review.configure'],
      ['/api/fleet/repos/{id}/fix-unprotected', 'patch', 'fleet.repo.fix.unprotected'],
      ['/api/fleet/repos/{id}/gitlab-credentials', 'patch', 'fleet.repo.credentials.update'],
      ['/api/fleet/repos/{id}/gitlab-webhook-secret', 'post', 'fleet.repo.credentials.update'],
      ['/api/fleet/repos/{id}/rule-override', 'get', 'fleet.repo.rules.configure'],
      ['/api/fleet/repos/{id}/rule-override', 'put', 'fleet.repo.rules.configure'],
      ['/api/fleet/repos/{id}/rule-override', 'delete', 'fleet.repo.rules.configure'],
      ['/api/fleet/repos/{id}', 'delete', 'fleet.repo.delete'],
      ['/api/fleet/enrollments', 'get', 'fleet.enrollment.read'],
      ['/api/fleet/enrollments', 'post', 'fleet.enrollment.create'],
      ['/api/fleet/runners', 'get', 'fleet.runner.read'],
      ['/api/fleet/runners/{id}', 'get', 'fleet.runner.read'],
      ['/api/fleet/runners/{id}', 'patch', 'fleet.runner.update'],
      ['/api/fleet/runners/{id}/reprobe', 'post', 'fleet.runner.update'],
      ['/api/fleet/runners/{id}', 'delete', 'fleet.runner.delete'],
    ];
    const documented = routes.map(([path, method, key]) => {
      const op = (spec.paths[path]?.[method] ?? {}) as {
        summary?: string;
        responses?: Record<string, unknown>;
      };
      return { path, method, key, summary: op.summary ?? null, forbidden: op.responses?.['403'] !== undefined };
    });
    expect(documented).toEqual(
      routes.map(([path, method, key]) => ({ path, method, key, summary: expect.stringContaining(`(${key}`), forbidden: true })),
    );
    // The activity feed answers its key in the handler (`projectIdsWithKey`), so its own 403 is gone:
    // the route cannot refuse a caller, it filters the rows for them.
    const activity = spec.paths['/api/fleet/activity']?.['get'] as { summary?: string; responses?: Record<string, unknown> } | undefined;
    expect(activity?.summary).toContain('fleet.activity.read');
    expect(activity?.responses?.['403']).toBeUndefined();
  });

  it('exposes the credential board (S3 §4.4)', () => {
    expect(spec.paths['/api/fleet/credential-board']?.['get']).toBeDefined();
    expect(Object.keys(spec.components.schemas['CredentialBoardDto']?.properties ?? {}).sort())
      .toEqual(['generatedAt', 'kodaKeys', 'profiles', 'providers', 'runners', 'warnDays']);
    expect(JSON.stringify(spec.components.schemas['CredentialCellDto'])).toContain('expiring');
    expect(JSON.stringify(spec.components.schemas['RunnerConditionDto'])).toContain('expiring');
  });

  /** C10 US-007: the board answers the koda column and each runner's vault state to the web and CLI. */
  it('exposes the credential board koda keys and runner vault state (C10 US-007)', () => {
    const kodaKeyProps = Object.keys(spec.components.schemas['KodaKeyDto']?.properties ?? {});
    expect(kodaKeyProps.sort()).toEqual(['last4', 'name', 'providerId', 'updatedAt']);
    expect(kodaKeyProps).not.toContain('key');
    expect(kodaKeyProps).not.toContain('encryptedKey');
    expect(JSON.stringify(spec.components.schemas['CredentialBoardDto']?.properties?.['kodaKeys']))
      .toContain('#/components/schemas/KodaKeyDto');
    expect(Object.keys(spec.components.schemas['CredentialBoardRunnerDto']?.properties ?? {}))
      .toEqual(expect.arrayContaining(['providerVault']));
  });

  /**
   * Fleet model access US-002: the project's model-providers read. AC-9 and AC-10 are the two halves
   * the project fleet read table above asserts for every migrated route; this case names them apart so
   * a regression in either one reads as the AC it breaks.
   */
  it('US-002 AC-9/AC-10: documents the model-providers read under project.credential.read with its 403', () => {
    const operation = (spec.paths['/api/projects/{slug}/fleet/model-providers']?.['get'] ?? {}) as {
      summary?: string;
      responses?: Record<string, unknown>;
    };

    // AC-9: the refusal is a documented response, not only a guard.
    expect(operation.responses?.['403']).toBeDefined();
    // AC-10: the summary names the catalog key the route enforces.
    expect(operation.summary).toContain('(project.credential.read');
  });
});


it('workspace AC-5 exposes workspace_threads in placement, attention and credential board', () => {
  expect(JSON.stringify(spec.components.schemas['PlacementMisfitDto'])).toContain('workspace_threads');
  expect(JSON.stringify(spec.components.schemas['AttentionReasonDto'])).toContain('workspace_threads');
  expect(JSON.stringify(spec.components.schemas['ProfileCellDto'])).toContain('workspace_threads');
});

it('US-004 exposes trust_domain in placement, attention and credential board', () => {
  expect(JSON.stringify(spec.components.schemas['PlacementMisfitDto'])).toContain('trust_domain');
  expect(JSON.stringify(spec.components.schemas['AttentionReasonDto'])).toContain('trust_domain');
  expect(JSON.stringify(spec.components.schemas['ProfileCellDto'])).toContain('trust_domain');
});
