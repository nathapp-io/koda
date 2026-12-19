<script setup lang="ts">
import { KeyRound } from 'lucide-vue-next'
import { ApiError, extractApiError } from '~/composables/useApi'
import { FLEET_LIST_SIZE } from '~/lib/fleet-types'
import type { FleetRunner } from '~/lib/fleet-types'
import { formatRunnerDisk, isRunnerDiskWarning } from '~/lib/runner-disk'

definePageMeta({ layout: 'default' })

/** S1 spec §1: the Runners page is not project-scoped, so it polls instead of using SSE. */
const POLL_MS = 15_000

const { t } = useI18n()
const toast = useAppToast()
const { confirm } = useConfirm()
const { runners, hasMore, pending, load, apply, update, remove } = useFleetRunners()

const adminOnly = ref(false)
const stale = ref(false)
const now = ref(new Date())
const enrollOpen = ref(false)
const editOpen = ref(false)
const editing = ref<FleetRunner | null>(null)

// ApiError.code is the envelope `ret`: a 403 arrives as ret 40003 (see pages/admin/users.vue).
function isForbidden(err: unknown): boolean {
  return err instanceof ApiError && (err.code === 40003 || err.code === 403)
}

async function refresh(): Promise<void> {
  try {
    await load()
    stale.value = false
  } catch (err: unknown) {
    if (isForbidden(err)) {
      adminOnly.value = true
      polling.stop()
      return
    }
    // The first load reports; a failed poll keeps the last rows and marks them stale.
    if (runners.value.length === 0) toast.error(extractApiError(err))
    stale.value = true
  } finally {
    now.value = new Date()
  }
}

// Declared after refresh, which it runs; refresh only reaches `polling` when it is called.
const polling = useVisiblePolling(refresh, POLL_MS)

