<script setup lang="ts">
import { computed, nextTick, ref as vueRef } from 'vue'
import { ChevronDown } from 'lucide-vue-next'
import TicketActionPanel from '~/components/TicketActionPanel.vue'
import AssigneePicker from '~/components/AssigneePicker.vue'
import { extractApiError } from '~/composables/useApi'
import { isHttpUrl, safeHref } from '~/lib/safe-url'
import { apiPath } from '~/lib/api-path'
import { useLocalDates } from '~/lib/local-dates'
import { prNextHint } from '~/lib/ticket-feed'
import { BOARD_LANES, laneOf } from '~/lib/ticket-board'

type TicketType = 'BUG' | 'ENHANCEMENT' | 'TASK' | 'QUESTION'
type TicketPriority = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'
type TicketStatus = 'CREATED' | 'VERIFIED' | 'IN_PROGRESS' | 'VERIFY_FIX' | 'CLOSED' | 'REJECTED'

interface Assignee {
  kind: 'user' | 'agent'
  id: string
  name: string
}

interface TicketLink {
  id: string
  ticketId: string
  url: string
  provider: string
  externalRef: string | null
  createdAt: string
  prState?: string | null
  prNumber?: number | null
  prUpdatedAt?: string | null
  linkType?: string
  title?: string
  /** C9 1b: `vcs` (default) or `fleet`; fleet links name the job that opened the PR. */
  source?: string
  jobId?: string | null
}

interface Label {
  id: string
  name: string
  color: string
}

interface Ticket {
  id: string
  ref: string
  title: string
  description?: string | null
  type: TicketType
  priority: TicketPriority
  status: TicketStatus
  assignee?: Assignee | null
  allowedActions?: Array<'verify' | 'start' | 'fix' | 'verify-fix' | 'reject' | 'stop' | 'close'>
  createdAt: string
  gitRefFile?: string | null
  gitRefLine?: number | null
  gitRefUrl?: string | null
  externalVcsUrl?: string | null
  links?: TicketLink[]
  labels?: Array<{ id: string; name: string; color: string }>
  [key: string]: unknown
}

const props = defineProps<{
  hasWorkAction?: boolean
  /** US-006: a deleted ticket is a read-only snapshot — every write control here is withdrawn. */
  readOnly?: boolean
  ticket: Ticket
  projectSlug: string
  ticketRef: string
  ticketLinks: TicketLink[]
  allLabels: Label[]
  /**
   * One flag per gated control, each bound by the page to the key its API route requires
   * (Permissions P1 US-007):
   * - `canAssign` — `ticket.assign`: the assignee picker and the unassign button.
   * - `canLabel` — `ticket.label.assign`: the label select and its Add button.
   * - `canUnlabel` — `ticket.label.remove`: removing a label chip from the ticket.
   * - `canLink` — `ticket.link.add`: the new-link form.
   * - `canDelete` — `ticket.delete`: the delete-ticket button.
   */
  canAssign: boolean
  canLabel: boolean
  canUnlabel: boolean
  canLink: boolean
  canDelete: boolean
}>()

/**
 * US-006: the effective write flags. A read-only snapshot withdraws every mutation this rail
 * offers (assignment, labels, links, delete and the status transitions) without touching the
 * permission keys the page passes in.
 */
const canAssignNow = computed(() => props.canAssign && props.readOnly !== true)
const canLabelNow = computed(() => props.canLabel && props.readOnly !== true)
const canUnlabelNow = computed(() => props.canUnlabel && props.readOnly !== true)
const canLinkNow = computed(() => props.canLink && props.readOnly !== true)
const canDeleteNow = computed(() => props.canDelete && props.readOnly !== true)

const emit = defineEmits<{
  (e: 'transition'): void
  (e: 'changed'): void
}>()

const { $api } = useApi()
const i18n = useI18n()
const { t } = i18n

