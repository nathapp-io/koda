import { ValidationAppException } from '@nathapp/nestjs-common';
import type { MockListFilter } from './mock.repository';

/** The most mocks one page holds, and the number it holds when none is asked for. */
export const MOCK_LIST_LIMIT = 50;
/** The last page that can be asked for: bounded, so the rows to skip stay a number the database takes. */
export const MOCK_LIST_MAX_PAGE = 999_999;

export interface MockListQuery {
  filter: Omit<MockListFilter, 'threadId'>;
  page: number;
  limit: number;
}

const STATUSES: Readonly<Record<string, MockListFilter['status']>> = { active: 'ACTIVE', archived: 'ARCHIVED', all: 'ALL' };
const APPROVED: Readonly<Record<string, boolean>> = { true: true, false: false };
const OPEN_COMMENTS: Readonly<Record<string, boolean>> = { true: true };
/** No NUL, which the database cannot compare. */
// oxlint-disable-next-line no-control-regex
const TICKET_ID = /^[^\u0000]{1,64}$/;
const PAGE = /^[1-9][0-9]*$/;
const LIMIT = /^[1-9][0-9]?$/;

/**
 * The query of the project's mock list. A value it does not know is refused with `mocks.input`, never dropped: a
 * dropped filter would answer more mocks than were asked for.
 */
export function parseMockListQuery(raw: Readonly<Record<string, unknown>>): MockListQuery {
  const status = read(raw, 'status', (value) => lookup(STATUSES, value));
  const approved = read(raw, 'approved', (value) => lookup(APPROVED, value));
  const openComments = read(raw, 'openComments', (value) => lookup(OPEN_COMMENTS, value));
  const ticketId = read(raw, 'ticketId', (value) => (TICKET_ID.test(value) ? value : undefined));
  const page = read(raw, 'page', (value) => (PAGE.test(value) && Number(value) <= MOCK_LIST_MAX_PAGE ? Number(value) : undefined));
  const limit = read(raw, 'limit', (value) => (LIMIT.test(value) && Number(value) <= MOCK_LIST_LIMIT ? Number(value) : undefined));
  return {
    filter: {
      status: status ?? 'ACTIVE',
      ...(approved === undefined ? {} : { approved }),
      ...(openComments === undefined ? {} : { openComments }),
      ...(ticketId === undefined ? {} : { ticketId }),
    },
    page: page ?? 1,
    limit: limit ?? MOCK_LIST_LIMIT,
  };
}

/** Undefined for an absent field; a repeated one arrives as an array and is refused like any other bad value. */
function read<T>(raw: Readonly<Record<string, unknown>>, field: string, parse: (value: string) => T | undefined): T | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  const parsed = typeof value === 'string' ? parse(value) : undefined;
  if (parsed === undefined) throw new ValidationAppException({ reason: field }, 'mocks.input');
  return parsed;
}

/** Own keys only, so `constructor` is no status. */
function lookup<T>(values: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(values, key) ? values[key] : undefined;
}
