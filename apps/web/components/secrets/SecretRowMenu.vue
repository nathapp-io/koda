<script setup lang="ts">
import { MoreHorizontal } from 'lucide-vue-next'
import { computed, ref } from 'vue'
import DropdownMenuRadioGroup from '~/components/ui/dropdown-menu/DropdownMenuRadioGroup.vue'
import DropdownMenuRadioItem from '~/components/ui/dropdown-menu/DropdownMenuRadioItem.vue'
import { totalCount } from '~/lib/ci-targets'
import { DELIVERY_KEYS, delivers, offeredDeliveries } from '~/lib/secrets'
import type { SecretRow } from '~/lib/secrets'

/** The actions of one secret, as far as the person's keys allow. It reports choices and writes nothing. */
const props = defineProps<{
  row: SecretRow
  repos: ReadonlyArray<{ id: string; label: string }>
  /** A project's secrets may move between the project and its repos. */
  movable: boolean
  canUpdate: boolean
  canDelete: boolean
}>()
const emit = defineEmits<{
  rotate: [row: SecretRow]
  toggle: [row: SecretRow]
  delivery: [row: SecretRow]
  /** Turn masking on, or change its hosts. */
  hosts: [row: SecretRow]
  unmask: [row: SecretRow]
  move: [row: SecretRow, repoId: string | null]
  remove: [row: SecretRow]
  targets: [row: SecretRow]
  sync: [row: SecretRow]
}>()

const { t } = useI18n()

/** The radio value for "no repo": radix forbids an empty item value. */
const PROJECT_CHOICE = 'project'

/**
 * Reading targets needs only the read permission, which anyone who sees the row holds. Targets outlive the
 * delivery while their removal is pending or failed, and a sync tries those again.
 */
const hasTargets = computed(() => totalCount(props.row.ciTargets) > 0)
const hasCi = computed(() => delivers(props.row, 'CI_SECRET') || hasTargets.value)
const canSync = computed(() => props.canUpdate && hasTargets.value)

const maskable = computed(() => offeredDeliveries(props.row.level).includes('MASKED_VARIABLE'))
const masked = computed(() => delivers(props.row, 'MASKED_VARIABLE'))
const maskKeys = DELIVERY_KEYS.MASKED_VARIABLE

/** The delivery this level switches in one step, with its words for the way the switch goes. */
const delivery = computed(() => {
  const offered = offeredDeliveries(props.row.level).find((other) => other !== 'MASKED_VARIABLE')
  if (!offered) return null
  const keys = DELIVERY_KEYS[offered]
  return delivers(props.row, offered)
    ? { label: keys.menuLabelOff, action: keys.actionOff }
    : { label: keys.menuLabelOn, action: keys.actionOn }
})

const triggerId = computed(() => `secret-actions-${props.row.id}`)
const place = computed(() => props.row.repoId ?? PROJECT_CHOICE)

/** The project, the repos on offer, and the row's own repo when they do not include it. */
const places = computed(() => {
  const own = props.row.repoId
  const unlisted = own !== null && !props.repos.some((repo) => repo.id === own) ? [{ id: own, label: own }] : []
  return [{ id: PROJECT_CHOICE, label: t('secrets.scopes.project') }, ...props.repos, ...unlisted]
})

type FocusableRef = { $el?: { focus?: () => void } } | null
const trigger = ref<FocusableRef>(null)

let chosen: (() => void) | null = null
const choose = (action: () => void): void => { chosen = action }

/**
 * A choice takes effect once the menu has closed, with focus back on its button. A dialog opened before that is
 * dismissed when the closing menu hands the focus back.
 */
function onMenuClosed(event: Event): void {
  const action = chosen
  chosen = null
  if (!action) return
  event.preventDefault()
  trigger.value?.$el?.focus?.()
  action()
}

function move(choice: string): void {
  const repoId = choice === PROJECT_CHOICE ? null : choice
  if (repoId !== props.row.repoId) choose(() => emit('move', props.row, repoId))
}
</script>

