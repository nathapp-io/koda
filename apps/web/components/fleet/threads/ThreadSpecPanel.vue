<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useThreadSpecVersions } from '~/composables/useThreadSpecVersions'
import { lineDiff } from '~/lib/nax-config-diff'
import { renderThreadMarkdown } from '~/lib/thread-markdown'
import { askTargets, draftAhead, openQuestions, panelWorktrees, specRefusalNotice, SPEC_PANEL_TABS } from '~/lib/thread-spec-panel'
import type { DiffLine } from '~/lib/nax-config-diff'
import type { AskTarget, SpecPanelTab } from '~/lib/thread-spec-panel'
import type { ThreadDetailDto } from '~/lib/thread-types'
import { flowStatusShortKey } from '~/lib/thread-flow-status'
import FleetThreadsThreadMocksList from '~/components/fleet/threads/ThreadMocksList.vue'
import { projectMockLinks } from '~/lib/mock-api'
import type { MockDto } from '~/lib/mock-types'
import type { FlowStatusKind } from '~/lib/thread-flow-status'

/**
 * thread-spec-panel-flow US-009: the read-only spec panel of a thread.
 *
 * One worktree's draft is shown at a time (a switcher when the thread has two or more with a stored draft) through
 * five tabs: the draft as markdown (`renderThreadMarkdown`, the same sanitizer the assistant transcript uses, so
 * agent-steered text can never make the browser fetch a URL), its raw source, the line diff against the published
 * spec, the thread's mocks, and the thread's flows. A thread with mocks and no spec worktree opens on Mocks and is
 * titled after them. The draft's `## Open Questions` sits in an amber block above the tabs, whatever tab
 * is open, and the Ask buttons quote a heading or an acceptance-criterion line into the composer — the page wires
 * that (`US-010`); here it is only emitted.
 *
 * Nothing here edits a spec: the panel is read-only plus Ask, and the `bar` slot under the tabs is where the page
 * places the approval bar (`US-011`). The `flow` slot sits above the flows list in the Flow pane, where the page
 * places the auto-approve card (`US-013`).
 */
/**
 * #702 W-M2: `repoId` and `tab` are where a panel mounted again starts (the phone sheet mounts a fresh one on every
 * open); the panel reports changes to them so the page can keep them. Both are optional: alone, the panel keeps its
 * own state.
 */
const props = withDefaults(defineProps<{ slug: string; thread: ThreadDetailDto; repoId?: string | null; tab?: SpecPanelTab; collapsible?: boolean; collapsed?: boolean; flowAllRepos?: boolean; rail?: { needsYou: number; todo: { done: number; total: number } | null; flowKind: FlowStatusKind | null }; mocks?: MockDto[] }>(), { collapsible: false, collapsed: false, flowAllRepos: false, mocks: () => [] })
const emit = defineEmits<{
  (event: 'ask', quote: string): void
  (event: 'update:repoId', repoId: string | null): void
  (event: 'update:tab', tab: SpecPanelTab): void
  (event: 'update:collapsed', collapsed: boolean): void
}>()

const { t } = useI18n()

const worktrees = computed(() => panelWorktrees(props.thread))
const selectedRepoId = ref<string | null>(props.repoId ?? null)
watch(selectedRepoId, (repoId) => { emit('update:repoId', repoId) })
const selected = computed(() =>
  worktrees.value.find(worktree => worktree.repoId === selectedRepoId.value) ?? worktrees.value[0] ?? null)

const mockLinks = computed(() => projectMockLinks(props.slug))
const { latest, baseline, loading, failed, select } = useThreadSpecVersions(props.slug, props.thread.id)

/**
 * Re-reads the history when the selected worktree changes, or when the thread reports a newer draft or a new
 * publish — not on every thread payload: a live turn reloads the thread DTO without touching the spec.
 */
const identity = computed(() => {
  const worktree = selected.value
  return worktree === null ? '' : JSON.stringify([worktree.repoId, worktree.latestSpecVersion ?? null, worktree.publishedSpecSha256 ?? null])
})
watch(identity, () => {
  const worktree = selected.value
  if (worktree !== null) void select(worktree)
}, { immediate: true })

