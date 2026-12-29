<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue'
import { useFleetOperator } from '~/composables/useFleetOperator'

definePageMeta({ layout: 'default' })

/** US-006: what koda's own checks found, across every project (global admins; others see the 403 note). */
const { t } = useI18n()
const {
  data, findings, findingState, projectId, page, forbidden, stale, now,
  start, stop, setFindingState, setProjectId, setPage,
} = useFleetOperator()

/** The secret store subject links to the admin secrets page, which needs its own permission. */
const { permissions } = useGlobalPermissions()
const canReadSecrets = computed(() => permissions.value.has('fleet.secret.read'))

const projectOptions = computed(() => [
  { value: '', label: t('fleet.operator.findings.allProjects') },
  ...(data.value?.projects ?? []).map((project) => ({ value: project.id, label: project.slug })),
])

onMounted(start)
onBeforeUnmount(stop)
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('fleet.operator.title')" :subtitle="t('fleet.operator.subtitle')" />
    <p v-if="forbidden" class="text-sm text-muted-foreground" data-testid="fleet-operator-forbidden">{{ t('fleet.common.adminOnly') }}</p>
    <template v-else>
      <p v-if="stale" role="status" class="text-sm text-status-review" data-testid="fleet-operator-stale">{{ t('fleet.operator.stale') }}</p>

      <section class="space-y-3" data-testid="fleet-operator-findings">
        <h2 class="text-sm font-semibold">{{ t('fleet.operator.findings.title') }}</h2>
        <div class="flex flex-wrap items-end gap-4">
          <div class="flex items-center gap-2" role="group" :aria-label="t('fleet.operator.findings.stateLabel')">
            <Button
              :variant="findingState === 'open' ? 'secondary' : 'ghost'"
              :aria-pressed="findingState === 'open'"
              data-testid="fleet-operator-findings-open"
              @click="setFindingState('open')"
            >{{ t('fleet.operator.findings.open') }}</Button>
            <Button
              :variant="findingState === 'closed' ? 'secondary' : 'ghost'"
              :aria-pressed="findingState === 'closed'"
              data-testid="fleet-operator-findings-closed"
              @click="setFindingState('closed')"
            >{{ t('fleet.operator.findings.closed') }}</Button>
          </div>
          <label class="flex flex-col gap-1 text-xs text-muted-foreground">
            {{ t('fleet.operator.findings.project') }}
            <FleetNativeSelect
              :model-value="projectId ?? ''"
              :options="projectOptions"
              testid="fleet-operator-project"
              @update:model-value="setProjectId($event === '' ? null : $event)"
            />
          </label>
        </div>

        <FleetOperatorFindingList
          v-if="findings !== null"
          :findings="findings.records"
          :state="findingState"
          :now="now"
          :has-prev="findings.hasPrev"
          :has-next="findings.hasNext"
          :can-read-secrets="canReadSecrets"
          @newer="setPage(page - 1)"
          @older="setPage(page + 1)"
        />
      </section>
    </template>
  </div>
</template>
