<script setup lang="ts">
import { computed } from 'vue'
import { buildMockSrcdoc, MOCK_FRAME_SANDBOX } from '~/lib/mock-frame'

/**
 * Shows one mock document. The document is untrusted model output: the iframe's `sandbox` and `srcdoc`
 * are the security boundary. Never render it any other way and never add a sandbox token.
 */
const props = defineProps<{ html: string; width: number | 'fit'; title: string }>()

const { t } = useI18n()

const srcdoc = computed(() => buildMockSrcdoc(props.html))
const maxWidth = computed(() => props.width === 'fit' ? '100%' : `${props.width}px`)
</script>

<template>
  <div data-testid="mock-frame" class="mx-auto w-full" :style="{ maxWidth }">
    <div class="inline-block max-w-full rounded-t-md border border-b-0 border-border bg-card px-2.5 py-0.5 text-xs text-muted-foreground">
      <p>{{ t('fleet.mocks.frameLabel') }}</p>
      <p>{{ t('fleet.mocks.frameWarning') }}</p>
    </div>
    <iframe
      :sandbox="MOCK_FRAME_SANDBOX"
      :srcdoc="srcdoc"
      referrerpolicy="no-referrer"
      :title="title"
      class="block h-[70vh] min-h-[340px] w-full rounded-b-md rounded-tr-md border border-border bg-white"
    />
  </div>
</template>
