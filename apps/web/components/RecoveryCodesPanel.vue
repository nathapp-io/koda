<script setup lang="ts">
const props = defineProps<{ codes: string[] }>()
const emit = defineEmits<{ done: [] }>()
const { t } = useI18n()
async function copyCodes(): Promise<void> {
  await navigator.clipboard.writeText(props.codes.join('\n'))
}
</script>

<template>
  <div class="space-y-4">
    <p>{{ t('auth.twoFactor.recoveryCodesWarning') }}</p>
    <ul class="list-disc space-y-1 pl-5">
      <li v-for="code in props.codes" :key="code" data-testid="recovery-code"><code>{{ code }}</code></li>
    </ul>
    <div class="flex gap-2">
      <Button type="button" @click="copyCodes">{{ t('auth.twoFactor.copyCodes') }}</Button>
      <Button type="button" @click="emit('done')">{{ t('common.done') }}</Button>
    </div>
  </div>
</template>
