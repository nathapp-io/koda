<template>
  <Dialog :open="true" @update:open="onOpenChange">
    <DialogContent class="min-w-0 w-[calc(100vw-2rem)] max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-[620px]">
      <DialogHeader>
        <DialogTitle>{{ t('fleet.operator.heartbeats.token.title') }}</DialogTitle>
      </DialogHeader>

      <p class="text-sm font-medium" data-testid="fleet-heartbeat-token-name">{{ name }}</p>
      <p class="text-sm text-muted-foreground">{{ t('fleet.operator.heartbeats.token.hint') }}</p>
      <code
        class="block select-text whitespace-pre-wrap break-all rounded-md border border-border bg-muted p-3 font-mono text-xs"
        data-testid="fleet-heartbeat-token-line"
      >{{ line }}</code>
      <p class="text-sm text-muted-foreground">{{ t('fleet.operator.heartbeats.token.setE') }}</p>

      <div class="flex justify-end gap-2">
        <Button type="button" variant="outline" data-testid="fleet-heartbeat-token-copy" @click="copy">
          {{ copied ? t('fleet.common.copied') : t('fleet.common.copy') }}
        </Button>
        <Button type="button" data-testid="fleet-heartbeat-token-close" @click="emit('close')">
          {{ t('common.close') }}
        </Button>
      </div>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { ref } from 'vue'

/**
 * US-010: the line to add to a script, with the new token in it. Shown once: the API stores only
 * the hash, so the caller mounts this dialog only while it holds a token and unmounts it on close
 * (`close`), which is what takes the token out of the page.
 */
const props = defineProps<{ name: string; line: string }>()
const emit = defineEmits<{ (e: 'close'): void }>()

const { t } = useI18n()
const toast = useAppToast()
const copied = ref(false)

/** navigator.clipboard is undefined on a plain-http origin: say so, the text stays selectable. */
async function copy(): Promise<void> {
  try {
    await navigator.clipboard.writeText(props.line)
    copied.value = true
  } catch {
    toast.error(t('fleet.common.copyFailed'))
  }
}

/** A dialog dismissed by its overlay or Escape closes like its button: the token is gone for good. */
function onOpenChange(value: boolean): void {
  if (!value) emit('close')
}
</script>
