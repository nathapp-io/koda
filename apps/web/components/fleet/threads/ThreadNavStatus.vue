<script setup lang="ts">
// Reuse the instance flag from a successful list read. The sidebar needs no extra API request.
const props = defineProps<{ enabled: boolean }>()
const enabled = useState<boolean>('threads-enabled', () => true)
watch(() => props.enabled, value => { enabled.value = value }, { immediate: true })
</script>

<template>
  <slot />
</template>
