import type { MockDto, MockListDto, MockListItemDto, MockVersionDto } from '~/lib/mock-types'

export const mockVersion = (version: number, over: Partial<MockVersionDto> = {}): MockVersionDto => ({
  version, bytes: 10, note: `note ${version}`, toolCallId: `call-${version}`,
  createdAt: '2026-12-20T00:00:00.000Z', expired: false, ...over,
})

/** A mock with versions 2 (latest) and 1, newest first as the API answers. */
export const mockDto = (over: Partial<MockDto> = {}): MockDto => ({
  id: 'mk1', title: 'Inbox row', slug: 'inbox-row', status: 'active', latestVersion: 2, threadId: 'th1',
  ticketId: null, updatedAt: '2026-12-20T00:00:00.000Z', versions: [mockVersion(2), mockVersion(1)],
  openComments: 0, unsentComments: 0, threadArchived: false, threadTurnOpen: false,
  approvedVersion: null, approvedAt: null, approvedBy: null, targetRepoIds: [], ...over,
})

export const mockListItem = (id: string, over: Partial<MockListItemDto> = {}): MockListItemDto => ({
  id, title: `Mock ${id}`, slug: id, status: 'ACTIVE', latestVersion: 3, approvedVersion: null,
  threadId: 'th1', threadTitle: 'Inbox redesign', ticketId: null, ticketRef: null,
  openComments: 0, updatedAt: '2026-12-20T00:00:00.000Z', ...over,
})

export const mockList = (items: MockListItemDto[], over: Partial<MockListDto> = {}): MockListDto => ({
  items, total: items.length, page: 1, limit: 50, ...over,
})
