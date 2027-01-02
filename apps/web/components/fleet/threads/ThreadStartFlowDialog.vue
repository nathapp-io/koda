<script setup lang="ts">
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { useForm } from 'vee-validate'
import { computed, ref, watch } from 'vue'
import { flowStartRows } from '~/lib/fleet-flow-start'
import { buildFlowStartSchema, firstFlowStartIssue, FLOW_COST_CAP_MAX_USD, FLOW_COST_CAP_MIN_USD, FLOW_COST_CAP_STEP_USD } from '~/lib/fleet-flow-start-form'
import type { FlowStartRow, FlowStartFormValues } from '~/lib/fleet-flow-start-form'
import { defaultFlowRoles, tickHint } from '~/lib/fleet-flow-start-defaults'
import { toFlowStartBody } from '~/lib/fleet-flow-start-body'
import { threadTicketRefs } from '~/lib/fleet-ticket-links'
import { knownUiMockGap } from '~/lib/ui-mock-gap'
import { worktreeNeedsPublish } from '~/lib/thread-flow-bundle'

/**
 * One editable row. Dependencies hold a row id, never a feature name: a name is text the user
 * retypes, so renaming `a` to `b2` passes through `b` and a name-keyed rewrite would retarget every
 * later row that depends on `b`. Names are produced only when the form is serialized for submit.
 */
interface EditRow { id: number; feature: string; specPath: string; dependsOn: number[]; tickets: string[]; pendingTicket: string }

const props = defineProps<{ open: boolean; slug: string; thread: import('~/lib/thread-types').ThreadDetailDto; viewerId: string }>()
const emit = defineEmits<{ (event: 'update:open', value: boolean): void; (event: 'submit', body: unknown): void }>()
const { t } = useI18n()
const COST_CAP_MIN = FLOW_COST_CAP_MIN_USD
const COST_CAP_MAX = FLOW_COST_CAP_MAX_USD
const COST_CAP_STEP = FLOW_COST_CAP_STEP_USD
const schema = buildFlowStartSchema(t)
const { setFieldValue, values } = useForm<FlowStartFormValues>({
  validationSchema: toTypedSchema(schema),
  initialValues: { features: [] as FlowStartRow[], roles: { reviewer: '', supervisor: '' }, costCapUsd: 5 },
})
const rows = ref<EditRow[]>([])
let nextRowId = 1
const error = ref('')
const hint = computed(() => tickHint(props.thread.preApproval, Number(values.costCapUsd), {
  userId: props.viewerId,
  isThreadCreator: props.thread.createdById === props.viewerId,
}))
/** mock-flow-checks: of the one worktree a REPO thread starts from. Asked, never a gate. */
const mockGap = computed(() => knownUiMockGap(props.thread.worktrees?.[0]?.uiMockGap))
/**
 * #765: committed mocks the published spec does not name. Said, never a gate: the submit control stays as it is.
 * Not said while the worktree has something to publish: a newer draft may already name them.
 */
