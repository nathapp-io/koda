<template>
  <div class="min-w-0 space-y-3 text-sm" data-testid="approval-preview">
    <!-- #684: the flow bundle's own summary, above the frozen input it was built from. -->
    <section v-if="bundle !== null" class="min-w-0 space-y-2 rounded-lg border border-border p-3" data-testid="approval-preview-bundle">
      <p class="text-xs font-medium text-muted-foreground">{{ t('approvals.preview.bundle.title') }}</p>
      <ul class="min-w-0 space-y-1" data-testid="approval-preview-bundle-repos">
        <li
          v-for="(row, index) in bundle.rows"
          :key="index"
          class="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1"
          :data-testid="`approval-preview-bundle-repo-${index}`"
        >
          <span class="min-w-0 break-all font-medium">{{ row.repo }}</span>
          <span class="min-w-0 break-all text-muted-foreground">{{ row.branch }}</span>
          <span class="font-mono text-xs text-muted-foreground" :title="t('approvals.preview.bundle.specSha')">{{ row.shortSha }}</span>
          <span class="ml-auto shrink-0 text-xs">{{ t('approvals.preview.bundle.cap', { amount: row.cap }) }}</span>
          <span v-if="row.tickets !== null" class="w-full break-words text-xs" :data-testid="`approval-preview-bundle-tickets-${index}`">{{ row.tickets.length > 0 ? t('approvals.preview.bundle.tickets', { refs: row.tickets.join(', ') }) : t('approvals.preview.bundle.noTickets') }}</span>
        </li>
      </ul>
      <p v-if="bundle.roles !== null" class="min-w-0 break-all text-xs text-muted-foreground" data-testid="approval-preview-bundle-roles">
        {{ t('approvals.preview.bundle.roles', { reviewer: bundle.roles.reviewer, supervisor: bundle.roles.supervisor }) }}
      </p>
      <p class="text-xs font-medium" data-testid="approval-preview-bundle-total">{{ t('approvals.preview.bundle.total', { amount: bundle.total }) }}</p>
      <NuxtLink v-if="bundleThreadPath !== null" class="text-xs underline" :to="bundleThreadPath" data-testid="approval-preview-bundle-thread">
        {{ t('approvals.preview.bundle.thread') }}
      </NuxtLink>
    </section>
    <template v-if="creation !== null">
      <!-- US-004: the request's own scope — one decision covers every row below it. -->
      <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p class="min-w-0 break-words font-medium" data-testid="approval-preview-scope">{{ scopeText }}</p>
        <p class="shrink-0 text-xs text-muted-foreground" data-testid="approval-preview-decisions">
          {{ t('approvals.preview.creation.oneDecision') }}
        </p>
      </div>

      <!-- US-004: counts and one control for every disclosure. The decision controls stay the parent's. -->
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs" data-testid="approval-preview-counts">
          <span
            v-for="line in counts"
            :key="line.priority"
            class="text-muted-foreground"
            :data-priority="line.priority"
          >{{ countText(line) }}</span>
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          :aria-pressed="allExpanded"
          data-testid="approval-preview-expand-all"
          @click="toggleAll()"
        >
          {{ allExpanded ? t('approvals.preview.collapseAll') : t('approvals.preview.expandAll') }}
        </Button>
      </div>

      <!-- US-004: request navigation stays outside item navigation. Previous and Next move focus. -->
      <div class="flex flex-wrap items-center justify-between gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          :disabled="!canStep(-1)"
          data-testid="approval-preview-previous"
          @click="step(-1)"
        >
          {{ t('approvals.preview.previous') }}
        </Button>
        <p aria-live="polite" class="text-xs text-muted-foreground" data-testid="approval-preview-position">
          {{ t('approvals.preview.position', { index: selected, count: rows.length }) }}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          :disabled="!canStep(1)"
          data-testid="approval-preview-next"
          @click="step(1)"
        >
          {{ t('approvals.preview.next') }}
        </Button>
      </div>

      <ul class="max-h-96 min-w-0 space-y-1 overflow-y-auto rounded-lg border border-border p-2" data-testid="approval-preview-items">
        <li v-for="row in rows" :key="row.index" class="min-w-0">
          <button
            :ref="(el) => setItemEl(row.index, el)"
            type="button"
            class="flex w-full min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 rounded-md px-2 py-1.5 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            :aria-expanded="isExpanded(row.index)"
            :aria-controls="descriptionId(row.index)"
            :data-testid="`approval-preview-item-${row.index}`"
            :data-priority="row.priority"
            @click="toggleItem(row.index)"
          >
            <span class="w-5 shrink-0 text-right font-mono text-xs text-muted-foreground">{{ row.index }}</span>
            <span class="shrink-0 rounded-full border border-border px-2 py-0.5 text-xs">{{ t(`tickets.type.${row.type}`) }}</span>
            <span class="shrink-0 text-xs font-medium">{{ t(`tickets.priority.${row.priority}`) }}</span>
            <span class="min-w-0 flex-1 break-words" :data-testid="`approval-preview-title-${row.index}`">{{ revealText(row.title) }}</span>
          </button>
          <div
            v-if="isExpanded(row.index)"
            :id="descriptionId(row.index)"
            class="min-w-0 space-y-1 px-2 pb-2 pl-9"
            :data-testid="`approval-preview-description-${row.index}`"
          >
            <p class="text-xs font-medium text-muted-foreground">{{ t('approvals.preview.what') }}</p>
            <p v-if="row.description === null || row.description.trim() === ''" class="text-xs text-muted-foreground">
              {{ t('approvals.preview.noDescription') }}
            </p>
            <div v-else class="markdown-body min-w-0 break-words text-sm [overflow-wrap:anywhere]" v-html="descriptionHtml(row.description)" />
            <!-- US-004: what this item submitted that its row does not use, kept where it appeared. -->
            <PreviewTree
              v-if="row.remainder.length > 0"
              class="mt-1"
              :lines="treeLines(row.remainder)"
              :label="t('approvals.preview.tree.title')"
              :data-testid="`approval-preview-row-remainder-${row.index}`"
            />
          </div>
        </li>
      </ul>

      <!-- US-004: the batch's own leftovers (the wrapper, or `args` beside `tickets`), kept visible. -->
      <div v-if="creation.remainder.length > 0" class="min-w-0 space-y-1">
        <p class="text-xs font-medium text-muted-foreground">{{ t('approvals.preview.otherFields') }}</p>
        <PreviewTree
          :lines="treeLines(creation.remainder)"
          :label="t('approvals.preview.tree.title')"
          data-testid="approval-preview-remainder"
        />
      </div>
    </template>

    <section v-else-if="edit !== null" class="min-w-0 space-y-3" data-testid="approval-preview-edit">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p class="font-medium">{{ t('approvals.preview.edit.scope', { ref: edit.ref }) }}</p>
        <div v-if="historyComplete" class="flex flex-wrap gap-1" role="group" :aria-label="t('approvals.preview.edit.view')">
          <Button v-for="view in ['compare', 'original', 'proposed'] as const" :key="view" type="button" variant="outline" size="sm" :aria-pressed="editView === view" :data-testid="`approval-preview-view-${view}`" @click="editView = view">{{ t(`approvals.preview.edit.${view}`) }}</Button>
        </div>
      </div>
      <p v-if="!historyComplete" class="text-xs text-muted-foreground" data-testid="approval-preview-history-unavailable">{{ t('approvals.preview.edit.unavailable') }}</p>
      <!--
        One row per submitted field: its label and its value cell(s) are that row's own grid children, so a
        label can never pair with another field's value. Three columns only when there is a complete compare
        to lay out; a single-value view drops the missing side and its column with it.
      -->
      <div class="min-w-0 space-y-2">
        <div
          v-for="field in edit.fields"
          :key="field.key"
          class="grid min-w-0 grid-cols-1 gap-2"
          :class="comparisonComplete
            ? 'md:grid-cols-[minmax(0,0.5fr)_minmax(0,1fr)_minmax(0,1fr)]'
            : 'md:grid-cols-[minmax(0,0.5fr)_minmax(0,1fr)]'"
          :data-testid="`approval-preview-field-${field.key}`"
        >
          <p class="min-w-0 break-words font-medium">{{ t(`approvals.preview.fields.${field.key}`) }}</p>
          <template v-if="comparisonComplete">
            <div class="min-w-0 break-words rounded-md border border-border p-2" :data-testid="`approval-preview-original-${field.key}`"><p class="text-xs font-medium text-muted-foreground">{{ t('approvals.preview.edit.originalLabel') }}</p><div v-if="field.key === 'description' && originalValue(field.key) !== null" class="markdown-body min-w-0 break-words [overflow-wrap:anywhere]" v-html="descriptionHtml(String(originalValue(field.key)))" /><p v-else class="break-words">{{ field.key === 'description' ? t('approvals.preview.noDescription') : fieldText(field.key, originalValue(field.key)) }}</p></div>
            <div class="min-w-0 break-words rounded-md border border-border p-2" :data-testid="`approval-preview-proposed-${field.key}`"><p class="text-xs font-medium text-muted-foreground">{{ t('approvals.preview.edit.proposed') }}</p><div v-if="field.key === 'description' && field.value !== null && field.value !== ''" class="markdown-body min-w-0 break-words [overflow-wrap:anywhere]" v-html="descriptionHtml(field.value)" /><p v-else-if="field.key === 'description'" class="break-words">{{ t('approvals.preview.edit.clearDescription') }}</p><p v-else class="break-words">{{ fieldText(field.key, field.value) }}</p></div>
          </template>
          <div v-else class="min-w-0 break-words rounded-md border border-border p-2" :data-testid="`approval-preview-${editView}-${field.key}`"><p class="text-xs font-medium text-muted-foreground">{{ singleValueLabel }}</p><div v-if="field.key === 'description' && shownValue(field.key) !== null && shownValue(field.key) !== ''" class="markdown-body min-w-0 break-words [overflow-wrap:anywhere]" v-html="descriptionHtml(String(shownValue(field.key)))" /><p v-else-if="field.key === 'description'">{{ shownValue(field.key) === null || shownValue(field.key) === '' ? t('approvals.preview.edit.clearDescription') : t('approvals.preview.noDescription') }}</p><p v-else>{{ fieldText(field.key, shownValue(field.key)) }}</p></div>
        </div>
      </div>
      <!-- US-003's remainder: what the edit submitted that this comparison does not lay out, kept visible. -->
      <div v-if="edit.remainder.length > 0" class="min-w-0 space-y-1">
        <p class="text-xs font-medium text-muted-foreground">{{ t('approvals.preview.otherFields') }}</p>
        <PreviewTree
          :lines="treeLines(edit.remainder)"
          :label="t('approvals.preview.tree.title')"
          data-testid="approval-preview-edit-remainder"
        />
      </div>
    </section>
    <section v-else-if="closure !== null" class="min-w-0 space-y-2" data-testid="approval-preview-closure">
      <p class="font-medium">{{ t('approvals.preview.closure.scope', { ref: closure.ref }) }}</p>
      <p class="text-xs font-medium text-muted-foreground">{{ t('approvals.preview.closure.reason') }}</p>
      <p class="min-w-0 whitespace-pre-wrap break-words">{{ revealText(closure.reason) }}</p>
      <!-- US-003's remainder: what the close submitted beside its reference and reason. -->
      <div v-if="closure.remainder.length > 0" class="min-w-0 space-y-1">
        <p class="text-xs font-medium text-muted-foreground">{{ t('approvals.preview.otherFields') }}</p>
        <PreviewTree
          :lines="treeLines(closure.remainder)"
          :label="t('approvals.preview.tree.title')"
          data-testid="approval-preview-closure-remainder"
        />
      </div>
    </section>
    <section v-else-if="links !== null" class="min-w-0 space-y-2" data-testid="approval-preview-links">
      <article v-for="link in links.rows" :key="link.index" class="grid min-w-0 grid-cols-1 gap-1 rounded-md border border-border p-2 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:items-start" :data-testid="`approval-preview-link-${link.index}`">
        <strong>{{ revealText(link.ref) }}</strong>
        <span class="min-w-0 break-all [overflow-wrap:anywhere]">{{ revealText(link.url) }}</span>
        <span v-if="link.linkType" class="text-muted-foreground">{{ t('approvals.preview.links.type', { type: link.linkType }) }}</span>
        <!-- US-003's remainder: what this one link submitted beyond its reference, URL and type. -->
        <div v-if="link.remainder.length > 0" class="min-w-0 sm:col-span-3">
          <PreviewTree
            :lines="treeLines(link.remainder)"
            :label="t('approvals.preview.tree.title')"
            :data-testid="`approval-preview-link-remainder-${link.index}`"
          />
        </div>
      </article>
      <!-- US-003's remainder: what the link batch submitted beside its links. -->
      <div v-if="links.remainder.length > 0" class="min-w-0 space-y-1">
        <p class="text-xs font-medium text-muted-foreground">{{ t('approvals.preview.otherFields') }}</p>
        <PreviewTree
          :lines="treeLines(links.remainder)"
          :label="t('approvals.preview.tree.title')"
          data-testid="approval-preview-links-remainder"
        />
      </div>
    </section>
    <PreviewTree v-else :lines="tree" :label="t('approvals.preview.tree.title')" data-testid="approval-preview-tree" />

    <!--
      US-004: exactly one raw disclosure per authorized detail. The Inbox's panel renders it itself (and
      turns this off), because the Bash and budget panels need it too; a thread shows the preview alone.
    -->
    <details v-if="showRaw" class="min-w-0" data-testid="approval-preview-raw">
      <summary class="cursor-pointer text-xs text-muted-foreground">{{ t('approvals.panel.rawInput') }}</summary>
      <pre
        class="mt-2 max-h-64 max-w-full overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-xs"
        data-testid="approval-preview-raw-input"
      >{{ rawText }}</pre>
    </details>
  </div>
