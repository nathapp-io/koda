<script setup lang="ts">
import { MoreHorizontal } from 'lucide-vue-next'
import { computed, nextTick, ref, useId, watch } from 'vue'
import MockOptionRow from '~/components/fleet/mocks/MockOptionRow.vue'
import MockTargetsDialog from '~/components/fleet/mocks/MockTargetsDialog.vue'
import { useMockManage } from '~/composables/useMockManage'
import type { MockTargetRepo } from '~/composables/useMockRights'
import type { MockApi } from '~/lib/mock-api'
import type { MockDto } from '~/lib/mock-types'

/**
 * Rename, target repositories, archive or restore, and delete. The title is untrusted text and is interpolated only.
 *
 * On a phone the menu is a sheet, which also holds what the page has no room for: the default slot, above the choices.
 * Its `choose` runs an action once the sheet has closed.
 */
const props = defineProps<{
  api: MockApi
  mock: MockDto
  canManage: boolean
  phone?: boolean
  /** The comments and replies of the mock; null while they have not loaded. */
  commentCount: number | null
  /** The repositories of the thread's live worktrees. */
  repos: MockTargetRepo[]
  /** How many repositories the thread no longer has open; they still count in where a mock is published. */
  closedRepos?: number
  /** The mock may have changed: the page reads it again. */
  reload: () => unknown
  /** The mock was deleted here. Not an event: the live read can take this menu off the page first. */
  deleted?: () => void
  /** The repository list may be out of date: the page reads the thread again. */
  reloadRepos?: () => unknown
}>()

/** The API's limit on a mock's title. */
const TITLE_MAX = '120'

const { t } = useI18n()
const { confirm } = useConfirm()
const { busy, error, rename, setTargets, archive, restore, remove } =
  useMockManage(props.api, props.mock.id, () => props.reload(), () => props.reloadRepos?.())

const archived = computed(() => props.mock.status === 'ARCHIVED')
const inputId = useId()
const renaming = ref(false)
const title = ref('')

const openRename = (): void => {
  error.value = null
  title.value = props.mock.title
  renaming.value = true
}

const setRenaming = (open: boolean): void => {
  renaming.value = open
  if (!open) error.value = null
}

const onRename = async (): Promise<void> => {
  if (!title.value.trim()) return
  if (await rename(title.value)) renaming.value = false
}

type FocusableRef = { $el?: { focus?: () => void } } | null
const menuButton = ref<FocusableRef>(null)
const focusMenuButton = (): void => menuButton.value?.$el?.focus?.()

let chosen: (() => unknown) | null = null
const choose = (action: () => unknown): void => { chosen = action }

/**
 * A choice runs once the menu has closed, with focus back on its button. A dialog opened before that is dismissed
 * when the closing menu hands the focus back.
 */
const onMenuClosed = (event: Event): void => {
  const action = chosen
  chosen = null
  if (!action) return
  event.preventDefault()
  focusMenuButton()
  void action()
}

const sheet = ref(false)
watch(() => props.phone, () => { sheet.value = false })
const chooseInSheet = (action: () => unknown): void => {
  choose(action)
  sheet.value = false
}
/** The sheet has no trigger the library knows of, so focus goes back by hand with or without a choice. */
const onSheetClosed = (event: Event): void => {
  if (chosen) return onMenuClosed(event)
  event.preventDefault()
  focusMenuButton()
}

/** The button is disabled while the change runs, which drops its focus. */
const changeStatus = async (change: () => Promise<unknown>): Promise<void> => {
  await change()
  await nextTick()
  focusMenuButton()
}

const aiming = ref(false)
/**
 * With one repository and none closed there is nothing to choose between. A closed repository changes that: the mock
 * may have been for it, and then goes to the open one only when a person aims it there.
 */
const canAim = computed(() => props.api.features.targets && !archived.value
  && (props.repos.length > 1 || (props.repos.length === 1 && (props.closedRepos ?? 0) > 0)))

const openTargets = (): void => {
  error.value = null
  aiming.value = true
}

/** The dialog has no trigger of its own, so focus is put back on the menu button by hand. */
const closeTargets = async (): Promise<void> => {
  aiming.value = false
  error.value = null
  await nextTick()
  focusMenuButton()
}

/** A live read can take the choice away under an open dialog. The refusal stays for the line beside the menu. */
watch(() => props.canManage && canAim.value, async (offered) => {
  if (offered || !aiming.value) return
  aiming.value = false
  await nextTick()
  focusMenuButton()
})

const onSaveTargets = async (repoIds: string[]): Promise<void> => {
  if (await setTargets(repoIds)) return closeTargets()
  if (aiming.value) return
  // Closed by the refusal's own read, while the menu button was still disabled.
  await nextTick()
  focusMenuButton()
}

const count = (key: 'versions' | 'comments', n: number): string =>
  t(`fleet.mocks.manage.${key}${n === 1 ? 'One' : 'Many'}`, { n })

const onDelete = async (): Promise<void> => {
  const named = { title: props.mock.title, versions: count('versions', props.mock.versions.length) }
  const confirmed = await confirm({
    title: t('fleet.mocks.manage.deleteTitle'),
    body: props.commentCount === null
      ? t('fleet.mocks.manage.deleteBody', named)
      : t('fleet.mocks.manage.deleteBodyWithComments', { ...named, comments: count('comments', props.commentCount) }),
    confirmLabel: t('fleet.mocks.manage.delete'),
    destructive: true,
  })
  // Left from here, not by an event: the live read of a deleted mock can take this menu off the page first.
  if (!confirmed) return
  if (await remove()) {
    props.deleted?.()
    // Where there is no list of mocks, the thread is where it was made.
    await navigateTo(props.api.listLink ?? props.api.threadLink)
    return
  }
  // Refused: the button was disabled while the delete ran, which drops its focus.
  await nextTick()
  focusMenuButton()
}
</script>