const unnamedMocks = computed(() => {
  const worktree = props.thread.worktrees?.[0]
  return !worktree || worktreeNeedsPublish(worktree) ? [] : worktree.mockRefsUnnamed ?? []
})
function resetRows(): void {
  const idByName = new Map<string, number>()
  rows.value = flowStartRows(props.thread).map((row, index) => {
    const id = nextRowId++
    const dependsOn = row.dependsOn
      .map(name => idByName.get(name))
      .filter((dep): dep is number => dep !== undefined)
    if (!idByName.has(row.feature)) idByName.set(row.feature, id)
    // #849: the thread's own ticket belongs to the feature of the thread's checkout, which is the first row.
    return { id, feature: row.feature, specPath: row.specPath, dependsOn, tickets: index === 0 ? threadTicketRefs(props.thread) : [], pendingTicket: '' }
  })
  const roles = defaultFlowRoles(props.thread)
  setFieldValue('features', serializeRows())
  setFieldValue('roles', roles)
  setFieldValue('costCapUsd', props.thread.preApproval ? Number(props.thread.preApproval.costCapUsd) : 5)
  error.value = ''
}
watch(() => props.open, open => { if (open) resetRows() }, { immediate: true })
/** Rows as the schema and the API see them: names, in row order, dependencies naming earlier rows. */
function serializeRows(): FlowStartRow[] {
  const indexById = new Map(rows.value.map((row, index) => [row.id, index]))
  return rows.value.map((row, index) => {
    const dependsOn: string[] = []
    for (const id of row.dependsOn) {
      const at = indexById.get(id)
      if (at === undefined || at >= index) continue
      dependsOn.push(rows.value[at]?.feature ?? '')
    }
    return { feature: row.feature, specPath: row.specPath, dependsOn, tickets: [...row.tickets] }
  })
}
function toggleDependency(index: number, id: number, checked: boolean): void {
  const row = rows.value[index]
  if (!row) return
  row.dependsOn = checked ? [...row.dependsOn, id] : row.dependsOn.filter(dep => dep !== id)
}
function removeRow(index: number): void {
  const [removed] = rows.value.splice(index, 1)
  if (!removed) return
  for (const row of rows.value) row.dependsOn = row.dependsOn.filter(dep => dep !== removed.id)
}
function syncRows(): void { setFieldValue('features', serializeRows()) }
watch(rows, syncRows, { deep: true })
function changed(): void { error.value = '' }
function submit(): void {
  // A typed reference that was never added would be dropped without a word.
  if (rows.value.some(row => row.pendingTicket !== '')) { error.value = t('fleet.flows.start.ticketPending'); return }
  const result = schema.safeParse({ features: serializeRows(), roles: values.roles, costCapUsd: values.costCapUsd })
  if (!result.success) { error.value = firstFlowStartIssue(result.error.issues)?.message ?? ''; return }
  error.value = ''
  emit('submit', toFlowStartBody(result.data, mockGap.value !== null))
}
function addRow(): void { rows.value.push({ id: nextRowId++, feature: '', specPath: '', dependsOn: [], tickets: [], pendingTicket: '' }) }
</script>
<template>
  <Dialog :open="props.open" @update:open="emit('update:open', $event)">
    <DialogContent v-if="props.open" data-testid="flow-start-dialog" class="max-h-[85vh] w-[calc(100%-2rem)] overflow-y-auto">
      <DialogHeader><DialogTitle>{{ t('fleet.flows.start.title') }}</DialogTitle></DialogHeader>
      <form data-testid="flow-start-form" class="space-y-4" @submit.prevent="submit">
      <div v-for="(row, index) in rows" :key="row.id" data-testid="flow-start-row" class="space-y-3 rounded-md border border-border p-3">
        <div class="space-y-1"><Label :for="`flow-start-feature-${index}`">{{ t('fleet.flows.start.feature') }}</Label><input :id="`flow-start-feature-${index}`" :value="row.feature" data-testid="flow-start-feature" class="h-9 w-full rounded-md border border-input bg-background px-3 text-sm" @input="row.feature = ($event.target as HTMLInputElement).value; changed()"></div>
        <div class="space-y-1"><Label :for="`flow-start-spec-path-${index}`">{{ t('fleet.flows.start.specPath') }}</Label><input :id="`flow-start-spec-path-${index}`" :value="row.specPath" data-testid="flow-start-spec-path" class="h-9 w-full rounded-md border border-input bg-background px-3 text-sm" @input="row.specPath = ($event.target as HTMLInputElement).value; changed()"></div>
        <div v-if="index > 0" data-testid="flow-start-dependency-row" :data-feature="row.feature" class="space-y-2">
          <label v-for="earlier in rows.slice(0, index)" :key="earlier.id" class="flex items-center gap-2 text-sm">
            <input type="checkbox" data-testid="flow-start-dependency" :value="earlier.feature" :checked="row.dependsOn.includes(earlier.id)" @change="toggleDependency(index, earlier.id, ($event.target as HTMLInputElement).checked); changed()">
            <span>{{ earlier.feature }}</span>
          </label>
        </div>
        <div class="space-y-1">
          <p class="text-sm font-medium">{{ t('fleet.flows.start.tickets') }}</p>
          <FleetTicketPicker :slug="props.slug" :model-value="row.tickets" :test-id="`flow-start-tickets-${index}`" @update:model-value="row.tickets = $event; changed()" @update:pending="row.pendingTicket = $event; changed()" />
          <p class="text-xs text-muted-foreground">{{ t('fleet.flows.start.ticketsHint') }}</p>
        </div>
        <Button type="button" data-testid="flow-start-remove-row" @click="removeRow(index); changed()">{{ t('fleet.flows.start.removeRow') }}</Button>
      </div>
      <div class="space-y-1"><Label for="flow-start-reviewer">{{ t('fleet.flows.start.reviewer') }}</Label><Input id="flow-start-reviewer" :value="values.roles.reviewer" data-testid="flow-start-reviewer" @input="setFieldValue('roles.reviewer', ($event.target as HTMLInputElement).value); changed()" /></div>
      <div class="space-y-1"><Label for="flow-start-supervisor">{{ t('fleet.flows.start.supervisor') }}</Label><Input id="flow-start-supervisor" :value="values.roles.supervisor" data-testid="flow-start-supervisor" @input="setFieldValue('roles.supervisor', ($event.target as HTMLInputElement).value); changed()" /></div>
      <div class="space-y-1"><Label for="flow-start-cost-cap">{{ t('fleet.flows.start.costCap') }}</Label><Input id="flow-start-cost-cap" type="number" :min="COST_CAP_MIN" :max="COST_CAP_MAX" :step="COST_CAP_STEP" :value="values.costCapUsd" data-testid="flow-start-cost-cap" @input="setFieldValue('costCapUsd', ($event.target as HTMLInputElement).value); changed()" /></div>
      <p data-testid="flow-start-tick-hint" class="text-sm text-muted-foreground">{{ t(`fleet.flows.start.tick.${hint}`) }}</p>
      <p v-if="error" role="alert" class="text-sm text-status-rejected">{{ error }}</p>
      <div v-if="mockGap" role="status" class="space-y-1 text-sm">
        <p data-testid="flow-start-mock-gap">{{ t(`fleet.threads.bar.mockGap.${mockGap}`) }}</p>
        <p class="text-muted-foreground">{{ t('fleet.threads.bar.mockGap.hint') }}</p>
      </div>
      <div v-if="unnamedMocks.length > 0" role="status" class="space-y-1 text-sm" data-testid="flow-start-mock-unnamed">
        <p>{{ t('fleet.threads.bar.mockUnnamed.notice') }}</p>
        <ul class="space-y-1">
          <li v-for="path in unnamedMocks" :key="path" data-testid="flow-start-mock-unnamed-path" class="break-all font-mono text-xs">{{ path }}</li>
        </ul>
        <p class="text-muted-foreground">{{ t('fleet.threads.bar.mockUnnamed.hint') }}</p>
      </div>
      <Button type="submit" data-testid="flow-start-submit">{{ t(mockGap ? 'fleet.threads.bar.mockGap.startAnyway' : 'fleet.flows.start.submit') }}</Button>
      <Button type="button" data-testid="flow-start-add-row" @click="addRow(); changed()">{{ t('fleet.flows.start.addRow') }}</Button>
      </form>
    </DialogContent>
  </Dialog>
</template>
