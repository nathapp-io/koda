import type { MockAnchor, MockCommentDto } from '~/lib/mock-comment-types'

export const anchor = (over: Partial<MockAnchor> = {}): MockAnchor => ({
  selector: 'body > main:nth-of-type(1) > button:nth-of-type(2)', text: 'Archive', x: 0.5, y: 0.5, frameWidth: 800, ...over,
})

export const comment = (id: string, over: Partial<MockCommentDto> = {}): MockCommentDto => ({
  id, mockId: 'mk1', version: 2, parentId: null, author: { type: 'USER', id: 'u1', name: 'Mei' }, body: `body of ${id}`,
  anchor: anchor(), resolvedAt: null, resolvedBy: null, sentAt: null, pendingSend: false, createdAt: '2026-12-23T00:00:00.000Z',
  editedAt: null, deleted: false, replies: [], ...over,
})