async function setEnabled(runner: FleetRunner, enabled: boolean): Promise<void> {
  try {
    await update(runner.id, { enabled })
    toast.success(t(enabled ? 'fleet.runners.toast.enabled' : 'fleet.runners.toast.disabled'))
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}

function openEdit(runner: FleetRunner): void {
  editing.value = runner
  editOpen.value = true
}

async function confirmDelete(runner: FleetRunner): Promise<void> {
  if (!(await confirm({ title: t('fleet.runners.deleteConfirm', { name: runner.name }), body: t('fleet.runners.deleteConfirmBody'), confirmLabel: t('fleet.runners.actions.delete'), destructive: true }))) return
  try {
    await remove(runner.id)
    toast.success(t('fleet.runners.toast.deleted'))
  } catch (err: unknown) {
    toast.error(extractApiError(err))
  }
}

onMounted(() => {
  void polling.runNow()
  polling.start()
})
onBeforeUnmount(polling.stop)
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('fleet.runners.title')" :subtitle="t('fleet.runners.subtitle')">
      <template #actions>
        <NuxtLink
          to="/admin/fleet/model-access"
          class="mr-4 self-center text-sm text-link underline-offset-4 hover:underline"
          data-testid="fleet-runners-credentials-link"
        >{{ t('fleet.runners.actions.credentials') }}</NuxtLink>
        <Button :disabled="adminOnly" @click="enrollOpen = true">
          <KeyRound class="mr-2 h-4 w-4" />{{ t('fleet.runners.actions.enroll') }}
        </Button>
      </template>
    </PageHeader>

    <p v-if="adminOnly" class="text-sm text-muted-foreground">{{ t('fleet.common.adminOnly') }}</p>

    <template v-else>
      <p v-if="stale" class="text-sm text-muted-foreground">{{ t('fleet.common.stale') }}</p>
      <LoadingState v-if="pending && runners.length === 0" />
      <EmptyState v-else-if="runners.length === 0" :message="t('fleet.runners.empty')" />
      <Table v-else>
        <TableHeader>
          <TableRow>
            <TableHead>{{ t('fleet.runners.table.name') }}</TableHead>
            <TableHead>{{ t('fleet.runners.table.status') }}</TableHead>
            <TableHead>{{ t('fleet.runners.table.labels') }}</TableHead>
            <TableHead>{{ t('fleet.runners.table.capacity') }}</TableHead>
            <!-- worktree-cleanup US-009: the disk totals the runner last reported (threads plus workspace clones). -->
            <TableHead>{{ t('fleet.runners.table.disk') }}</TableHead>
            <TableHead>{{ t('fleet.runners.table.capabilities') }}</TableHead>
            <TableHead>{{ t('fleet.runners.table.lastSeen') }}</TableHead>
            <TableHead>{{ t('fleet.runners.table.boot') }}</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow v-for="runner in runners" :key="runner.id" :data-testid="`fleet-runner-${runner.name}`">
            <TableCell>
              <div class="font-medium">{{ runner.name }}</div>
              <div class="text-xs text-muted-foreground">{{ runner.os }}/{{ runner.arch }} · {{ t('fleet.runners.table.version') }} {{ runner.daemonVersion }}</div>
            </TableCell>
            <TableCell class="space-x-1">
              <Badge :variant="runner.online ? 'secondary' : 'outline'">{{ runner.online ? t('fleet.common.online') : t('fleet.common.offline') }}</Badge>
              <Badge v-if="!runner.enabled" variant="destructive">{{ t('fleet.common.disabled') }}</Badge>
            </TableCell>
            <TableCell>
              <div class="flex flex-wrap gap-1">
                <Badge v-for="label in runner.labels" :key="label" variant="outline" class="max-w-[10rem] truncate whitespace-nowrap" :title="label">{{ label }}</Badge>
              </div>
            </TableCell>
            <TableCell>{{ runner.capacity }}</TableCell>
            <!-- worktree-cleanup US-009: one GiB figure (threads plus workspace clones), a dash before the first report. -->
            <!-- #702 W-L6: the warning carries text (title + screen-reader text), not only its colour. -->
            <TableCell :class="isRunnerDiskWarning(runner.diskUsage) ? 'whitespace-nowrap font-medium text-status-review' : 'whitespace-nowrap'" :title="isRunnerDiskWarning(runner.diskUsage) ? t('fleet.runners.table.diskHigh') : undefined" data-testid="fleet-runner-disk"><span data-testid="fleet-runner-disk-value">{{ formatRunnerDisk(runner.diskUsage) }}</span><span v-if="isRunnerDiskWarning(runner.diskUsage)" class="sr-only" data-testid="fleet-runner-disk-high">{{ t('fleet.runners.table.diskHigh') }}</span></TableCell>
            <TableCell><FleetRunnerCapabilityChips :capabilities="runner.capabilities" :now="now" /></TableCell>
            <TableCell><FleetAge :iso="runner.lastSeenAt" :now="now" mode="ago" /></TableCell>
            <TableCell>
              <FleetAge v-if="runner.online" :iso="runner.bootedAt" :now="now" mode="duration" />
              <span v-else class="text-muted-foreground">—</span>
            </TableCell>
            <TableCell class="space-x-1 whitespace-nowrap text-right">
              <Button size="sm" variant="outline" @click="setEnabled(runner, !runner.enabled)">
                {{ runner.enabled ? t('fleet.runners.actions.disable') : t('fleet.runners.actions.enable') }}
              </Button>
              <Button size="sm" variant="outline" @click="openEdit(runner)">{{ t('fleet.runners.actions.edit') }}</Button>
              <!-- R3-38: a quiet danger control; the confirm dialog is what guards the delete. -->
              <Button size="sm" variant="ghost" class="text-status-rejected hover:text-status-rejected" @click="confirmDelete(runner)">{{ t('fleet.runners.actions.delete') }}</Button>
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>
      <p v-if="hasMore" class="text-sm text-muted-foreground">{{ t('fleet.common.more', { n: FLEET_LIST_SIZE }) }}</p>
    </template>

    <FleetEnrollmentTokenDialog v-model:open="enrollOpen" />
    <FleetRunnerEditDialog v-if="editing" v-model:open="editOpen" :runner="editing" @saved="apply" />
  </div>
</template>