</template>

<script setup lang="ts">
/**
 * US-004: the read-only structured preview of one frozen approval input.
 *
 * The card a reviewer reads before deciding: a ticket batch becomes numbered rows with the type, the
 * priority and the title, each row disclosing its description on demand. Nothing here decides — the
 * parent owns Approve and Reject — and nothing here writes: every string is displayed as text, so a
 * hostile title or description cannot become markup.
 *
 * The classification is US-003's `decodeApprovalPreview`; this component only renders it. A payload with
 * no structured view of its own keeps the labelled tree, so an unknown or malformed input is still
 * readable (the escaped raw JSON stays beside it in `ApprovalRequestPanel`).
 */
import { computed, defineComponent, h, nextTick, ref, watch } from 'vue'
import type { PropType } from 'vue'
import { flowBundleSummaryOf, flowBundleThreadPath } from '~/lib/approval-flow-bundle'
import { decodeApprovalPreview } from '~/lib/approval-preview'
import type { ClosurePreview, CreationPreview, EditPreview, LinksPreview, PreviewContainerNode, PreviewEditFieldKey, PreviewNode, PriorityCount } from '~/lib/approval-preview'
import type { ApprovalRequestDetail } from '~/lib/approval-requests'
import { renderMarkdownWithoutImages, sanitizeHtmlFragment } from '~/lib/markdown'
import { revealInvisible } from '~/lib/reveal-invisible'

