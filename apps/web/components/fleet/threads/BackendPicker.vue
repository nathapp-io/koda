<script setup lang="ts">
import { computed, ref } from 'vue'
import { Bot, ChevronDown, Search, Sparkles } from 'lucide-vue-next'
import { FILTER_CONTROL_CLASS } from '~/lib/form-control'
import { agentLabelKey, agentReasonKey, backendSelectionAvailable, effortLabel } from '~/lib/thread-create'
import type { AgentChoice } from '~/lib/thread-create'

const props = defineProps<{
  agents: AgentChoice[]
  agent: string
  model: string
  effort: string
}>()
const emit = defineEmits<{
  (event: 'update:agent', value: string): void
  (event: 'update:model', value: string): void
  (event: 'update:effort', value: string): void
}>()
const { t } = useI18n()
const dialog = ref<HTMLDialogElement>()
const query = ref('')
const pending = ref<{ agent: string; model: string; effort: string } | null>(null)
const selection = computed(() => pending.value ?? props)
const applied = computed(() => props.agents.find(option => option.agent === props.agent))
const chosen = computed(() => props.agents.find(option => option.agent === selection.value.agent))

const keyedEfforts = computed(() => {
  const modelEfforts = chosen.value?.modelEfforts
  return selection.value.model && modelEfforts && Object.hasOwn(modelEfforts, selection.value.model)
    ? modelEfforts[selection.value.model]
    : undefined
})
const compatibleEfforts = computed(() => keyedEfforts.value ?? chosen.value?.efforts.filter(effort =>
  backendSelectionAvailable(chosen.value, selection.value.model, effort)) ?? [])

function pickModel(id: string) {
  if (!pending.value) return
  pending.value.model = id
  const modelEfforts = chosen.value?.modelEfforts
  const efforts = modelEfforts && Object.hasOwn(modelEfforts, id) ? modelEfforts[id] : undefined
  if (efforts) {
    // Review L6: keep an effort the person already chose when the new model offers it too.
    const current = pending.value.effort
    pending.value.effort = efforts.includes(current) ? current : efforts.includes('medium') ? 'medium' : efforts[0] ?? ''
  }
  else if (!backendSelectionAvailable(chosen.value, id, pending.value.effort)) pending.value.effort = ''
}

const valid = computed(() => backendSelectionAvailable(chosen.value, selection.value.model, selection.value.effort))
const matches = computed(() => {
  const needle = query.value.trim().toLowerCase()
  return chosen.value?.models.filter(id => id.toLowerCase().includes(needle)) ?? []
})
const nativeGroups = computed(() => {
  if (chosen.value?.agent !== 'native') return []
  const configured = new Set(chosen.value.configured ?? [])
  const matchingConfigured = matches.value.filter(id => configured.has(id))
  const providers = new Map<string, string[]>()
  for (const id of matches.value) {
    if (configured.has(id)) continue
    const slash = id.indexOf('/')
    const provider = slash === -1 ? id : id.slice(0, slash)
    providers.set(provider, [...(providers.get(provider) ?? []), id])
  }
  return [
    ...(matchingConfigured.length ? [{ heading: t('fleet.threads.picker.configured'), models: matchingConfigured }] : []),
    ...[...providers.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([heading, models]) => ({ heading, models })),
  ]
})

function openPicker() {
  pending.value = { agent: props.agent, model: props.model, effort: props.effort }
  query.value = ''
  dialog.value?.showModal?.()
}

function pickAgent(agent: string) {
  if (agent === selection.value.agent) return
  query.value = ''
  pending.value = agent === props.agent
    ? { agent, model: props.model, effort: props.effort }
    : { agent, model: '', effort: '' }
}

function closePicker() {
  dialog.value?.close?.()
  pending.value = null
  query.value = ''
}

function apply() {
  const value = pending.value
  if (!value || !valid.value) return
  // Applying the current agent explicitly pins it against later runner refreshes.
  emit('update:agent', value.agent)
  emit('update:model', value.model)
  emit('update:effort', value.effort)
  closePicker()
}
</script>

