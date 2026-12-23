<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { MoreHorizontal } from 'lucide-vue-next'
import { onlyMocksUnpublished } from '~/lib/thread-spec-panel'
import type { SessionLabel, ThreadWorktreeDto } from '~/lib/thread-types'

/**
 * Fleet S5a §4.62 (US-007): the thread's session controls — End session for the creator
 * of a live session, Raise cap for the creator (a dialog validating the cap rule
 * 0.0001..10000 with at most four decimals), and Archive for the creator or a project
 * manager (a confirm dialog; hidden once archived).
 *
 * Contract: props `isCreator`, `canManage`, `sessionLabel: SessionLabel` and
 * `archived: boolean`; emits `endSession`, `raiseCap(value: number)` and `archive`.
 * A viewer who is neither creator nor project manager sees none of the three.
 *
 * worktree-cleanup US-009: the archive dialog lists the thread's unpublished worktrees (the server's own
 * `unpublished` verdict — this component does not re-derive it) and asks for an explicit "Archive anyway"
 * confirmation, which is what sends `force: true`. A thread with none keeps the ordinary confirmation.
 */
const props = withDefaults(defineProps<{
  isCreator: boolean
  canManage: boolean
  sessionLabel: SessionLabel
  archived: boolean
  maxCostUsd: string
  /**
   * The thread's worktrees, for the archive dialog's list of unpublished work. Optional and defaulting to none, so a
   * caller without worktrees (the WORKSPACE thread page) keeps the ordinary confirmation.
   */
  worktrees?: ThreadWorktreeDto[]
  /**
   * worktree-cleanup US-009: bumped by the page when the archive route refused with 409 `threads.archiveUnpublished`
   * — the dialog then opens again over the freshly reloaded detail, now naming the unpublished worktrees.
   */
  archiveReopen?: number
  variant?: 'row' | 'menu'
  canMove?: boolean
}>(), {
  variant: 'row',
  canMove: false,
})
const emit = defineEmits<{
  (event: 'endSession'): void
  (event: 'raiseCap', value: number): void
  (event: 'move'): void
  /** `force` is true only for the "Archive anyway" confirmation of unpublished work. */
  (event: 'archive', payload: { force: boolean }): void
}>()
const { t } = useI18n()

const capOpen = ref(false)
const capValue = ref('')
const archiveOpen = ref(false)

const showEnd = computed(() => props.isCreator && props.sessionLabel === 'live')
const showRaise = computed(() => props.isCreator && !props.archived)
const showArchive = computed(() => !props.archived && (props.isCreator || props.canManage))
const showMenu = computed(() => props.variant === 'menu' && (showRaise.value || showArchive.value || props.canMove))
/** The worktrees with work the owner has not published, as the API answers them; spec-only ones count too. */
const unpublishedWorktrees = computed(() => (props.worktrees ?? []).filter(worktree => worktree.unpublished === true))

/**
 * Review W-L2: true once the archive route refused with unpublished work. The reopened dialog then offers "Archive
 * anyway" even when the page could not re-read the worktrees, so the person is not sent back into the same refusal.
 */
const refusedUnpublished = ref(false)
const forceArchive = computed(() => unpublishedWorktrees.value.length > 0 || refusedUnpublished.value)

watch(() => props.archiveReopen ?? 0, (token) => {
  if (token > 0) {
    refusedUnpublished.value = true
    archiveOpen.value = true
  }
})

function onCapInput(event: Event): void {
  capValue.value = (event.target as HTMLInputElement).value
}

function openCap(): void {
  capValue.value = props.maxCostUsd
  capOpen.value = true
}

defineExpose({ openCap })

function closeCap(): void {
  capOpen.value = false
}

function openArchive(): void {
  archiveOpen.value = true
}

function closeArchive(): void {
  setArchiveOpen(false)
}

function setCapOpen(value: boolean): void {
  capOpen.value = value
}

function setArchiveOpen(value: boolean): void {
  archiveOpen.value = value
  if (!value) refusedUnpublished.value = false
}

