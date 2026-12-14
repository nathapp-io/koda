<script setup lang="ts">
import type { AgentChoice } from '~/lib/thread-create'
import ThreadImageAttach from './ThreadImageAttach.vue'

const attach = ref<InstanceType<typeof ThreadImageAttach>>()
const props = defineProps<{
  values: { firstMessage?: string, title?: string, maxCostUsd?: number, agent?: string, model?: string, effort?: string }
  agents: AgentChoice[] | null
  titleSuggestion: string
  uploadPath?: string
  isSubmitting: boolean
  disabled: boolean
  hasImages: boolean
  settingsOpen: boolean
}>()
const emit = defineEmits<{
  images: [ids: string[]]
  busy: [busy: boolean]
  agent: [agent: string]
  model: [model: string]
  effort: [effort: string]
  'update:settingsOpen': [open: boolean]
}>()
const { t } = useI18n()
const titleOnly = computed(() => !props.values.firstMessage?.trim() && !!props.values.title?.trim() && !props.hasImages)
</script>

<template>
  <fieldset :disabled="isSubmitting" class="min-w-0 space-y-3">
    <div class="space-y-3 rounded-2xl border bg-card p-4 shadow-sm focus-within:border-primary/60">
      <FormField v-slot="{ componentField }" name="firstMessage">
        <FormItem>
          <FormLabel class="sr-only" for="thread-new-first-message">{{ t('fleet.threads.new.firstMessage') }}</FormLabel>
          <FormControl><Textarea v-bind="componentField" id="thread-new-first-message" rows="3" @paste="attach?.handlePaste($event)" class="resize-y border-0 bg-transparent px-1 text-base shadow-none focus-visible:ring-0" :placeholder="t('fleet.threads.start.message')" data-testid="thread-new-first-message" /></FormControl>
          <p class="sr-only">{{ t('fleet.threads.new.firstMessageHint') }}</p>
          <FormMessage />
        </FormItem>
      </FormField>
      <slot />
      <div class="flex flex-wrap items-center gap-2">
        <ThreadImageAttach
          ref="attach"
          compact
          v-if="uploadPath"
          :upload-path="uploadPath"
          :locked="isSubmitting"
          @update:images="emit('images', $event)"
          @busy="emit('busy', $event)"
        />
        <FormField v-if="agents !== null" name="model">
          <FormItem class="min-w-0 max-w-full">
            <FormLabel class="sr-only">{{ t('fleet.threads.new.backend') }}</FormLabel>
            <FleetThreadsBackendPicker
              :agents="agents"
              :agent="values.agent ?? 'native'"
              :model="values.model ?? ''"
              :effort="values.effort ?? ''"
              @update:agent="emit('agent', $event)"
              @update:model="emit('model', $event)"
              @update:effort="emit('effort', $event)"
            />
            <FormMessage />
          </FormItem>
        </FormField>
        <button
          type="button" class="rounded-md px-2 py-2 text-xs text-muted-foreground hover:bg-muted"
          :aria-expanded="settingsOpen" data-testid="thread-settings" @click="emit('update:settingsOpen', !settingsOpen)"
        >
          {{ t('fleet.threads.start.settings') }} · {{ t('fleet.threads.start.cap', { cap: values.maxCostUsd }) }}
        </button>
        <Button class="ml-auto" type="submit" :disabled="isSubmitting || disabled">
          {{ t(titleOnly ? 'fleet.threads.start.unlinked' : 'fleet.threads.start.send') }}
        </Button>
      </div>
    </div>
    <slot name="notice" />
    <div :hidden="!settingsOpen" class="space-y-4 rounded-lg border bg-card p-4">
      <FormField v-slot="{ componentField }" name="title">
        <FormItem>
          <FormLabel for="thread-new-title">{{ t('fleet.threads.new.threadTitle') }}</FormLabel>
          <FormControl><Input v-bind="componentField" id="thread-new-title" :placeholder="titleSuggestion || t('fleet.threads.start.autoTitle')" data-testid="thread-new-title" /></FormControl>
          <FormMessage />
        </FormItem>
      </FormField>
      <FormField v-slot="{ componentField }" name="maxCostUsd">
        <FormItem>
          <FormLabel for="thread-new-cap">{{ t('fleet.threads.new.maxCost') }}</FormLabel>
          <FormControl><Input v-bind="componentField" id="thread-new-cap" type="number" min="0.0001" max="10000" step="0.0001" data-testid="thread-new-cap" /></FormControl>
          <FormMessage />
        </FormItem>
      </FormField>
      <slot name="settings" />
    </div>
  </fieldset>
</template>
