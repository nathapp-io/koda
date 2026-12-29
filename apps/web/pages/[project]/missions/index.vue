<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useFleetMissions } from '~/composables/useFleetMissions'
import { missionStateDotClass, missionStateKey, type MissionPage } from '~/lib/fleet-missions'
import { formatUsd } from '~/lib/fleet-jobs'
import { useLocalDates } from '~/lib/local-dates'

definePageMeta({ layout: 'default' })
const route = useRoute()
const slug = route.params.project as string
const i18n = useI18n()
const { t } = i18n
const dates = useLocalDates(i18n)
const toast = useAppToast()
const missions = useFleetMissions(slug)
const result = ref<MissionPage | null>(null)
const pending = ref(true)
const failed = ref(false)
const page = ref(1)
async function load(current: number): Promise<void> {
  pending.value = true
  try {
    result.value = await missions.list(current)
    page.value = current
    failed.value = false
  } catch (err: unknown) {
    result.value = null
    failed.value = true
    toast.error(extractApiError(err))
  } finally { pending.value = false }
}
onMounted(() => { void load(1) })
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('fleet.missions.list.title')" />
    <LoadingState v-if="pending && result === null" />
    <ErrorState v-else-if="failed" />
    <template v-else-if="result">
      <p v-if="result.records.length === 0" class="text-sm text-muted-foreground">{{ t('fleet.missions.list.empty') }}</p>
      <div v-else class="overflow-x-auto rounded-md border border-border">
        <table class="w-full text-left text-sm">
          <thead class="border-b border-border bg-muted/50 text-xs text-muted-foreground">
            <tr>
              <th class="px-3 py-2 text-left font-medium">{{ t('fleet.missions.list.state') }}</th>
              <th class="px-3 py-2 text-left font-medium">{{ t('fleet.missions.list.name') }}</th>
              <th class="px-3 py-2 text-left font-medium">{{ t('fleet.missions.list.repository') }}</th>
              <th class="px-3 py-2 text-left font-medium">{{ t('fleet.missions.list.spend') }}</th>
              <th class="px-3 py-2 text-left font-medium">{{ t('fleet.missions.list.openItems') }}</th>
              <th class="px-3 py-2 text-left font-medium">{{ t('fleet.missions.list.createdAt') }}</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-border">
            <!-- R3-28: the first link stretches over the row, so the whole row is one click target. -->
            <tr v-for="mission in result.records" :key="mission.id" data-testid="fleet-mission-row" class="relative hover:bg-muted/40">
              <td class="px-3 py-2">
                <NuxtLink :to="`/${slug}/missions/${mission.id}`" :aria-label="t('fleet.missions.list.rowLabel', { state: missionStateKey(mission.state) ? t(missionStateKey(mission.state)!) : mission.state, name: mission.name })" class="inline-flex min-h-11 items-center after:absolute after:inset-0 after:content-[''] sm:min-h-0">
                  <span class="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-border bg-card px-2 py-0.5 text-xs font-medium" data-testid="fleet-mission-state" :data-state="mission.state">
                    <span :class="['h-2 w-2 rounded-full', missionStateDotClass(mission.state)]" aria-hidden="true" />
                    {{ missionStateKey(mission.state) ? t(missionStateKey(mission.state)!) : mission.state }}
                  </span>
                </NuxtLink>
              </td>
              <td class="px-3 py-2">{{ mission.name }}</td>
              <td class="px-3 py-2">{{ mission.repository }}</td>
              <td class="whitespace-nowrap px-3 py-2 font-mono text-xs">{{ formatUsd(mission.spentUsd) }} / {{ formatUsd(mission.costCapUsd) }}</td>
              <td data-testid="fleet-mission-open-items" class="px-3 py-2">{{ mission.openItems > 0 ? mission.openItems : '' }}</td>
              <td class="whitespace-nowrap px-3 py-2 text-muted-foreground"><time :datetime="mission.createdAt">{{ dates.dateTime(mission.createdAt) }}</time></td>
            </tr>
          </tbody>
        </table>
      </div>
      <nav class="flex items-center justify-end gap-3" :aria-label="t('fleet.missions.list.pagination')">
        <button
          type="button"
          data-testid="missions-prev"
          class="rounded-md border border-border bg-card px-3 py-1.5 text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          :disabled="!result.hasPrev || pending"
          @click="load(page - 1)"
        >{{ t('fleet.missions.list.previous') }}</button>
        <span class="text-sm text-muted-foreground" aria-live="polite">{{ t('fleet.missions.list.page', { page: result.current }) }}</span>
        <button
          type="button"
          data-testid="missions-next"
          class="rounded-md border border-border bg-card px-3 py-1.5 text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          :disabled="!result.hasNext || pending"
          @click="load(page + 1)"
        >{{ t('fleet.missions.list.next') }}</button>
      </nav>
    </template>
  </div>
</template>