const props = withDefaults(defineProps<{
  detail: ApprovalRequestDetail
  /**
   * Whether this card renders the escaped raw JSON itself. The Inbox's panel keeps that one disclosure
   * for every request kind (the Bash and budget panels need it too) and turns this off.
   */
  showRaw?: boolean
}>(), { showRaw: true })

const { t } = useI18n()

const preview = computed(() => decodeApprovalPreview(props.detail))
const bundle = computed(() => flowBundleSummaryOf(props.detail.details))
const bundleThreadPath = computed(() => bundle.value === null ? null : flowBundleThreadPath(props.detail.projectSlug, bundle.value.threadId))
const creation = computed<CreationPreview | null>(() => (preview.value.kind === 'creation' ? preview.value : null))
/** The batch's rows in input order; empty for anything that is not a ticket batch. */
const rows = computed(() => creation.value?.rows ?? [])
const edit = computed<EditPreview | null>(() => preview.value.kind === 'edit' ? preview.value : null)
const closure = computed<ClosurePreview | null>(() => preview.value.kind === 'closure' ? preview.value : null)
const links = computed<LinksPreview | null>(() => preview.value.kind === 'links' ? preview.value : null)
type EditView = 'compare' | 'original' | 'proposed'
const editView = ref<EditView>('compare')
const historyComplete = computed(() => {
  if (edit.value === null) return false
  const before = props.detail.details?.ticketBefore
  if (typeof before !== 'object' || before === null || Array.isArray(before)) return false
  const record = before as Record<string, unknown>
  return edit.value.fields.every(({ key }) => Object.prototype.hasOwnProperty.call(record, key) && validHistoricalValue(key, record[key]))
})
/** Whether a field row lays out both sides: only a complete Compare view has an original and a proposed cell. */
const comparisonComplete = computed(() => editView.value === 'compare' && historyComplete.value)
function validHistoricalValue(key: PreviewEditFieldKey, value: unknown): boolean {
  if (key === 'description') return value === null || typeof value === 'string'
  if (key === 'title') return typeof value === 'string'
  if (key === 'priority') return ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(String(value))
  if (key === 'type') return ['BUG', 'ENHANCEMENT', 'TASK', 'QUESTION'].includes(String(value))
  return ['CREATED', 'VERIFIED', 'IN_PROGRESS', 'VERIFY_FIX', 'CLOSED', 'REJECTED'].includes(String(value))
}
function originalValue(key: PreviewEditFieldKey): unknown {
  return (props.detail.details?.ticketBefore as Record<string, unknown>)[key]
}
function shownValue(key: PreviewEditFieldKey): unknown {
  return editView.value === 'original' && historyComplete.value ? originalValue(key) : edit.value?.fields.find((field) => field.key === key)?.value
}
/** The one value cell of a single-value view: the original side when showing it, the proposal otherwise. */
const singleValueLabel = computed(() =>
  t(`approvals.preview.edit.${editView.value === 'original' && historyComplete.value ? 'originalLabel' : 'proposedLabel'}`),
)
function fieldText(key: PreviewEditFieldKey, value: unknown): string {
  const text = String(value)
  if (key === 'priority' || key === 'type' || key === 'status') return t(`tickets.${key === 'type' ? 'type' : key}.${text}`)
  return revealText(text)
}
watch(() => props.detail.id, () => { editView.value = 'compare' })