/** R3-15: the linked PRs' state, as a hint above the actions; the status never changes by itself. */
const prHint = computed(() => prNextHint(props.ticket.status, props.ticketLinks))
const prHintText = computed(() => (prHint.value === null
  ? ''
  : t(`tickets.detail.prHint.${prHint.value.kind}`, { number: prHint.value.prNumber ?? '?' })))
const dates = useLocalDates(i18n)
const toast = useAppToast()

const PR_STATE_CLASS: Record<string, string> = {
  merged: 'text-status-done border-status-done/40',
  open: 'text-status-active border-status-active/40',
  draft: 'text-muted-foreground',
  closed: 'text-status-rejected border-status-rejected/40',
}

const chipClass = 'inline-flex items-center gap-1.5 h-[22px] rounded-full border border-border bg-card px-2.5 text-xs font-medium'
const panelClass = 'rounded-lg border bg-card overflow-hidden'
const panelHeadingClass = 'flex items-center justify-between gap-2 border-b px-3.5 py-2.5 text-xs font-medium text-muted-foreground'
const panelBodyClass = 'flex flex-col gap-2.5 p-3.5'
const summaryChevronClass = 'h-4 w-4 lg:hidden'

function extractIssueNumber(url: string): string | null {
  const parts = url.split('/')
  return parts[parts.length - 1] || null
}

function extractPrNumber(externalRef: string | null): string | null {
  if (!externalRef) return null
  const parts = externalRef.split('#')
  return parts[parts.length - 1] || null
}

function extractBranchName(url: string): string {
  const parts = url.split('/')
  return parts[parts.length - 1] || ''
}

function extractCommitSha(url: string): string {
  const parts = url.split('/')
  return parts[parts.length - 1]?.substring(0, 7) || ''
}

function prStateClass(state: string | null | undefined): string {
  return [chipClass, PR_STATE_CLASS[state ?? ''] ?? 'text-muted-foreground'].join(' ')
}

const vcsPullRequestLinks = computed(() => {
  if (!props.ticketLinks) return []
  return props.ticketLinks.filter(link => link.linkType === 'pr' || (!link.linkType && link.provider === 'github' && link.prNumber))
})

const vcsBranchLinks = computed(() => {
  if (!props.ticketLinks) return []
  return props.ticketLinks.filter(link => link.linkType === 'branch')
})

const vcsCommitLinks = computed(() => {
  if (!props.ticketLinks) return []
  return props.ticketLinks
    .filter(link => link.linkType === 'commit')
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
})

const plainLinks = computed(() => {
  if (!props.ticketLinks) return []
  const grouped = new Set(vcsPullRequestLinks.value.concat(vcsBranchLinks.value, vcsCommitLinks.value).map(l => l.id))
  return props.ticketLinks.filter(link => !grouped.has(link.id))
})

const hasLinkedSection = computed(() =>
  vcsPullRequestLinks.value.length > 0 ||
  vcsBranchLinks.value.length > 0 ||
  vcsCommitLinks.value.length > 0 ||
  plainLinks.value.length > 0,
)

const assigning = vueRef(false)
const pickerOpen = vueRef(false)

interface AssigneeChoice {
  type: 'user' | 'agent'
  id: string
}

/** R3-17: closing the picker returns keyboard focus to its "Change" button instead of the page body. */
const assigneeChangeButton = vueRef<{ $el?: HTMLElement } | HTMLElement | null>(null)
function closePicker(): void {
  pickerOpen.value = false
  void nextTick(() => {
    const target = assigneeChangeButton.value
    const element = target && '$el' in target ? target.$el : target
    if (element && typeof (element as HTMLElement).focus === 'function') (element as HTMLElement).focus()
  })
}

async function onAssigneeSelect(choice: AssigneeChoice): Promise<void> {
  // A second pick while one assign is in flight would race the first POST.
  if (assigning.value) return
  const payload = choice.type === 'user' ? { userId: choice.id } : { agentId: choice.id }
  assigning.value = true
  try {
    await $api.post(apiPath`/projects/${props.projectSlug}/tickets/${props.ticketRef}/assign`, payload)
    toast.success(t('tickets.toast.assigned'))
    pickerOpen.value = false
    emit('changed')
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  } finally {
    assigning.value = false
  }
}

