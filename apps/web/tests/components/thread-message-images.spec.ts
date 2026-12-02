import { describe, expect, test } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { i18nStub, uiStubs } from '../helpers/fleet-harness'
import { nextTick } from 'vue'
import type { ChatMessageDto, ThreadDetailDto } from '~/lib/thread-types'

const messageFile = webFile('components', 'fleet', 'threads', 'ThreadMessage.vue')
const timelineFile = webFile('components', 'fleet', 'threads', 'ThreadTimeline.vue')
const message = (overrides: Partial<ChatMessageDto> = {}): ChatMessageDto => ({
  id: 'm1', seq: 1, jobId: null, turnId: null, role: 'user', authorUserId: null,
  clientMessageId: null, content: 'hello', toolSummary: null, status: 'complete', errorReason: null,
  usage: null, costUsd: null, costSource: null, createdAt: '2026-10-14T00:00:00.000Z', ...overrides,
})
const thread: ThreadDetailDto = {
  id: 't1', kind: 'WORKSPACE', repoId: null, baseRef: null, feature: null, title: 'Thread', createdById: 'u1',
  runnerId: null, backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: '5',
  costUsd: '0', tokens: null, specPath: null, pendingQuestion: null, session: null,
  lastActivityAt: '2026-10-14T00:00:00.000Z', createdAt: '2026-10-14T00:00:00.000Z', activeJob: null,
  writtenPaths: [], publishedSha: null, specPublished: false, lastWrite: null, preApproval: null,
  sendRefusal: null, handoff: { plan: null, run: null },
}
function mountMessage(value: ChatMessageDto, imageBasePath = '/projects/p/threads/t/images') {
  return mountSfc(messageFile, {
    props: { message: value, imageBasePath },
    components: { ...uiStubs, FleetThreadsThreadToolChip: { template: '<span />' } },
    alias: {
      '~/lib/thread-markdown': { renderThreadMarkdown: (content: string) => content },
      '~/lib/local-dates': { useLocalDates: () => ({ dateTime: (value: string) => value }) },
      '~/components/ui/dialog': {
        Dialog: { template: '<div><slot /></div>' },
        DialogContent: { template: '<section data-testid="thread-image-dialog"><slot /></section>' },
        DialogTitle: { template: '<h2><slot /></h2>' },
      },
    },
    globals: { useI18n: () => i18nStub() },
  })
}

describe('US-015 ThreadMessage images', () => {
  test('AC-1: user image attachments render authenticated lazy thumbnails', () => {
    const app = mountMessage(message({ images: [
      { id: 'A', mime: 'image/png', width: 10, height: 20, expired: false },
      { id: 'B', mime: 'image/jpeg', width: null, height: null, expired: false },
    ] }))
    const images = app.find('img')
    expect(images).toHaveLength(2)
    expect(images.map(image => image.props.src)).toEqual([
      '/api/projects/p/threads/t/images/A', '/api/projects/p/threads/t/images/B',
    ])
    expect(images.map(image => image.props.loading)).toEqual(['lazy', 'lazy'])
    app.unmount()
  })

  test('AC-2: clicking a thumbnail opens the same full-size image in a dialog', async () => {
    const app = mountMessage(message({ images: [{ id: 'A', mime: 'image/png', width: 10, height: 20, expired: false }] }))
    const thumbnail = app.find('button')[0]
    ;(thumbnail.props.onClick as (() => void) | undefined)?.()
    await nextTick()
    const dialog = app.find('[data-testid="thread-image-dialog"]')[0]
    expect(dialog).toBeDefined()
    expect(app.find('img', dialog).map(image => image.props.src)).toContain('/api/projects/p/threads/t/images/A')
    app.unmount()
  })

  test('AC-3: expired attachment has the expired label and does not fetch an image', () => {
    const app = mountMessage(message({ images: [{ id: 'old', mime: 'image/png', width: null, height: null, expired: true }] }))
    expect(app.text()).toContain('fleet.threads.images.expired')
    expect(app.find('img')).toHaveLength(0)
    app.unmount()
  })

  test('AC-4: an empty image list renders no thumbnail row', () => {
    const app = mountMessage(message({ images: [] }))
    expect(app.find('[data-testid="thread-message-images"]')).toHaveLength(0)
    app.unmount()
  })

  test('AC-7: text-only messages without images keep their content and have no image row', () => {
    const app = mountMessage(message({ content: 'text only' }))
    expect(app.text()).toContain('text only')
    expect(app.find('[data-testid="thread-message-images"]')).toHaveLength(0)
    app.unmount()
  })
})

describe('US-015 ThreadTimeline image path', () => {
  test('AC-5: passes imageBasePath to every rendered ThreadMessage', () => {
    const timeline = mountSfc(timelineFile, {
      props: { thread, messages: [message(), message({ id: 'm2', seq: 2 })], isCreator: true, canAnswer: false, imageBasePath: '/threads/t1/images' },
      components: { FleetThreadsThreadMessage: { props: ['message', 'imageBasePath', 'slug'], template: '<div data-testid="timeline-message" :data-image-base-path="imageBasePath" />' } },
      globals: { useI18n: () => i18nStub(), useApprovalCountdown: () => ({ now: { value: 0 } }) },
    })
    expect(timeline.find('[data-testid="timeline-message"]').map(node => node.props['data-image-base-path'])).toEqual([
      '/threads/t1/images', '/threads/t1/images',
    ])
    timeline.unmount()
  })
})