/** Display text always reveals invisibles: a bidi override must never hide what a row says. */
const revealText = (value: string): string => revealInvisible(value).text

/** The server's frozen input, untouched and pretty-printed: shown as text, so its markup stays inert. */
const rawText = computed(() => JSON.stringify(props.detail.input, null, 2) ?? 'undefined')

interface TreeLine {
  key: string
  label: string
  depth: number
  /** A container's entry count, worded; null for a leaf. */
  size: string | null
  text: string
}

/**
 * The labelled tree of a payload with no card of its own. Every operation US-003 recognizes has a card
 * above (a batch, a comparison, a closure, links), so only the generic fallback lays out this tree.
 */
const tree = computed<TreeLine[]>(() => preview.value.kind === 'generic' ? treeLines(preview.value.nodes) : [])

/** A container to expand, or a leaf whose own text is displayed. */
const isContainer = (node: PreviewNode): node is PreviewContainerNode => node.kind === 'object' || node.kind === 'array'

function treeLines(nodes: readonly PreviewNode[], prefix = '', depth = 0): TreeLine[] {
  return nodes.flatMap((node, i): TreeLine[] => {
    const key = `${prefix}${i}:${node.label}`
    if (!isContainer(node)) {
      return [{ key, label: node.label, depth, size: null, text: revealText(node.text) }]
    }
    const size = node.kind === 'object'
      ? t(node.count === 1 ? 'approvals.preview.tree.field' : 'approvals.preview.tree.fields', { count: node.count })
      : t(node.count === 1 ? 'approvals.preview.tree.item' : 'approvals.preview.tree.items', { count: node.count })
    return [{ key, label: node.label, depth, size, text: '' }, ...treeLines(node.children, `${key}/`, depth + 1)]
  })
}

