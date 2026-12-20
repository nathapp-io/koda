<script setup lang="ts">
import { computed, ref } from 'vue'
import { extractApiError } from '~/composables/useApi'
import { useThreadPreApproval } from '~/composables/useThreadPreApproval'
import { usd } from '~/lib/fleet-analytics-format'
import { buildPreApprovalSchema, FLOW_COST_CAP_MAX_USD, FLOW_COST_CAP_MIN_USD, FLOW_COST_CAP_STEP_USD } from '~/lib/fleet-flow-start-form'
import type { ThreadDetailDto } from '~/lib/thread-types'
import { useLocalDates } from '~/lib/local-dates'

const props = defineProps<{ slug: string; thread: ThreadDetailDto }>()
const emit = defineEmits<{ (event: 'changed'): void }>()
const { permissions } = useProjectPermissions(props.slug)
const i18n = useI18n()
const { t } = i18n
const dates = useLocalDates(i18n)
const toast = useAppToast()
const { set, clear } = useThreadPreApproval(props.slug)
const cap = ref<number | string>('')
const validationError = ref('')
const writing = ref(false)
/** R3-26: "Auto-approve flows under $X" once a limit is set; the bare heading names the input before that. */
const autoApproveHeading = computed(() => {
  const heading = t('fleet.flows.preapproval.autoApprove')
  return props.thread.preApproval ? `${heading} ${usd(props.thread.preApproval.costCapUsd)}` : heading
})

async function write(action: () => ReturnType<typeof set> | ReturnType<typeof clear>): Promise<void> {
  if (writing.value) return
  writing.value = true
  try {
    const result = await action()
    if (result.kind === 'done') emit('changed')
    else toast.success(t('fleet.flows.toast.approvalRequested'))
  }
  catch (error) {
    toast.error(extractApiError(error))
  }
  finally {
    writing.value = false
  }
}

function onSet(): void {
  if (writing.value) return
  validationError.value = ''
  const result = buildPreApprovalSchema(t).safeParse({ costCapUsd: cap.value })
  if (!result.success) {
    validationError.value = t('fleet.flows.preapproval.validation')
    return
  }
  void write(() => set(props.thread.id, result.data.costCapUsd))
}

function onClear(): void {
  void write(() => clear(props.thread.id))
}
const visible = computed(() =>
  props.thread.kind === 'REPO'
  && props.thread.archivedAt === null
  && permissions.value.has('fleet.thread.preapprove'))
</script>

<template>
  <!-- US-013: the thread's own spending cap moved to the header's cost menu, so only auto-approve remains here. -->
  <section v-if="visible" class="space-y-2 rounded-xl border border-border p-3" data-testid="thread-preapproval">
    <p class="text-sm font-medium">{{ autoApproveHeading }}</p>
    <p class="text-sm text-muted-foreground" data-testid="thread-preapproval-hint">{{ t('fleet.flows.preapproval.hint') }}</p>
    <template v-if="thread.preApproval">
      <p>{{ t('fleet.flows.preapproval.setAt') }}: {{ dates.dateTime(thread.preApproval.at) }}</p>
      <Button type="button" variant="outline" data-testid="preapproval-clear" :disabled="writing" @click="onClear">
        {{ t('fleet.flows.preapproval.clear') }}
      </Button>
    </template>
    <template v-else>
      <Label for="thread-preapproval-cap">{{ t('fleet.flows.preapproval.cap') }}</Label>
      <Input id="thread-preapproval-cap" v-model="cap" type="number" :min="FLOW_COST_CAP_MIN_USD" :max="FLOW_COST_CAP_MAX_USD" :step="FLOW_COST_CAP_STEP_USD" data-testid="preapproval-cap-input" />
      <p v-if="validationError" role="alert">{{ validationError }}</p>
      <Button type="button" data-testid="preapproval-set" :disabled="writing" @click="onSet">
        {{ t('fleet.flows.preapproval.set') }}
      </Button>
    </template>
  </section>
</template>
