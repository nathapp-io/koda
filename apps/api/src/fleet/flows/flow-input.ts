import { posix } from 'node:path';
import { ValidationAppException } from '@nathapp/nestjs-common';
import { parseFlowRemoteUrl } from './flow-remote-url';
import { parseTicketRef } from '../../common/utils/ticket-ref.util';
import { FEATURE_RE, GIT_REF_RE } from '../jobs/dispatch-input';
import { MAX_DISPATCH_TICKETS } from '../tickets/ticket-refs';

export type FlowEntry = 'THREAD' | 'NAX';
export interface NormalizedFlowFeature {
  feature: string;
  specPath: string;
  dependsOn: string[];
  /** #849: refs of the tickets the feature delivers. Absent takes the thread's own ticket; an empty list takes none. */
  tickets?: string[];
}
export interface NormalizedFlowInput {
  features: NormalizedFlowFeature[];
  roles: { reviewer: string; supervisor: string };
  costCapUsd: string;
  remoteUrl?: string;
  branch?: string;
  specSha?: string;
  /** mock-flow-checks, thread entry only: the caller saw the missing-mock notice and started anyway. */
  ackNoMock?: boolean;
}

export interface NormalizedNaxFlowInput extends NormalizedFlowInput {
  remoteUrl: string;
  branch: string;
  specSha: string;
}

const ROLE_RE = /^[A-Za-z0-9._:/\x5b\x5d=,-]{1,200}$/;
const SPEC_SHA_RE = /^[a-f0-9]{40}$/;
const COST_RE = /^\d+(?:\.\d{1,4})?$/;

function fail(property: string): never {
  throw new ValidationAppException({ reason: property }, 'fleet.flowInput');
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface NormalizedFlowCommonInput {
  roles: { reviewer: string; supervisor: string };
  costCapUsd: string;
  remoteUrl?: string;
  branch?: string;
}

/**
 * The one cost-cap rule every flow body shares (create, handoff and the thread bundle's pins): a
 * positive number or decimal string, at most 1000 USD and at most four decimal places.
 */
export function isValidCostCapUsd(value: unknown): boolean {
  return (typeof value === 'number' || typeof value === 'string')
    && Number.isFinite(Number(value)) && Number(value) > 0 && Number(value) <= 1000 && COST_RE.test(String(value));
}

/**
 * The reviewer/supervisor pair every flow body carries. `fail` is the caller's own refusal, so a
 * bundle pin list and a flow create body each answer under their own i18n prefix.
 */
export function parseFlowRoles(
  roles: unknown,
  fail: (property: string) => never,
): { reviewer: string; supervisor: string } {
  if (!isRecord(roles) || typeof roles.reviewer !== 'string' || !ROLE_RE.test(roles.reviewer)) fail('roles.reviewer');
  if (!isRecord(roles) || typeof roles.supervisor !== 'string' || !ROLE_RE.test(roles.supervisor)) fail('roles.supervisor');
  return { reviewer: roles.reviewer, supervisor: roles.supervisor };
}

/** mock-flow-checks: an optional boolean a thread start carries; only `true` acknowledges. */
export function parseAckNoMock(value: unknown, fail: (property: string) => never): boolean {
  if (value !== undefined && typeof value !== 'boolean') fail('ackNoMock');
  return value === true;
}

/** Validate the fields shared by spec and handoff create bodies. */
export function parseFlowCommonInput(body: Record<string, unknown>, requireRemote = false): NormalizedFlowCommonInput {
  const roles = parseFlowRoles(body.roles, fail);
  const costCap = body.costCapUsd;
  if (!isValidCostCapUsd(costCap)) fail('costCapUsd');

  const normalized: NormalizedFlowCommonInput = {
    roles,
    costCapUsd: String(costCap),
  };
  if (requireRemote) {
    if (typeof body.remoteUrl !== 'string') fail('remoteUrl');
    try { parseFlowRemoteUrl(body.remoteUrl); } catch { fail('remoteUrl'); }
    if (typeof body.branch !== 'string' || !GIT_REF_RE.test(body.branch)) fail('branch');
    normalized.remoteUrl = body.remoteUrl;
    normalized.branch = body.branch;
  }
  return normalized;
}

/**
 * #849: the `tickets` every flow start carries, upper-cased and without repeats; undefined when the key is absent.
 * Whether a ref is an open ticket of the project is decided when the flow is stored (`resolveForDispatch`).
 */
export function parseFlowTickets(value: unknown, refuse: () => never): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_DISPATCH_TICKETS) refuse();
  const refs = value.map((ref) => {
    const normalized = typeof ref === 'string' ? ref.trim().toUpperCase() : '';
    return parseTicketRef(normalized) ? normalized : refuse();
  });
  return [...new Set(refs)];
}

/** Parse the untrusted create body into the stable JSON shape used by flow commands. */
export function parseFlowInput(body: unknown, entry: 'NAX'): NormalizedNaxFlowInput;
export function parseFlowInput(body: unknown, entry: FlowEntry): NormalizedFlowInput;
export function parseFlowInput(body: unknown, entry: FlowEntry): NormalizedFlowInput {
  if (entry !== 'THREAD' && entry !== 'NAX') fail('features');
  if (!isRecord(body)) fail('features');
  if (!Array.isArray(body.features) || body.features.length < 1 || body.features.length > 20) fail('features');

  const featureNames = new Set<string>();
  const features: NormalizedFlowFeature[] = body.features.map((item, index) => {
    if (!isRecord(item) || typeof item.feature !== 'string' || !FEATURE_RE.test(item.feature) || featureNames.has(item.feature)) fail(`features.${index}.feature`);
    const name = item.feature;
    featureNames.add(name);
    if (typeof item.specPath !== 'string' || item.specPath.length < 1 || item.specPath.length > 300 || item.specPath.includes('\0') || item.specPath.startsWith('/') || !item.specPath.endsWith('.md') || item.specPath.split('/').includes('..')) fail(`features.${index}.specPath`);
    const dependsOn = item.dependsOn === undefined ? [] : item.dependsOn;
    if (!Array.isArray(dependsOn) || dependsOn.some((dependency) => typeof dependency !== 'string' || !featureNames.has(dependency) || dependency === name) || new Set(dependsOn).size !== dependsOn.length) fail(`features.${index}.dependsOn`);
    const tickets = parseFlowTickets(item.tickets, () => fail(`features.${index}.tickets`));
    return {
      feature: name, specPath: posix.normalize(item.specPath), dependsOn: [...dependsOn] as string[],
      ...(tickets === undefined ? {} : { tickets }),
    };
  });

  const common = parseFlowCommonInput(body, entry === 'NAX');
  const normalized: NormalizedFlowInput = { features, ...common };
  if (entry === 'THREAD') normalized.ackNoMock = parseAckNoMock(body.ackNoMock, fail);
  if (entry === 'NAX') {
    const collisionIndex = features.findIndex((feature, index) => index > 0 && common.branch === `feat/${feature.feature}`);
    if (collisionIndex !== -1) fail(`features.${collisionIndex}.feature`);
    if (typeof body.specSha !== 'string' || !SPEC_SHA_RE.test(body.specSha)) fail('specSha');
    normalized.remoteUrl = common.remoteUrl;
    normalized.branch = common.branch;
    normalized.specSha = body.specSha;
  }
  return normalized;
}