/** The text after a line's label: a container's entry count, or a leaf's value. */
function lineDetail(line: TreeLine): string {
  if (line.size !== null) return ` ${line.size}`
  return line.label === '' ? line.text : ` ${line.text}`
}

/**
 * The labelled tree itself, wherever one is needed: the whole input of a payload that has no card of
 * its own, and the fields a recognized operation does not use. Every label and value is rendered as a
 * text node, so a hostile key or value stays inert.
 */
const PreviewTree = defineComponent({
  name: 'PreviewTree',
  props: {
    lines: { type: Array as PropType<TreeLine[]>, required: true },
    /** The list's accessible name: a screen reader announces what the labels belong to. */
    label: { type: String, required: true },
  },
  setup(treeProps) {
    return () => h(
      'ul',
      { class: 'min-w-0 space-y-0.5', 'aria-label': treeProps.label },
      treeProps.lines.map((line) => h(
        'li',
        {
          key: line.key,
          class: 'min-w-0 break-all font-mono text-xs',
          // Indentation is depth, not meaning: the label is what a reader (or a screen reader) hears.
          style: { paddingLeft: `${line.depth * 0.75}rem` },
        },
        [
          ...(line.label === '' ? [] : [h('span', { class: 'text-muted-foreground' }, revealText(line.label))]),
          h('span', lineDetail(line)),
        ],
      )),
    )
  },
})