const mocksOnly = computed(() => worktrees.value.length === 0 && props.mocks.length > 0)
const titleKey = computed(() => (mocksOnly.value ? 'fleet.mocks.tab' : 'fleet.threads.specPanel.title'))

// The local name differs from the `tab` prop, which is only the initial value. Without one, nobody has chosen yet.
const activeTab = ref<SpecPanelTab>(props.tab ?? (mocksOnly.value ? 'mocks' : 'spec'))
watch(activeTab, (value) => { emit('update:tab', value) })
watch(() => props.tab, (value) => { if (value !== undefined && value !== activeTab.value) activeTab.value = value })
type FocusTarget = 'header' | 'rail'
const focusHandoff = ref<FocusTarget | null>(null)
const toggleButton = ref<{ $el?: HTMLElement } | null>(null)
const railExpandButton = ref<{ $el?: HTMLElement } | null>(null)
const requestCollapse = (collapsed: boolean, focusTarget: FocusTarget): void => {
  focusHandoff.value = focusTarget
  emit('update:collapsed', collapsed)
  const requestedTarget = focusTarget
  void nextTick().then(() => nextTick()).then(() => {
    if (focusHandoff.value === requestedTarget) focusHandoff.value = null
  })
}
const expandPanel = (): void => requestCollapse(false, 'header')
const togglePanel = (): void => requestCollapse(!props.collapsed, 'rail')
watch(() => props.collapsed, (collapsed) => {
  const target = focusHandoff.value
  if (target === null) return
  focusHandoff.value = null
  if (collapsed !== (target === 'rail')) return
  void nextTick().then(() => {
    const element = target === 'rail' ? railExpandButton.value?.$el : toggleButton.value?.$el
    if (element !== undefined && typeof element.focus === 'function') element.focus()
  })
}, { flush: 'post' })
const worktreeOptions = computed(() =>
  worktrees.value.map(worktree => ({ value: worktree.repoId, label: worktree.repo ?? worktree.repoId })))
const content = computed(() => latest.value?.content ?? '')
const html = computed(() => (latest.value === null ? '' : renderThreadMarkdown(content.value, props.slug)))
const questions = computed(() => openQuestions(content.value))
const targets = computed(() => askTargets(content.value))
const ahead = computed(() => selected.value !== null && draftAhead(selected.value))
const refusalNotice = computed(() => selected.value === null ? null : specRefusalNotice(selected.value))
/** The published spec as the stored draft it matches; null when that draft is not stored (or nothing was published). */
const diff = computed(() => (baseline.value === null ? null : lineDiff(baseline.value.content, content.value)))

const DIFF_MARKERS: Readonly<Record<DiffLine['kind'], string>> = { same: ' ', add: '+', del: '-' }
const DIFF_CLASSES: Readonly<Record<DiffLine['kind'], string>> = {
  same: 'text-muted-foreground',
  add: 'bg-status-done/10 text-status-done',
  del: 'bg-status-rejected/10 text-status-rejected',
}

