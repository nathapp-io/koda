<script setup lang="ts">
import { ref, watch } from 'vue'
import { failureKey, forgeOf, replacementQueued, whereText } from '~/lib/ci-targets'
import type { CiTargetRow } from '~/lib/ci-targets'

/** The targets of one secret, a card each. It reports clicks and writes nothing. */
const props = defineProps<{
  targets: readonly CiTargetRow[]
  canUpdate: boolean
  now: Date
  /** The failed rows a sync was asked for and koda has not been heard from about. */
  retrying: readonly string[]
}>()
const emit = defineEmits<{ replace: [target: CiTargetRow]; remove: [target: CiTargetRow]; stop: [target: CiTargetRow] }>()

const { t } = useI18n()

/** What a screen reader is told when a state changes under it. */
const announcement = ref('')
watch(() => props.targets, (next, previous) => {
  const before = new Map(previous.map((target) => [target.id, target.state]))
  const changed = next.filter((target) => before.has(target.id) && before.get(target.id) !== target.state)
  if (changed.length === 0) return
  announcement.value = changed
    .map((target) => t('secrets.ci.announce', { name: target.name, repo: whereText(t, target), state: t(`secrets.ci.state.${target.state}`) }))
    .join(t('secrets.ci.announceSeparator'))
})

function environmentText(target: CiTargetRow): string {
  if (target.kind === 'GITHUB_ENVIRONMENT') return target.environment
  return target.kind === 'GITHUB_REPO' ? t('secrets.ci.repositorySecret') : t('secrets.ci.allEnvironments')
}

const failureText = (target: CiTargetRow): string => [
  t(failureKey(target, props.canUpdate), { forge: forgeOf(target.kind) }),
  target.failureTemporary ? t('secrets.ci.keepsTrying') : '',
].filter(Boolean).join(' ')

const when = (target: CiTargetRow): string | null => (target.failure !== null ? target.failedAt : target.syncedAt)
const named = (target: CiTargetRow) => ({ name: target.name, repo: whereText(t, target) })
</script>

<template>
  <div class="min-w-0 space-y-2">
    <p role="status" aria-live="polite" class="sr-only" data-testid="ci-targets-announce">{{ announcement }}</p>
    <p v-if="targets.length === 0" class="text-sm text-muted-foreground" data-testid="ci-targets-empty">{{ t('secrets.ci.dialog.empty') }}</p>
    <ul v-else class="space-y-2" :aria-label="t('secrets.ci.dialog.listLabel')">
      <li v-for="target in targets" :key="target.id" class="min-w-0 space-y-2 rounded-md border border-border p-3" :data-testid="`ci-target-${target.id}`">
        <p class="flex flex-wrap items-center gap-2">
          <Badge variant="outline">{{ forgeOf(target.kind) }}</Badge>
          <span class="break-all text-sm font-medium">{{ target.repo }}</span>
        </p>
        <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
          <dt class="text-muted-foreground">{{ t('secrets.ci.fields.environment') }}</dt>
          <dd class="break-all">
            {{ environmentText(target) }}
            <span v-if="target.kind === 'GITLAB_PROJECT' && target.protected" class="block text-xs text-muted-foreground">{{ t('secrets.ci.protectedOnly') }}</span>
          </dd>
          <dt class="text-muted-foreground">{{ t('secrets.ci.fields.name') }}</dt>
          <dd class="break-all font-mono text-xs">{{ target.name }}</dd>
          <dt class="text-muted-foreground">{{ t('secrets.ci.fields.state') }}</dt>
          <dd><Badge :variant="target.state === 'synced' ? 'secondary' : 'outline'">{{ t(`secrets.ci.state.${target.state}`) }}</Badge></dd>
          <dt class="text-muted-foreground">{{ t('secrets.ci.fields.version') }}</dt>
          <dd>{{ target.version ?? '—' }}</dd>
          <dt class="text-muted-foreground">{{ t('secrets.ci.fields.when') }}</dt>
          <dd>
            <FleetAge v-if="when(target)" :iso="when(target)" :now="now" mode="ago" />
            <template v-else>—</template>
          </dd>
        </dl>
        <p v-if="target.failure !== null" class="text-sm text-status-rejected" :data-testid="`ci-target-failure-${target.id}`">{{ failureText(target) }}</p>
        <p v-if="retrying.includes(target.id)" class="text-sm text-muted-foreground" :data-testid="`ci-target-retrying-${target.id}`">{{ t('secrets.ci.retrying') }}</p>
        <p v-if="target.changedOutside === true" class="text-sm text-priority-high" :data-testid="`ci-target-changed-${target.id}`">{{ t(canUpdate ? 'secrets.ci.changedOutside' : 'secrets.ci.changedOutsideForReaders') }}</p>
        <template v-if="target.state === 'failed' && target.failure === 'already_exists'">
          <p v-if="replacementQueued(target)" class="text-sm text-muted-foreground" :data-testid="`ci-target-replace-queued-${target.id}`">{{ t('secrets.ci.replace.queued') }}</p>
          <p v-else-if="canUpdate" :id="`ci-target-replace-hint-${target.id}`" class="text-sm text-muted-foreground">{{ t('secrets.ci.replace.hint', { forge: forgeOf(target.kind) }) }}</p>
        </template>
        <p v-if="canUpdate && target.state === 'removing'" :id="`ci-target-stop-hint-${target.id}`" class="text-xs text-muted-foreground">{{ t('secrets.ci.remove.stopHint', { forge: forgeOf(target.kind) }) }}</p>
        <slot name="target-actions" :target="target" />
        <div v-if="canUpdate" class="flex flex-wrap justify-end gap-2">
          <Button
            v-if="target.state === 'failed' && target.failure === 'already_exists' && !target.replaceExisting"
            :id="`ci-target-replace-${target.id}`"
            type="button"
            size="sm"
            class="max-sm:h-11"
            :aria-label="t('secrets.ci.replace.label', named(target))"
            :aria-describedby="`ci-target-replace-hint-${target.id}`"
            :data-testid="`ci-target-replace-${target.id}`"
            @click="emit('replace', target)"
          >{{ t('secrets.ci.replace.action') }}</Button>
          <Button
            v-if="target.state === 'removing'"
            :id="`ci-target-stop-${target.id}`"
            type="button"
            variant="outline"
            size="sm"
            class="max-sm:h-11"
            :aria-label="t('secrets.ci.remove.stopLabel', named(target))"
            :aria-describedby="`ci-target-stop-hint-${target.id}`"
            :data-testid="`ci-target-stop-${target.id}`"
            @click="emit('stop', target)"
          >{{ t('secrets.ci.remove.stop') }}</Button>
          <Button
            v-else
            :id="`ci-target-remove-${target.id}`"
            type="button"
            variant="outline"
            size="sm"
            class="max-sm:h-11"
            :aria-label="t('secrets.ci.remove.label', named(target))"
            :data-testid="`ci-target-remove-${target.id}`"
            @click="emit('remove', target)"
          >{{ t('secrets.ci.remove.action') }}</Button>
        </div>
      </li>
    </ul>
  </div>
</template>
