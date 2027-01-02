<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useAuth } from '~/composables/useAuth'
import { extractApiError } from '~/composables/useApi'
import { useAppToast } from '~/composables/useAppToast'
import { useFleetFlows } from '~/composables/useFleetFlows'
import { useThreadFlows } from '~/composables/useThreadFlows'
import type { FlowStartBody } from '~/lib/fleet-flow-start-body'
import type { FlowWrite } from '~/composables/useFleetFlows'
import { isLiveFlow } from '~/lib/fleet-flows'
import { flowStartState } from '~/lib/fleet-flow-start'
import type { ThreadDetailDto } from '~/lib/thread-types'

const props = defineProps<{ slug: string; thread: ThreadDetailDto }>()
const { permissions } = useProjectPermissions(props.slug)
const flows = useFleetFlows(props.slug)
const { records, load, recordCreated, clear } = useThreadFlows(props.slug, props.thread.id)
const { t } = useI18n()
const auth = useAuth()
const toast = useAppToast()
const dialogOpen = ref(false)
const submitting = ref(false)
const showApprovalLink = ref(false)

async function submit(payload: unknown): Promise<void> {
  const body = payload as FlowStartBody
  if (submitting.value || !dialogOpen.value || !state.value.enabled) return
  submitting.value = true
  showApprovalLink.value = false
  try {
    const result: FlowWrite = await flows.createFromThread(props.thread.id, body)
    dialogOpen.value = false
    if (result.kind === 'pending') {
      showApprovalLink.value = true
      toast.success(t('fleet.flows.toast.approvalRequested'))
    }
    else {
      // A draft guard can cancel navigation after the server has already created the flow.
      if (canRead.value) recordCreated(result.flow)
      toast.success(t('fleet.flows.toast.created'))
      await navigateTo(`/${props.slug}/flows/${result.flow.id}`)
    }
  }
  catch (error: unknown) {
    toast.error(extractApiError(error))
  }
  finally {
    submitting.value = false
  }
}

const canRead = computed(() => permissions.value.has('fleet.flow.read'))
watch(canRead, (allowed) => {
  if (allowed) void load()
  else clear()
})
onMounted(() => {
  if (canRead.value) void load()
  else clear()
})

const state = computed(() => flowStartState(props.thread, {
  canCreate: permissions.value.has('fleet.flow.create'),
  // A cached list only counts for a viewer who may read flows.
  liveFlow: canRead.value && records.value.some(flow => isLiveFlow(flow.state)),
}))
</script>

<template>
  <div v-if="state.visible" class="space-y-2">
    <Button :disabled="submitting || !state.enabled" data-testid="start-flow-button" @click="dialogOpen = true">
      {{ t('fleet.flows.start.button') }}
    </Button>
    <FleetThreadsThreadStartFlowDialog
      :open="dialogOpen"
      :slug="slug"
      :thread="thread"
      :viewer-id="auth.user.value?.id ?? ''"
      @update:open="dialogOpen = $event"
      @submit="submit"
    />
    <NuxtLink v-if="showApprovalLink" class="underline" :to="`/${slug}/approvals`">
      {{ t('fleet.flows.start.openApprovals') }}
    </NuxtLink>
    <p v-if="state.reason === 'notPublished'" class="text-sm text-muted-foreground">
      {{ t('fleet.flows.start.blocked.notPublished') }}
    </p>
    <p v-else-if="state.reason === 'flowLive'" class="text-sm text-muted-foreground">
      {{ t('fleet.flows.start.blocked.flowLive') }}
    </p>
  </div>
</template>