/** A heading reads without its `#` markers in the Ask list; the quote keeps the line as the spec writes it. */
const displayText = (target: AskTarget): string =>
  target.kind === 'heading' ? target.text.replace(/^#{1,6}\s+/, '') : target.text

const tabLabel = (name: SpecPanelTab): string => {
  if (name !== 'mocks') return t(`fleet.threads.specPanel.tab.${name}`)
  return props.mocks.length === 0 ? t('fleet.mocks.tab') : t('fleet.mocks.tabCount', { count: props.mocks.length })
}

function chooseWorktree(repoId: string): void {
  selectedRepoId.value = repoId
}
</script>

<template>
  <aside
    v-if="worktrees.length > 0 || mocks.length > 0"
    :class="['flex min-w-0 flex-col', collapsed && collapsible ? 'w-24 items-center gap-1' : 'gap-3']"
    :aria-label="t(titleKey)"
    data-testid="thread-spec-panel"
  >
    <header v-show="!collapsible || !collapsed" class="flex flex-wrap items-center gap-2">
      <Button v-if="collapsible" ref="toggleButton" type="button" variant="outline" size="sm" data-testid="thread-panel-toggle" :aria-expanded="!collapsed" @click="togglePanel">{{ t(collapsed ? 'fleet.threads.panel.expand' : 'fleet.threads.panel.collapse') }}</Button>
      <h2 class="text-sm font-medium">{{ t(titleKey) }}</h2>
      <FleetNativeSelect
        v-if="worktrees.length > 1"
        class="max-w-48"
        :model-value="selected?.repoId ?? ''"
        :options="worktreeOptions"
        :aria-label="t('fleet.threads.specPanel.worktree')"
        testid="spec-worktree"
        @update:model-value="chooseWorktree"
      />
    </header>

    <div v-show="!collapsible || !collapsed" class="min-h-0">
      <slot name="pinned" />
    </div>
    <div v-show="!collapsible || !collapsed" class="min-h-0 flex-1 overflow-y-auto" data-testid="thread-panel-scroll">
    <p
      v-if="refusalNotice"
      role="status"
      class="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
      data-testid="spec-upload-refused"
    >
      {{ t(refusalNotice.key, refusalNotice.params ?? {}) }}
    </p>

    <p
      v-if="ahead"
      class="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
      data-testid="spec-draft-ahead"
    >
      {{ t('fleet.threads.specPanel.draftAhead') }}
    </p>

    <section
      v-if="questions !== null"
      class="rounded-md border border-status-review/40 bg-status-review/10 px-3 py-2 text-xs"
      data-testid="spec-open-questions"
    >
      <h3 class="font-medium">{{ t('fleet.threads.specPanel.openQuestions') }}</h3>
      <p v-if="questions !== ''" class="mt-1 whitespace-pre-wrap">{{ questions }}</p>
    </section>

    <div class="sticky top-0 z-10 flex flex-wrap gap-1 bg-background py-1" role="tablist" :aria-label="t('fleet.threads.specPanel.tabs')" data-testid="spec-tabs">
      <Button
        v-for="name in SPEC_PANEL_TABS"
        :key="name"
        size="sm"
        role="tab"
        :aria-selected="activeTab === name ? 'true' : 'false'"
        :variant="activeTab === name ? 'default' : 'outline'"
        :data-testid="`spec-tab-${name}`"
        @click="activeTab = name"
      >
        {{ tabLabel(name) }}
      </Button>
    </div>

    <p v-if="failed && activeTab !== 'flow' && activeTab !== 'mocks'" class="text-xs text-muted-foreground" data-testid="spec-load-failed">
      {{ t('fleet.threads.specPanel.loadFailed') }}
    </p>

    <div v-else-if="activeTab === 'spec'" role="tabpanel" class="flex min-w-0 flex-col gap-3" data-testid="spec-pane-spec">
      <!-- #702 W-L5: a reload keeps the shown draft until the newer one arrives; say that it is being replaced. -->
      <p v-if="loading && latest !== null" role="status" class="text-xs text-muted-foreground" data-testid="spec-refreshing">
        {{ t('fleet.threads.specPanel.refreshing') }}
      </p>
      <p v-if="latest === null" class="text-xs text-muted-foreground" data-testid="spec-pane-empty">
        {{ loading ? t('fleet.threads.specPanel.loading') : t('fleet.threads.specPanel.empty') }}
      </p>
      <div v-if="latest !== null" class="markdown-body min-w-0 break-words text-sm [overflow-wrap:anywhere]" v-html="html" />
      <ul v-if="targets.length > 0" class="space-y-1" data-testid="spec-ask-targets">
        <li
          v-for="(target, index) in targets"
          :key="`${index}:${target.text}`"
          class="flex items-start justify-between gap-2 rounded-sm border border-border/60 px-2 py-1"
          data-testid="spec-ask-target"
          :data-kind="target.kind"
        >
          <span class="min-w-0 break-words text-xs">{{ displayText(target) }}</span>
          <Button size="sm" variant="outline" data-testid="spec-ask" @click="emit('ask', target.quote)">
            {{ t('fleet.threads.specPanel.ask') }}
          </Button>
        </li>
      </ul>
    </div>

    <pre
      v-else-if="activeTab === 'source'"
      role="tabpanel"
      class="min-w-0 overflow-x-auto rounded-md border border-border bg-muted/40 p-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]"
      data-testid="spec-pane-source"
    >{{ content }}</pre>

    <div v-else-if="activeTab === 'changes'" role="tabpanel" class="flex min-w-0 flex-col gap-2" data-testid="spec-pane-changes">
      <p v-if="diff === null" class="text-xs text-muted-foreground" data-testid="spec-missing-baseline">
        {{ t('fleet.threads.specPanel.missingBaseline') }}
      </p>
      <div
        v-else
        class="max-h-[28rem] min-w-0 overflow-auto rounded-md border border-border font-mono text-xs"
        data-testid="spec-diff"
      >
        <div
          v-for="(line, index) in diff.lines"
          :key="`${index}:${line.kind}:${line.text}`"
          :class="['whitespace-pre px-2', DIFF_CLASSES[line.kind]]"
          data-testid="spec-diff-line"
          :data-kind="line.kind"
        >{{ `${DIFF_MARKERS[line.kind]}${line.text}` }}</div>
      </div>
      <p v-if="diff?.approximate" class="text-xs text-muted-foreground" data-testid="spec-diff-approximate">
        {{ t('fleet.threads.specPanel.approximate') }}
      </p>
    </div>

    <div v-else-if="activeTab === 'mocks'" role="tabpanel" class="min-w-0" data-testid="spec-pane-mocks">
      <FleetThreadsThreadMocksList :viewer="mockLinks.viewer" :approval="mockLinks.features.approval" :mocks="props.mocks" />
    </div>

    <div v-else role="tabpanel" class="flex min-w-0 flex-col gap-3" data-testid="spec-pane-flow">
      <!-- US-013: the page's auto-approve card sits above the thread's flows, in the Flow tab only. -->
      <slot name="flow" />
      <FleetThreadsThreadFlowsPanel :slug="props.slug" :thread-id="props.thread.id" :repo-id="props.flowAllRepos ? undefined : selected?.repoId" />
    </div>

    </div>
    <div v-show="!collapsible || !collapsed" data-testid="spec-bar">
      <slot name="bar" />
    </div>
    <div v-if="collapsible && collapsed" class="flex flex-col items-center gap-2 py-2" data-testid="thread-panel-rail">
      <Button ref="railExpandButton" type="button" size="sm" variant="outline" class="h-auto w-full whitespace-normal" data-testid="thread-panel-rail-expand" :aria-label="t('fleet.threads.panel.expand')" :aria-expanded="false" @click="expandPanel">{{ t('fleet.threads.panel.expand') }}</Button>
      <Button v-if="(rail?.needsYou ?? 0) > 0" type="button" size="sm" variant="outline" class="h-auto w-full whitespace-normal" data-testid="thread-panel-needs-you" :aria-label="t('fleet.threads.panel.needsYou')" @click="expandPanel">{{ rail?.needsYou }}</Button>
      <Button v-if="rail?.todo" type="button" size="sm" variant="outline" class="h-auto w-full whitespace-normal" :aria-label="t('fleet.threads.panel.todo')" @click="expandPanel">{{ rail.todo.done }}/{{ rail.todo.total }}</Button>
      <Button v-if="rail?.flowKind" type="button" size="sm" variant="outline" class="h-auto w-full whitespace-normal" :aria-label="t('fleet.threads.panel.flow')" @click="expandPanel">{{ t(flowStatusShortKey(rail.flowKind)) }}</Button>
    </div>
  </aside>
</template>
