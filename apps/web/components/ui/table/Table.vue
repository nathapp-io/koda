<script setup lang="ts">
import { cn } from '~/lib/utils'

// The attributes go to both elements; a test id has to name only one, so the wrapper can be given its own.
defineOptions({ inheritAttrs: false })

defineProps<{ regionLabel?: string; scrollTestId?: string }>()
</script>

<template>
  <div
    class="relative w-full overflow-auto"
    :role="regionLabel ? 'region' : undefined"
    :aria-label="regionLabel"
    :tabindex="regionLabel ? 0 : undefined"
    v-bind="{ ...$attrs, ...(scrollTestId ? { 'data-testid': scrollTestId } : {}) }"
  >
    <table :class="cn('w-full caption-bottom text-sm', $attrs.class as string)" v-bind="{ ...$attrs, class: undefined }">
      <slot />
    </table>
  </div>
</template>