<template>
  <div class="min-w-0 max-w-full">
    <button
      type="button"
      aria-haspopup="dialog"
      class="inline-flex min-h-10 max-w-full items-center gap-2 rounded-md px-2 text-sm font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid="thread-new-picker"
      @click="openPicker"
    >
      <Bot aria-hidden="true" class="size-4 shrink-0 text-link" />
      <span v-if="applied" class="shrink-0">{{ t(agentLabelKey(applied.agent)) }}</span>
      <span aria-hidden="true" class="h-4 border-l" />
      <Sparkles aria-hidden="true" class="hidden size-4 shrink-0 text-link sm:block" />
      <span class="truncate" :title="model || undefined">{{ model || t('fleet.threads.picker.auto') }}</span>
      <ChevronDown aria-hidden="true" class="size-4 shrink-0" />
    </button>
    <p v-if="!agents.some(option => option.available)" class="text-sm text-muted-foreground">{{ t('fleet.threads.new.noBackend') }}</p>
    <p v-else-if="!backendSelectionAvailable(applied, model, effort)" class="text-sm text-status-rejected" role="status">{{ t('fleet.threads.picker.unavailable') }}</p>

    <dialog
      ref="dialog"
      :aria-label="t('fleet.threads.picker.title')"
      class="fixed inset-0 m-auto max-h-[92dvh] w-[min(32rem,94vw)] overflow-auto rounded-xl border bg-background p-4 text-foreground shadow-lg backdrop:bg-black/40 sm:p-5"
      @cancel="closePicker"
      @keydown.enter.stop
      @keydown.esc.stop
    >
      <h2 class="mb-3 text-lg font-semibold">{{ t('fleet.threads.picker.title') }}</h2>
      <div role="group" :aria-label="t('fleet.threads.new.agent.label')" :data-selected="selection.agent" data-testid="thread-new-agent" class="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1 sm:grid-cols-4">
        <button
          v-for="option in agents" :key="option.agent"
          type="button"
          :data-agent="option.agent"
          :aria-pressed="selection.agent === option.agent"
          :disabled="!option.available"
          class="min-h-10 rounded-md px-1 py-1 text-sm hover:bg-background disabled:cursor-not-allowed disabled:text-muted-foreground aria-pressed:bg-background aria-pressed:font-medium aria-pressed:text-link aria-pressed:shadow-sm"
          @click="pickAgent(option.agent)"
        >
          {{ t(agentLabelKey(option.agent)) }}
          <span v-if="option.reason" class="block text-xs font-normal">{{ t(agentReasonKey(option.reason)) }}</span>
        </button>
      </div>
      <p v-if="!chosen?.available || (chosen.agent === 'native' && !chosen.models.length)" class="my-4 text-sm text-muted-foreground">{{ t('fleet.threads.new.noBackend') }}</p>
      <template v-else>
        <p class="my-3 text-sm font-medium">{{ t(chosen.agent === 'native' ? 'fleet.threads.picker.native' : 'fleet.threads.picker.acp') }}</p>
        <label v-if="chosen.models.length" class="relative mb-2 block">
          <Search aria-hidden="true" class="absolute left-3 top-3 size-4 text-muted-foreground" />
          <input
            :value="query" type="search" :placeholder="t('fleet.threads.picker.search')" :aria-label="t('fleet.threads.picker.search')"
            :class="[FILTER_CONTROL_CLASS, 'w-full pl-9']" data-testid="thread-new-search"
            @input="query = ($event.target as HTMLInputElement).value"
            @keydown.enter.prevent
          >
        </label>
        <div :key="chosen.agent + query" role="group" :aria-label="t('fleet.threads.new.model')" class="max-h-[40dvh] space-y-1 overflow-y-auto p-1" data-testid="thread-new-model">
          <button
            type="button" data-model="" :aria-pressed="selection.model === ''"
            class="flex min-h-10 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm hover:bg-muted aria-pressed:bg-primary/10 aria-pressed:text-link"
            @click="pickModel('')"
          >
            <span aria-hidden="true" class="size-4 shrink-0 rounded-full" :class="selection.model === '' ? 'border-[5px] border-primary' : 'border border-input'" />
            <span class="min-w-0 [overflow-wrap:anywhere]">
              <span class="block font-medium">{{ t('fleet.threads.picker.auto') }}</span>
              <span class="block text-xs text-muted-foreground">{{ t(chosen.agent === 'native' ? 'fleet.threads.picker.nativeDefault' : 'fleet.threads.picker.agentDefault') }}</span>
            </span>
          </button>
          <template v-if="chosen.agent === 'native'">
            <section v-for="group in nativeGroups" :key="group.heading" class="space-y-1">
              <h3 class="px-3 pt-2 text-xs font-semibold text-muted-foreground">{{ group.heading }}</h3>
              <button
                v-for="id in group.models" :key="id" type="button"
                :data-model="id" :aria-pressed="id === selection.model"
                class="flex min-h-10 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm hover:bg-muted aria-pressed:bg-primary/10 aria-pressed:text-link"
                @click="pickModel(id)"
              >
                <span aria-hidden="true" class="size-4 shrink-0 rounded-full" :class="id === selection.model ? 'border-[5px] border-primary' : 'border border-input'" />
                <span class="min-w-0 [overflow-wrap:anywhere]">
                  <span class="block font-medium">{{ id ? id.split('/').pop() : t('fleet.threads.picker.auto') }}</span>
                  <span v-if="id.includes('/')" class="block text-xs text-muted-foreground">{{ id }}</span>
                </span>
              </button>
            </section>
          </template>
          <template v-else>
            <button
              v-for="id in matches" :key="id" type="button"
              :data-model="id" :aria-pressed="id === selection.model"
              class="flex min-h-10 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm hover:bg-muted aria-pressed:bg-primary/10 aria-pressed:text-link"
              @click="pickModel(id)"
            >
              <span aria-hidden="true" class="size-4 shrink-0 rounded-full" :class="id === selection.model ? 'border-[5px] border-primary' : 'border border-input'" />
              <span class="min-w-0 [overflow-wrap:anywhere]">
                <span class="block font-medium">{{ id.split('/').pop() }}</span>
                <span v-if="id.includes('/')" class="block text-xs text-muted-foreground">{{ id }}</span>
              </span>
            </button>
          </template>
        </div>
        <p v-if="!chosen.models.length" class="my-2 text-sm text-muted-foreground">{{ t('fleet.threads.picker.noCatalog') }}</p>
        <p v-else-if="!matches.length" role="status" class="my-2 text-sm text-muted-foreground">{{ t('fleet.threads.picker.empty') }}</p>
        <p v-if="!valid" role="status" class="my-2 text-sm text-status-rejected">{{ t('fleet.threads.picker.unavailable') }}</p>
        <label class="mt-3 flex items-center gap-3 border-t pt-3 text-sm">
          <span class="shrink-0">{{ t('fleet.threads.new.effortLabel') }}</span>
          <select
            id="thread-backend-effort" :value="selection.effort" :class="[FILTER_CONTROL_CLASS, 'min-w-0 w-full']"
            :disabled="!compatibleEfforts.length && !selection.effort" data-testid="thread-new-effort"
            @change="pending && (pending.effort = ($event.target as HTMLSelectElement).value)"
          >
            <option v-if="keyedEfforts === undefined" value="">{{ t('fleet.threads.new.effortDefault') }}</option>
            <option v-for="item in compatibleEfforts" :key="item" :value="item">{{ effortLabel(item, t) }}</option>
          </select>
        </label>
      </template>
      <div class="mt-4 flex justify-end gap-2">
        <button type="button" class="min-h-10 rounded-md px-4 text-sm hover:bg-accent" data-testid="thread-new-cancel" @click="closePicker">{{ t('common.cancel') }}</button>
        <button type="button" :disabled="!valid" class="min-h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50" data-testid="thread-new-apply" @click="apply">{{ t('fleet.threads.picker.apply') }}</button>
      </div>
    </dialog>
  </div>
</template>