<template>
  <DropdownMenu v-if="canUpdate || canDelete || hasCi">
    <DropdownMenuTrigger as-child>
      <Button
        :id="triggerId"
        ref="trigger"
        type="button"
        variant="ghost"
        size="icon"
        class="h-8 w-8 max-sm:h-11 max-sm:w-11"
        :aria-label="t('secrets.actionLabels.menu', { name: row.name })"
        :data-testid="triggerId"
      >
        <MoreHorizontal class="h-4 w-4" />
      </Button>
    </DropdownMenuTrigger>
    <!-- The button keeps its own id, so the menu is pointed at it rather than at the one radix would give it. -->
    <DropdownMenuContent
      align="end"
      class="max-h-[var(--radix-dropdown-menu-content-available-height)] max-w-[calc(100vw-2rem)] overflow-y-auto"
      :aria-labelledby="triggerId"
      @close-auto-focus="onMenuClosed"
    >
      <template v-if="hasCi">
        <DropdownMenuItem :aria-label="t('secrets.ci.menu.targetsLabel', { name: row.name })" :data-testid="`secret-targets-${row.id}`" @select="choose(() => emit('targets', row))">
          {{ t('secrets.ci.menu.targets') }}
        </DropdownMenuItem>
        <DropdownMenuItem v-if="canSync" :aria-label="t('secrets.ci.menu.syncLabel', { name: row.name })" :data-testid="`secret-sync-${row.id}`" @select="choose(() => emit('sync', row))">
          {{ t('secrets.ci.menu.sync') }}
        </DropdownMenuItem>
        <DropdownMenuSeparator v-if="canUpdate || canDelete" />
      </template>
      <template v-if="canUpdate">
        <DropdownMenuItem :aria-label="t('secrets.actionLabels.rotate', { name: row.name })" :data-testid="`secret-rotate-${row.id}`" @select="choose(() => emit('rotate', row))">
          {{ t('secrets.actions.rotate') }}
        </DropdownMenuItem>
        <DropdownMenuItem :aria-label="row.disabled ? t('secrets.actionLabels.enable', { name: row.name }) : t('secrets.actionLabels.disable', { name: row.name })" :data-testid="`secret-toggle-${row.id}`" @select="choose(() => emit('toggle', row))">
          {{ row.disabled ? t('secrets.actions.enable') : t('secrets.actions.disable') }}
        </DropdownMenuItem>
        <DropdownMenuItem v-if="maskable && masked" :aria-label="t('secrets.masked.editLabel', { name: row.name })" :data-testid="`secret-hosts-${row.id}`" @select="choose(() => emit('hosts', row))">
          {{ t('secrets.masked.edit') }}
        </DropdownMenuItem>
        <DropdownMenuItem v-if="maskable" :aria-label="t(masked ? maskKeys.menuLabelOff : maskKeys.menuLabelOn, { name: row.name })" :data-testid="`secret-mask-${row.id}`" @select="choose(() => masked ? emit('unmask', row) : emit('hosts', row))">
          {{ t(masked ? maskKeys.actionOff : maskKeys.actionOn) }}
        </DropdownMenuItem>
        <DropdownMenuItem v-if="delivery" :aria-label="t(delivery.label, { name: row.name })" :data-testid="`secret-delivery-${row.id}`" @select="choose(() => emit('delivery', row))">
          {{ t(delivery.action) }}
        </DropdownMenuItem>
        <template v-if="movable">
          <DropdownMenuSeparator />
          <DropdownMenuLabel>{{ t('secrets.actions.move') }}</DropdownMenuLabel>
          <DropdownMenuRadioGroup :model-value="place" :aria-label="t('secrets.actionLabels.move', { name: row.name })" :data-testid="`secret-move-${row.id}`" @update:model-value="move">
            <DropdownMenuRadioItem v-for="choice in places" :key="choice.id" :value="choice.id" :data-testid="`secret-move-${row.id}-${choice.id}`">
              <span class="break-all">{{ choice.label }}</span>
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </template>
      </template>
      <template v-if="canDelete">
        <DropdownMenuSeparator v-if="canUpdate" />
        <DropdownMenuItem class="text-status-rejected focus:text-status-rejected" :aria-label="t('secrets.actionLabels.delete', { name: row.name })" :data-testid="`secret-delete-${row.id}`" @select="choose(() => emit('remove', row))">
          {{ t('secrets.actions.delete') }}
        </DropdownMenuItem>
      </template>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
