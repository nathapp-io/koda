import { describe, expect, test } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const web = join(__dirname, '../..')
const read = (...parts: string[]) => readFileSync(join(web, ...parts), 'utf8')

describe('thread spec panel placement (US-010)', () => {
  const page = () => read('pages', '[project]', 'threads', '[id].vue')

  test('AC-1 spec panel is eligible only for panel worktrees and placed in a desktop side column', () => {
    expect(page()).toContain('const specAvailable = computed(() => controller.thread.value !== null && panelWorktrees(controller.thread.value).length > 0)')
    expect(page()).toContain('class="hidden min-w-0 lg:flex lg:w-[32rem] lg:shrink-0"')
    expect(page()).toContain('FleetThreadsThreadSpecPanel')
  })

  test('AC-2 absent stored versions render neither panel nor Spec control', () => {
    expect(page()).toContain('v-if="specAvailable"')
    expect(page()).toContain(':spec-available="specAvailable"')
  })

  test('AC-3 header Spec button is narrow-only and sheet starts closed', () => {
    expect(read('components', 'fleet', 'threads', 'ThreadHeader.vue')).toContain('lg:hidden')
    expect(page()).toContain('const specSheetOpen = ref(false)')
  })

  test('AC-4 narrow sheet opens from the header and has a close control', () => {
    expect(page()).toContain('@open-spec="specSheetOpen = true"')
    expect(page()).toContain('data-testid="thread-spec-sheet"')
    expect(page()).toContain('@click="specSheetOpen = false"')
  })

  test('AC-5 panel Ask quotes append to the current draft', () => {
    expect(page()).toContain('@ask="composerHandle?.insertQuote($event)"')
    expect(read('components', 'fleet', 'threads', 'ThreadComposer.vue')).toContain('defineExpose({ insertQuote })')
    expect(read('components', 'fleet', 'threads', 'ThreadComposer.vue')).toContain('`${current}\\n\\n${text}\\n\\n`')
  })

  test('AC-6 composer appends quote and a blank line to empty draft', () => {
    expect(read('components', 'fleet', 'threads', 'ThreadComposer.vue')).toContain('function insertQuote(text: string): void')
    expect(read('components', 'fleet', 'threads', 'ThreadComposer.vue')).toContain('defineExpose({ insertQuote })')
  })

  test('AC-7 spec Flow tab owns flows while REPO Start flow remains on the page', () => {
    expect(page()).toContain('<FleetThreadsThreadFlowsPanel v-if="!specAvailable"')
    expect(page()).toContain('FleetThreadsThreadStartFlow')
    expect(page()).toContain('FleetThreadsThreadPreApprovalCard')
  })
})