<template>
  <div v-if="props.canManage || props.phone" class="flex flex-wrap items-center gap-2" data-testid="mock-manage">
    <template v-if="props.phone">
      <Button
        ref="menuButton"
        type="button"
        variant="outline"
        size="icon"
        class="h-11 w-11"
        data-testid="mock-manage-menu"
        aria-haspopup="dialog"
        :aria-expanded="sheet"
        :aria-label="t('fleet.mocks.manage.options')"
        :disabled="busy"
        @click="sheet = true"
      >
        <MoreHorizontal class="h-4 w-4" />
      </Button>
      <Dialog :open="sheet" @update:open="(open: boolean) => (sheet = open)">
        <DialogContent
          data-testid="mock-options"
          class="bottom-0 left-0 top-auto max-h-[85dvh] max-w-none translate-x-0 translate-y-0 gap-0 rounded-t-xl border-x-0 border-b-0 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] data-[state=closed]:slide-out-to-bottom data-[state=closed]:slide-out-to-left-0 data-[state=open]:slide-in-from-bottom data-[state=open]:slide-in-from-left-0"
          @close-auto-focus="onSheetClosed"
        >
          <DialogHeader class="flex-row items-center justify-between space-y-0 pb-3 text-left">
            <DialogTitle>{{ t('fleet.mocks.manage.options') }}</DialogTitle>
            <Button type="button" variant="outline" class="h-11" data-testid="mock-options-close" @click="sheet = false">{{ t('common.close') }}</Button>
          </DialogHeader>
          <slot :choose="chooseInSheet" />
          <template v-if="props.canManage">
            <MockOptionRow v-if="!archived" data-testid="mock-rename" @click="chooseInSheet(openRename)">{{ t('fleet.mocks.manage.rename') }}</MockOptionRow>
            <MockOptionRow v-if="canAim" data-testid="mock-targets" @click="chooseInSheet(openTargets)">{{ t('fleet.mocks.targets.menu') }}</MockOptionRow>
            <MockOptionRow v-if="!archived" data-testid="mock-archive" @click="chooseInSheet(() => changeStatus(archive))">{{ t('fleet.mocks.manage.archive') }}</MockOptionRow>
            <MockOptionRow v-if="archived" data-testid="mock-restore" @click="chooseInSheet(() => changeStatus(restore))">{{ t('fleet.mocks.manage.restore') }}</MockOptionRow>
            <MockOptionRow destructive data-testid="mock-delete" @click="chooseInSheet(onDelete)">{{ t('fleet.mocks.manage.delete') }}</MockOptionRow>
          </template>
        </DialogContent>
      </Dialog>
    </template>
    <DropdownMenu v-else>
      <DropdownMenuTrigger as-child>
        <Button ref="menuButton" type="button" variant="outline" size="sm" data-testid="mock-manage-menu" :disabled="busy">
          {{ t('fleet.mocks.manage.menu') }}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" @close-auto-focus="onMenuClosed">
        <DropdownMenuItem v-if="!archived" data-testid="mock-rename" @select="choose(openRename)">
          {{ t('fleet.mocks.manage.rename') }}
        </DropdownMenuItem>
        <DropdownMenuItem v-if="canAim" data-testid="mock-targets" @select="choose(openTargets)">
          {{ t('fleet.mocks.targets.menu') }}
        </DropdownMenuItem>
        <DropdownMenuItem v-if="!archived" data-testid="mock-archive" @select="choose(() => changeStatus(archive))">
          {{ t('fleet.mocks.manage.archive') }}
        </DropdownMenuItem>
        <DropdownMenuItem v-if="archived" data-testid="mock-restore" @select="choose(() => changeStatus(restore))">
          {{ t('fleet.mocks.manage.restore') }}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem data-testid="mock-delete" class="text-status-rejected focus:text-status-rejected" @select="choose(onDelete)">
          {{ t('fleet.mocks.manage.delete') }}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>

    <p v-if="error && !renaming && !aiming" role="alert" class="text-sm text-status-rejected" data-testid="mock-manage-error">{{ error }}</p>

    <Dialog :open="renaming" @update:open="setRenaming">
      <DialogContent v-if="renaming" class="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>{{ t('fleet.mocks.manage.renameTitle') }}</DialogTitle>
        </DialogHeader>
        <form class="space-y-3" data-testid="mock-rename-form" @submit.prevent="onRename">
          <Label :for="inputId">{{ t('fleet.mocks.manage.titleLabel') }}</Label>
          <Input
            :id="inputId"
            :model-value="title"
            :maxlength="TITLE_MAX"
            data-testid="mock-rename-input"
            @update:model-value="(value: string) => (title = value)"
          />
          <p v-if="error" role="alert" class="text-sm text-status-rejected" data-testid="mock-rename-error">{{ error }}</p>
          <DialogFooter>
            <Button type="button" variant="outline" data-testid="mock-rename-cancel" @click="setRenaming(false)">
              {{ t('common.cancel') }}
            </Button>
            <Button type="submit" data-testid="mock-rename-save" :disabled="busy || !title.trim()">
              {{ t('common.save') }}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>

    <MockTargetsDialog
      v-if="aiming"
      :repos="props.repos"
      :target-repo-ids="props.mock.targetRepoIds ?? []"
      :busy="busy"
      :error="error"
      @save="onSaveTargets"
      @cancel="closeTargets"
    />
  </div>
</template>
