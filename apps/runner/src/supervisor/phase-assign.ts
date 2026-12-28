import type { PhaseAssign } from '@nathapp/fleet-protocol';
import { MISSION_NAME_RE } from '../executor/phase-job/phase-checkout';
import { AGENT_MODEL_MAX_CHARS, AGENT_TIMEOUT_MAX_SEC, AGENT_TIMEOUT_MIN_SEC } from './agent-assign';

/** The task carries a person's answers as well as koda's text, so it gets the bound of a thread's instructions. */
export const PHASE_TASK_MAX_CHARS = 262_144;
const PHASE_PROTECTED_MAX_ENTRIES = 256;
const PHASE_PROTECTED_MAX_CHARS = 512;
const BRANCH_MAX_CHARS = 255;
/** A protected pattern starts with a folder or file name, so there is a place to look for it. */
const FIXED_FIRST_SEGMENT = /^[^/*?[\\{]+(\/|$)/;
/** Native agents only (missions design). */
const EXTERNAL_MODEL_PREFIX = 'acp:';

const hasControl = (v: string): boolean => [...v].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);
const plain = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !hasControl(v);
const wholeIn = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
/** Kept equal to the API's rule (apps/api/src/fleet/missions/protected-paths.ts). */
const protectedPattern = (v: unknown): v is string => plain(v, PHASE_PROTECTED_MAX_CHARS)
  && FIXED_FIRST_SEGMENT.test(v) && !v.startsWith(':') && !v.includes('\\') && !v.split('/').includes('..');
/** It reaches nax's argv, so it is neither option shaped nor spaced. */
const nativeModel = (v: unknown): v is string =>
  plain(v, AGENT_MODEL_MAX_CHARS) && !/\s/.test(v) && !v.startsWith('-') && !v.startsWith(EXTERNAL_MODEL_PREFIX);

/**
 * The `phase` block of a PHASE ASSIGN, re-validated field by field, or null (D30). The branch is only bounded here: a
 * branch outside `mission/` becomes the fixed `checkout:` reason in prepare, as an odd ref does.
 */
export function cleanPhaseAssign(raw: unknown): PhaseAssign | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const { branch, missionName, number, task, model, timeoutSec, protectedPaths } = raw as Record<string, unknown>;
  if (!plain(branch, BRANCH_MAX_CHARS) || typeof missionName !== 'string' || !MISSION_NAME_RE.test(missionName)) return null;
  if (!wholeIn(number, 1, Number.MAX_SAFE_INTEGER) || !wholeIn(timeoutSec, AGENT_TIMEOUT_MIN_SEC, AGENT_TIMEOUT_MAX_SEC)) return null;
  if (typeof task !== 'string' || task.trim() === '' || task.length > PHASE_TASK_MAX_CHARS || task.includes('\u0000')) return null;
  if (!nativeModel(model)) return null;
  if (!Array.isArray(protectedPaths) || protectedPaths.length > PHASE_PROTECTED_MAX_ENTRIES
    || !protectedPaths.every(protectedPattern)) return null;
  return { branch, missionName, number, task, model, timeoutSec, protectedPaths: [...protectedPaths] };
}