async function unassignTicket() {
  assigning.value = true
  try {
    await $api.post(apiPath`/projects/${props.projectSlug}/tickets/${props.ticketRef}/assign`, {})
    toast.success(t('tickets.toast.unassigned'))
    emit('changed')
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  } finally {
    assigning.value = false
  }
}

const deletingTicket = vueRef(false)
async function deleteTicket() {
  const confirmed = await useConfirm().confirm({
    title: t('tickets.delete.confirm'),
    body: t('tickets.delete.confirmBody'),
    confirmLabel: t('tickets.delete.button'),
    destructive: true,
  })
  if (!confirmed) return
  deletingTicket.value = true
  try {
    await $api.delete(apiPath`/projects/${props.projectSlug}/tickets/${props.ticketRef}`)
    toast.success(t('tickets.delete.success'))
    await navigateTo(`/${props.projectSlug}`)
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  } finally {
    deletingTicket.value = false
  }
}

const selectedLabelId = vueRef('')
const assigningLabel = vueRef(false)

async function assignLabel() {
  if (!selectedLabelId.value) return
  assigningLabel.value = true
  try {
    await $api.post(apiPath`/projects/${props.projectSlug}/tickets/${props.ticketRef}/labels`, { labelId: selectedLabelId.value })
    selectedLabelId.value = ''
    toast.success(t('labels.toast.assigned'))
    emit('changed')
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  } finally {
    assigningLabel.value = false
  }
}