function confirmCap(): void {
  const value = Number(capValue.value)
  const valid = Number.isFinite(value)
    && value >= 0.0001 && value <= 10_000
    && Math.abs(value * 10_000 - Math.round(value * 10_000)) < 1e-6
  if (!valid) return
  emit('raiseCap', value)
  capOpen.value = false
}

function confirmArchive(): void {
  emit('archive', { force: forceArchive.value })
  setArchiveOpen(false)
}
</script>

<template>
  <div class="flex flex-wrap items-center gap-2" data-testid="thread-controls">
    <DropdownMenu v-if="variant === 'menu' && showMenu">
      <DropdownMenuTrigger as-child>
        <Button type="button" variant="ghost" size="icon" data-testid="thread-more" :aria-label="t('fleet.threads.header.more')">
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem v-if="showRaise" data-testid="thread-raise-cap" @click="openCap">
          {{ t('fleet.threads.controls.raiseCap') }}
        </DropdownMenuItem>
        <DropdownMenuItem v-if="canMove" data-testid="thread-move" @click="emit('move')">
          {{ t('fleet.threads.header.move') }}
        </DropdownMenuItem>
        <DropdownMenuItem v-if="showArchive" data-testid="thread-archive" @click="openArchive">
          {{ t('fleet.threads.controls.archive') }}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <template v-if="variant === 'row'">
      <Button
        v-if="showEnd"
        type="button"
        variant="outline"
        data-testid="thread-end-session"
        @click="emit('endSession')"
      >{{ t('fleet.threads.controls.endSession') }}</Button>
      <Button
        v-if="showRaise"
        type="button"
        variant="outline"
        data-testid="thread-raise-cap"
        @click="openCap"
      >{{ t('fleet.threads.controls.raiseCap') }}</Button>
      <Button
        v-if="showArchive"
        type="button"
        variant="outline"
        data-testid="thread-archive"
        @click="openArchive"
      >{{ t('fleet.threads.controls.archive') }}</Button>
    </template>

    <Dialog :open="capOpen" @update:open="setCapOpen">
      <DialogContent v-if="capOpen" class="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>{{ t('fleet.threads.controls.raiseCapTitle') }}</DialogTitle>
        </DialogHeader>
        <div class="space-y-3">
          <Label :for="'thread-cap-input'">{{ t('fleet.threads.controls.capLabel') }}</Label>
          <Input
            id="thread-cap-input"
            :model-value="capValue"
            type="number"
            min="0.0001"
            max="10000"
            step="0.0001"
            data-testid="thread-cap-input"
            @input="onCapInput"
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" @click="closeCap">{{ t('common.cancel') }}</Button>
          <Button type="button" data-testid="thread-cap-confirm" @click="confirmCap">{{ t('fleet.threads.controls.confirm') }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog :open="archiveOpen" @update:open="setArchiveOpen">
      <DialogContent v-if="archiveOpen" class="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>{{ t('fleet.threads.controls.archiveTitle') }}</DialogTitle>
        </DialogHeader>
        <p class="text-sm text-muted-foreground">{{ t('fleet.threads.controls.archiveBody') }}</p>
        <!-- worktree-cleanup US-009: the repository name and its unpublished file count are interpolated text. -->
        <div v-if="forceArchive" class="space-y-2" data-testid="thread-archive-unpublished">
          <p class="text-sm font-medium">{{ t('fleet.threads.controls.archiveUnpublishedHead') }}</p>
          <ul v-if="unpublishedWorktrees.length" class="space-y-1 text-sm text-muted-foreground">
            <li v-for="worktree in unpublishedWorktrees" :key="worktree.id" data-testid="thread-archive-unpublished-worktree">
              <span class="font-medium text-foreground">{{ worktree.repo ?? worktree.repoId }}</span>
              <span class="ms-2">{{ onlyMocksUnpublished(worktree) ? t('fleet.threads.controls.unpublishedMock') : t('fleet.threads.controls.unpublishedFiles', { count: worktree.writtenPaths.length }) }}</span>
            </li>
          </ul>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" @click="closeArchive">{{ t('common.cancel') }}</Button>
          <Button type="button" data-testid="thread-archive-confirm" @click="confirmArchive">{{ forceArchive ? t('fleet.threads.controls.archiveAnyway') : t('fleet.threads.controls.confirm') }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>