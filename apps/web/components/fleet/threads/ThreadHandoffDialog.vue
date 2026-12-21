<script setup lang="ts">
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import { useForm } from 'vee-validate'
import { ref, watch } from 'vue'
import { buildThreadHandoffSchema, THREAD_HANDOFF_DEFAULTS, toThreadHandoffBody } from '~/lib/thread-handoff-form'
import { isLinkableTicket } from '~/lib/fleet-ticket-links'
import type { ThreadHandoffBody } from '~/lib/thread-handoff-form'
const props = defineProps<{
  open: boolean
  command: 'PLAN' | 'RUN'
  ticket?: { ref: string; status: string } | null
  ticketOpenPr?: boolean
}>()
const emit = defineEmits<{ (event:'update:open', value:boolean):void; (event:'submit', body:ThreadHandoffBody):void }>()
const { t } = useI18n()
const schema = buildThreadHandoffSchema(t)
const errorMessage = ref('')
const acknowledgeOpenPr = ref(false)
const closedTicket = () => props.ticket?.status === 'CLOSED' || props.ticket?.status === 'REJECTED'
const showOpenPrAck = () => props.command === 'RUN' && !!props.ticket && isLinkableTicket(props.ticket.status) && props.ticketOpenPr === true
const { values, setFieldValue } = useForm({ validationSchema: toTypedSchema(schema), initialValues: { ...THREAD_HANDOFF_DEFAULTS } })
watch(values, () => { errorMessage.value = '' }, { deep: true })
watch(() => [props.open, props.command], () => { acknowledgeOpenPr.value = false; errorMessage.value = '' })
function submit(): void {
  const parsed = schema.safeParse({ ...THREAD_HANDOFF_DEFAULTS, ...values })
  if (!parsed.success) {
    errorMessage.value = parsed.error.issues[0]?.message ?? ''
    return
  }
  if (showOpenPrAck() && !acknowledgeOpenPr.value) {
    errorMessage.value = t('fleet.threads.handoff.openPrAckRequired')
    return
  }
  errorMessage.value = ''
  emit('submit', toThreadHandoffBody(parsed.data, props.command, { acknowledgeOpenPr: showOpenPrAck() && acknowledgeOpenPr.value }))
}
</script>
<template>
  <Dialog :open="props.open" @update:open="emit('update:open',$event)">
    <DialogContent v-if="props.open">
      <DialogHeader><DialogTitle>{{ t(props.command === 'PLAN' ? 'fleet.threads.handoff.planDialog.title' : 'fleet.threads.handoff.runDialog.title') }}</DialogTitle></DialogHeader>
      <p v-if="props.ticket && closedTicket()" data-testid="thread-handoff-ticket-closed" class="text-sm text-muted-foreground">{{ t('fleet.threads.handoff.ticketClosed', { ref: props.ticket.ref }) }}</p>
      <form @submit.prevent="submit">
        <FormItem><FormLabel>{{ t('fleet.dispatch.profiles') }}</FormLabel><FormControl><FleetTokenListInput :model-value="values.profiles ?? []" @update:model-value="setFieldValue('profiles', $event)" test-id="thread-handoff-profiles" /></FormControl></FormItem>
        <FormItem><FormLabel>{{ t('fleet.dispatch.maxCost') }}</FormLabel><FormControl><Input :model-value="values.maxCostUsd" type="number" data-testid="thread-handoff-max-cost" @update:model-value="setFieldValue('maxCostUsd', Number($event))" /></FormControl></FormItem>
        <FormItem v-if="props.command === 'RUN'"><FormLabel>{{ t('fleet.bash.modeLabel') }}</FormLabel><FormControl><FleetNativeSelect :model-value="values.bashMode" :options="['raw','gated','escalate'].map(value => ({value,label:t(`fleet.bash.mode.${value}`)}))" testid="thread-handoff-bash-mode" @update:model-value="setFieldValue('bashMode', $event as typeof THREAD_HANDOFF_DEFAULTS.bashMode)" /></FormControl></FormItem>
        <label v-if="showOpenPrAck()" class="flex items-center gap-2 text-sm">
          <input type="checkbox" data-testid="thread-handoff-ack-open-pr" :checked="acknowledgeOpenPr" @change="acknowledgeOpenPr = ($event.target as HTMLInputElement).checked">
          {{ t('fleet.threads.handoff.openPrAck', { ref: props.ticket?.ref }) }}
        </label>
        <p v-if="errorMessage" role="alert" class="text-sm font-medium text-status-rejected" data-testid="thread-handoff-error">{{ errorMessage }}</p>
        <DialogFooter><Button type="button" data-testid="thread-handoff-submit" @click="submit">{{ t('fleet.threads.handoff.actions.submit') }}</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