const scopeText = computed(() => {
  const count = rows.value.length
  return t(count === 1 ? 'approvals.preview.creation.scopeOne' : 'approvals.preview.creation.scopeMany', { count })
})

/** The batch's priority breakdown, highest first: a reviewer sees two HIGH rows without opening any. */
const counts = computed<readonly PriorityCount[]>(() => creation.value?.counts ?? [])

const countText = (line: PriorityCount): string =>
  t('approvals.preview.creation.count', { count: line.count, priority: t(`tickets.priority.${line.priority}`) })

/** The rows whose description is disclosed; input order is never changed, only opened. */
const expanded = ref<readonly number[]>([])
/** The selected row: the one a reviewer last opened, and where Previous and Next move from. */
const selected = ref(1)

/**
 * A different request is a different review: its disclosures and its position start over. A refreshed
 * detail of the *same* request keeps them, because its frozen rows cannot have changed.
 */
watch(() => props.detail.id, () => {
  expanded.value = []
  selected.value = 1
})

const isExpanded = (index: number): boolean => expanded.value.includes(index)

/** Opening a disclosure selects its row (the layout's "opening a disclosure selects its row"). */
function toggleItem(index: number): void {
  selected.value = index
  expanded.value = isExpanded(index)
    ? expanded.value.filter((open) => open !== index)
    : [...expanded.value, index]
}

/** Every row disclosed: the one control then reads "Collapse all". */
const allExpanded = computed(() => rows.value.length > 0 && rows.value.every((row) => isExpanded(row.index)))

function toggleAll(): void {
  expanded.value = allExpanded.value ? [] : rows.value.map((row) => row.index)
}

/** The row controls, by index: what Previous and Next focus and scroll to. */
const itemEls = new Map<number, HTMLElement>()

function setItemEl(index: number, el: unknown): void {
  const focusable = el as { focus?: unknown } | null | undefined
  if (focusable !== null && focusable !== undefined && typeof focusable.focus === 'function') {
    itemEls.set(index, el as HTMLElement)
    return
  }
  itemEls.delete(index)
}

/** Whether a step would stay inside the batch: navigation stops at either end. */
function canStep(delta: number): boolean {
  const target = selected.value + delta
  return target >= 1 && target <= rows.value.length
}

/** Move to the adjacent row: select it, disclose it, focus it and bring it into view in the review area. */
async function step(delta: number): Promise<void> {
  if (!canStep(delta)) return
  const target = selected.value + delta
  selected.value = target
  if (!isExpanded(target)) expanded.value = [...expanded.value, target]
  await nextTick()
  const el = itemEls.get(target)
  if (el === undefined) return
  el.focus()
  el.scrollIntoView?.({ block: 'nearest' })
}

/** SSR-safe unique ids, so each control's `aria-controls` names its own region. */
const baseId = useId()
const descriptionId = (index: number): string => `${baseId}-description-${index}`

/**
 * A description is displayed as Markdown — never as HTML typed by whoever wrote the ticket — and every
 * invisible character inside it is shown as a marker.
 *
 * The markers are inserted into *already sanitized* HTML, and only the markers themselves are escaped,
 * so the markers cannot open an element. The result is sanitized a second time, because a marker that
 * landed inside an attribute (a hostile `href`, say) must not survive as live markup.
 */
function descriptionHtml(markdown: string): string {
  const html = renderMarkdownWithoutImages(markdown, { breaks: true })
  const revealed = revealInvisible(html)
  if (revealed.count === 0) return html
  return sanitizeHtmlFragment(revealed.text.replace(/<U\+([0-9A-F]{4,})>/g, '&lt;U+$1&gt;'))
}
</script>
