<script setup lang="ts">
import { computed } from 'vue'
import { ageParts } from '~/lib/fleet-age'
import { attentionLink, attentionMessage, renderText, severityOf } from '~/lib/fleet-dashboard'
import type { I18nText } from '~/lib/fleet-dashboard'
import { humanizeCode } from '~/lib/humanize-code'
import type { FindingState, OperatorFinding } from '~/lib/fleet-operator-types'

/**
 * US-006: one row per stored finding. The words are `attentionMessage`'s (title, summary, details
 * and the rest counted); a closed finding's ages stop at `closedAt`, an open one's run to `now`,
 * which the page passes from server time (`serverNow`), never from the browser's clock.
 */
const props = withDefaults(defineProps<{
  findings: readonly OperatorFinding[]
  state: FindingState
  now: Date
  hasPrev?: boolean
  hasNext?: boolean
  /** The viewer may open the admin secrets page, so a secret-store subject can link there. */
  canReadSecrets?: boolean
}>(), { hasPrev: false, hasNext: false, canReadSecrets: false })
const emit = defineEmits<{ (e: 'newer'): void; (e: 'older'): void }>()

const { t, te } = useI18n()

const say = (text: I18nText): string => renderText(text, (key, named) => t(key, named ?? {}), te)

function ago(iso: string): string {
  const age = ageParts(iso, props.now)
  return age ? t(`fleet.common.ago.${age.unit}`, { n: age.n }) : '—'
}

function closeReasonText(reason: string): string {
  const key = `fleet.operator.findings.closeReason.${reason}`
  return te(key) ? t(key) : humanizeCode(reason)
}

const rows = computed(() => props.findings.map((finding) => {
  // Ages inside the words are measured from lastSeenAt (when the check last answered): up to
  // `now` for an open finding, up to `closedAt` for a closed one.
  const closedAt = finding.closedAt ? new Date(finding.closedAt) : null
  const message = attentionMessage(finding.item, finding.lastSeenAt, closedAt ?? props.now)
  const severity = severityOf({ ...finding.item, severity: finding.severity })
  return {
    finding,
    severity,
    link: attentionLink(finding.item, 'global', props.canReadSecrets),
    title: message.title ? say(message.title) : finding.item.subjectName,
    summary: message.summary ? say(message.summary) : null,
    details: message.details.map(say),
    more: message.more,
    opened: ago(finding.openedAt),
    closed: finding.closedAt ? ago(finding.closedAt) : null,
    closeReason: finding.closeReason ? closeReasonText(finding.closeReason) : null,
  }
}))
</script>

<template>
  <p v-if="findings.length === 0" class="text-sm text-muted-foreground" data-testid="fleet-operator-findings-empty">
    {{ t(state === 'closed' ? 'fleet.operator.findings.emptyClosed' : 'fleet.operator.findings.emptyOpen') }}
  </p>
  <template v-else>
    <ul class="divide-y divide-border rounded-md border border-border" data-testid="fleet-operator-findings-list">
      <li
        v-for="row in rows"
        :key="row.finding.id"
        class="flex items-start gap-3 p-3"
        data-testid="fleet-operator-finding"
        :data-id="row.finding.id"
        :data-check="row.finding.checkId"
        :data-severity="row.severity"
      >
        <Badge :variant="row.severity === 'error' ? 'destructive' : 'outline'" class="shrink-0" data-testid="fleet-operator-finding-severity">
          {{ t(`fleet.operator.severity.${row.severity}`) }}
        </Badge>
        <div class="min-w-0 flex-1 space-y-1">
          <div class="flex flex-wrap items-baseline gap-x-2">
            <NuxtLink
              v-if="row.link"
              :to="row.link"
              class="break-all font-medium text-link underline-offset-4 hover:underline"
              data-testid="fleet-operator-finding-link"
            >{{ row.title }}</NuxtLink>
            <span v-else class="break-all font-medium" data-testid="fleet-operator-finding-subject">{{ row.title }}</span>
            <span
              v-if="row.finding.item.projectSlug"
              class="text-xs text-muted-foreground"
              data-testid="fleet-operator-finding-project"
            >{{ row.finding.item.projectSlug }}</span>
            <span class="text-xs text-muted-foreground" data-testid="fleet-operator-finding-opened">
              {{ t('fleet.operator.findings.opened', { age: row.opened }) }}
            </span>
            <span v-if="row.closed" class="text-xs text-muted-foreground" data-testid="fleet-operator-finding-closed">
              {{ t('fleet.operator.findings.closedAt', { age: row.closed }) }}
            </span>
          </div>
          <p v-if="row.summary" class="text-sm" data-testid="fleet-operator-finding-summary">{{ row.summary }}</p>
          <ul v-if="row.details.length > 0" class="list-disc space-y-0.5 pl-5 text-sm text-muted-foreground">
            <li v-for="(detail, i) in row.details" :key="i" data-testid="fleet-operator-finding-detail">{{ detail }}</li>
          </ul>
          <p v-if="row.closeReason" class="text-sm" data-testid="fleet-operator-finding-close-reason">{{ row.closeReason }}</p>
          <p v-if="row.more > 0" class="text-xs text-muted-foreground" data-testid="fleet-operator-finding-more">
            {{ t('fleet.operator.findings.more', { n: row.more }) }}
          </p>
        </div>
      </li>
    </ul>
    <div class="flex justify-end gap-2">
      <Button
        :disabled="!hasPrev"
        data-testid="fleet-operator-findings-newer"
        @click="emit('newer')"
      >{{ t('fleet.operator.findings.newer') }}</Button>
      <Button
        :disabled="!hasNext"
        data-testid="fleet-operator-findings-older"
        @click="emit('older')"
      >{{ t('fleet.operator.findings.older') }}</Button>
    </div>
  </template>
</template>