async function removeLabel(labelId: string) {
  try {
    await $api.delete(apiPath`/projects/${props.projectSlug}/tickets/${props.ticketRef}/labels/${labelId}`)
    toast.success(t('labels.toast.unassigned'))
    emit('changed')
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}

const newLinkUrl = vueRef('')
const newLinkType = vueRef('pr')
const addingLink = vueRef(false)
const linkUrlInvalid = computed(() => {
  const url = newLinkUrl.value.trim()
  return url.length > 0 && !isHttpUrl(url)
})

async function addLink() {
  if (!newLinkUrl.value.trim()) return
  addingLink.value = true
  try {
    await $api.post(apiPath`/projects/${props.projectSlug}/tickets/${props.ticketRef}/links`, {
      url: newLinkUrl.value.trim(),
      linkType: newLinkType.value,
    })
    newLinkUrl.value = ''
    toast.success(t('tickets.links.toast.added'))
    emit('changed')
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  } finally {
    addingLink.value = false
  }
}

async function removeLink(linkId: string) {
  try {
    await $api.delete(apiPath`/projects/${props.projectSlug}/tickets/${props.ticketRef}/links/${linkId}`)
    toast.success(t('tickets.links.toast.deleted'))
    emit('changed')
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}
</script>

<template>
  <div class="min-w-0 space-y-3">
    <section id="ticket-next-step" :class="panelClass" :aria-label="t('tickets.detail.nextStep')">
      <h3 :class="panelHeadingClass">{{ t('tickets.detail.nextStep') }}</h3>
      <div :class="panelBodyClass">
        <ol class="flex gap-1" :aria-label="t('tickets.lane.path')" data-testid="ticket-path">
          <li
            v-for="(lane, index) in BOARD_LANES"
            :key="lane"
            :aria-current="lane === laneOf(ticket.status) ? 'step' : undefined"
            :class="['min-w-0 flex-1 border-t-4 pt-1 text-xs', index <= BOARD_LANES.indexOf(laneOf(ticket.status)) ? 'border-primary' : 'border-border', lane === laneOf(ticket.status) ? 'font-medium text-foreground' : 'text-muted-foreground']"
          >{{ t(`tickets.lane.${lane}`) }}</li>
        </ol>
        <!-- US-006: a read-only snapshot offers no transition, so it makes no promise about one. -->
        <p v-if="readOnly !== true && ticket.allowedActions?.length" class="text-xs text-muted-foreground">{{ t('tickets.detail.nextHint') }}</p>
        <p v-else-if="readOnly !== true && !prHint" class="text-sm text-muted-foreground" data-testid="ticket-no-actions">
          {{ t(ticket.status === 'REJECTED' ? 'tickets.detail.rejectedHint'
            : ticket.status === 'CLOSED' ? 'tickets.detail.closedHint' : 'tickets.detail.noActionsHint') }}
        </p>
        <p
          v-if="prHint"
          class="rounded-md border border-status-review/40 bg-muted px-2 py-1.5 text-xs"
          data-testid="ticket-pr-hint"
        >{{ prHintText }}</p>
        <TicketActionPanel
          :secondary="hasWorkAction"
          :read-only="readOnly === true"
          :ticket="ticket"
          :project-slug="projectSlug"
          @transition="emit('transition')"
        />
      </div>
    </section>

    <details :class="panelClass" open>
      <summary :class="[panelHeadingClass, 'cursor-pointer list-none lg:pointer-events-none']">
        {{ t('tickets.detail.properties') }}
        <ChevronDown :class="summaryChevronClass" aria-hidden="true" />
      </summary>
      <div :class="panelBodyClass">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs text-muted-foreground">{{ t('tickets.detail.assignee') }}</span>
          <div v-if="ticket.assignee" class="flex items-center gap-1.5 text-sm font-medium">
            <Avatar class="h-5 w-5">
              <AvatarFallback class="text-[10px]">
                {{ ticket.assignee.name.charAt(0).toUpperCase() }}
              </AvatarFallback>
            </Avatar>
            <span class="truncate">{{ ticket.assignee.name }}</span>
          </div>
          <span v-else class="text-sm text-muted-foreground">{{ t('common.unassigned') }}</span>
        </div>
        <div v-if="canAssignNow" class="space-y-2 border-t pt-2.5">
          <AssigneePicker v-if="pickerOpen" :project-slug="projectSlug" :disabled="assigning" @select="onAssigneeSelect" @cancel="closePicker" />
          <div class="flex items-center gap-2">
            <Button v-if="pickerOpen" size="sm" variant="ghost" data-testid="assignee-cancel" @click="pickerOpen = false">
              {{ t('common.cancel') }}
            </Button>
            <Button v-else ref="assigneeChangeButton" size="sm" variant="outline" data-testid="assignee-change" @click="pickerOpen = true">
              {{ t('tickets.assignee.change') }}
            </Button>
            <Button v-if="ticket.assignee" size="sm" variant="outline" :disabled="assigning" @click="unassignTicket">
              {{ t('tickets.assign.unassign') }}
            </Button>
          </div>
        </div>

        <div class="flex items-center justify-between gap-2 border-t pt-2.5">
          <span class="text-xs text-muted-foreground">{{ t('tickets.detail.created') }}</span>
          <span class="text-sm font-medium">{{ dates.date(ticket.createdAt) }}</span>
        </div>

        <div v-if="ticket.gitRefFile" class="flex items-center justify-between gap-2 border-t pt-2.5">
          <span class="text-xs text-muted-foreground">{{ t('tickets.detail.gitRef') }}</span>
          <a
            v-if="ticket.gitRefUrl"
            :href="safeHref(ticket.gitRefUrl)"
            target="_blank"
            rel="noopener noreferrer"
            class="truncate font-mono text-sm text-accent-foreground underline-offset-2 hover:underline"
          >
            {{ ticket.gitRefFile }}<span v-if="ticket.gitRefLine">:{{ ticket.gitRefLine }}</span>
          </a>
          <span v-else class="truncate font-mono text-sm text-muted-foreground">
            {{ ticket.gitRefFile }}<span v-if="ticket.gitRefLine">:{{ ticket.gitRefLine }}</span>
          </span>
        </div>

        <div v-if="ticket.externalVcsUrl" class="flex items-center justify-between gap-2 border-t pt-2.5">
          <span class="text-xs text-muted-foreground">{{ t('common.details') }}</span>
          <a
            :href="safeHref(ticket.externalVcsUrl)"
            target="_blank"
            rel="noopener noreferrer"
            class="truncate text-sm text-accent-foreground underline-offset-2 hover:underline"
          >
            {{ t('tickets.detail.syncedFromGithub', { issue: extractIssueNumber(ticket.externalVcsUrl) ?? 'unknown' }) }}
          </a>
        </div>
      </div>
    </details>

    <details :class="panelClass" open>
      <summary :class="[panelHeadingClass, 'cursor-pointer list-none lg:pointer-events-none']">
        {{ t('labels.title') }}
        <ChevronDown :class="summaryChevronClass" aria-hidden="true" />
      </summary>
      <div :class="panelBodyClass">
        <div class="flex flex-wrap gap-1.5">
          <button
            v-for="label in ticket.labels"
            :key="label.id"
            type="button"
            class="inline-flex h-[22px] items-center rounded-full border px-2.5 text-xs font-medium"
            :class="canUnlabelNow ? 'cursor-pointer' : 'cursor-default'"
            :style="{ borderColor: label.color, color: label.color }"
            :disabled="!canUnlabelNow"
            @click="canUnlabelNow && removeLabel(label.id)"
          >
            {{ label.name }}
          </button>
          <span v-if="!ticket.labels || ticket.labels.length === 0" class="text-xs text-muted-foreground">{{ t('labels.empty') }}</span>
        </div>
        <p v-if="canLabelNow && allLabels.length === 0" class="border-t pt-2.5 text-xs text-muted-foreground" data-testid="ticket-labels-none">
          {{ t('tickets.labels.noneInProject') }}
          <NuxtLink :to="`/${projectSlug}/labels`" class="text-accent-foreground underline underline-offset-2">
            {{ t('tickets.labels.manage') }}
          </NuxtLink>
        </p>
        <div v-else-if="canLabelNow" class="flex items-center gap-2 border-t pt-2.5">
          <Select v-model="selectedLabelId">
            <SelectTrigger class="w-[150px]" :aria-label="t('tickets.labels.select')">
              <SelectValue :placeholder="t('tickets.labels.select')" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem v-for="label in allLabels" :key="label.id" :value="label.id">{{ label.name }}</SelectItem>
            </SelectContent>
          </Select>
          <Button size="sm" :disabled="assigningLabel || !selectedLabelId" @click="assignLabel">
            {{ t('tickets.labels.add') }}
          </Button>
        </div>
      </div>
    </details>

    <details v-if="hasLinkedSection || canLinkNow" :class="panelClass" open>
      <summary :class="[panelHeadingClass, 'cursor-pointer list-none lg:pointer-events-none']">
        {{ t('tickets.detail.linked') }}
        <ChevronDown :class="summaryChevronClass" aria-hidden="true" />
      </summary>
      <div :class="panelBodyClass">
        <div v-for="link in vcsPullRequestLinks" :key="link.id" class="flex items-center justify-between gap-2 text-sm" data-link-type="pr">
          <span class="flex min-w-0 items-center gap-1.5">
            <a
              :href="safeHref(link.url)"
              target="_blank"
              rel="noopener noreferrer"
              class="truncate text-accent-foreground underline-offset-2 hover:underline"
            >
              {{ t('tickets.pr.badge', { number: (link.prNumber || extractPrNumber(link.externalRef)) ?? 'unknown' }) }}
            </a>
            <span v-if="link.prState" :class="prStateClass(link.prState)">{{ t(`tickets.pr.status.${link.prState}`) }}</span>
            <NuxtLink
              v-if="link.source === 'fleet' && link.jobId"
              :to="`/${projectSlug}/fleet/jobs/${link.jobId}`"
              :class="[chipClass, 'text-muted-foreground hover:bg-muted']"
              data-testid="ticket-link-via-fleet"
            >{{ t('fleet.tickets.viaFleet') }}</NuxtLink>
            <span v-else-if="link.source === 'fleet'" :class="[chipClass, 'text-muted-foreground']" data-testid="ticket-link-via-fleet">{{ t('fleet.tickets.viaFleet') }}</span>
          </span>
          <Button v-if="readOnly !== true" size="sm" variant="ghost" class="text-status-rejected" @click="removeLink(link.id)">
            {{ t('common.delete') }}
          </Button>
        </div>

        <div v-for="link in vcsBranchLinks" :key="link.id" class="flex items-center justify-between gap-2 text-sm" data-link-type="branch">
          <a
            :href="safeHref(link.url)"
            target="_blank"
            rel="noopener noreferrer"
            class="truncate font-mono text-accent-foreground underline-offset-2 hover:underline"
          >
            {{ extractBranchName(link.url) }}
          </a>
          <Button v-if="readOnly !== true" size="sm" variant="ghost" class="text-status-rejected" @click="removeLink(link.id)">
            {{ t('common.delete') }}
          </Button>
        </div>

        <div v-for="link in vcsCommitLinks" :key="link.id" class="flex items-center justify-between gap-2 text-sm" data-link-type="commit">
          <span class="flex min-w-0 items-center gap-1.5">
            <a
              :href="safeHref(link.url)"
              target="_blank"
              rel="noopener noreferrer"
              class="font-mono text-accent-foreground underline-offset-2 hover:underline"
            >
              {{ extractCommitSha(link.url) }}
            </a>
            <span v-if="link.title" class="truncate text-xs text-muted-foreground">{{ link.title }}</span>
          </span>
          <Button v-if="readOnly !== true" size="sm" variant="ghost" class="text-status-rejected" @click="removeLink(link.id)">
            {{ t('common.delete') }}
          </Button>
        </div>

        <div v-for="link in plainLinks" :key="link.id" class="flex items-center justify-between gap-2 text-sm">
          <a :href="safeHref(link.url)" target="_blank" rel="noopener noreferrer" class="truncate text-accent-foreground underline-offset-2 hover:underline">
            {{ link.url }}
          </a>
          <Button v-if="readOnly !== true" size="sm" variant="ghost" class="text-status-rejected" @click="removeLink(link.id)">
            {{ t('common.delete') }}
          </Button>
        </div>

        <div v-if="canLinkNow" class="flex items-center gap-2 border-t pt-2.5">
          <Input v-model="newLinkUrl" :placeholder="t('tickets.links.placeholder')" />
          <Select v-model="newLinkType">
            <SelectTrigger class="w-[110px]" :aria-label="t('tickets.links.type')">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="pr">pr</SelectItem>
              <SelectItem value="branch">branch</SelectItem>
              <SelectItem value="commit">commit</SelectItem>
              <SelectItem value="url">url</SelectItem>
            </SelectContent>
          </Select>
          <Button size="sm" :disabled="addingLink || !newLinkUrl.trim() || linkUrlInvalid" @click="addLink">
            {{ t('tickets.links.add') }}
          </Button>
        </div>
        <p v-if="linkUrlInvalid" class="text-xs text-status-rejected" data-testid="ticket-link-url-error">
          {{ t('tickets.links.invalidUrl') }}
        </p>
      </div>
    </details>

    <!-- R3-19: a quiet danger link at the end of the rail; the confirmation dialog carries the weight. -->
    <div v-if="canDeleteNow" class="flex justify-end px-1">
      <Button variant="ghost" size="sm" class="text-status-rejected" :disabled="deletingTicket" @click="deleteTicket">
        {{ deletingTicket ? t('common.loading') : t('tickets.delete.button') }}
      </Button>
    </div>
  </div>
</template>
