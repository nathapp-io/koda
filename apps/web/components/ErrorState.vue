<script setup lang="ts">
import { AlertCircle } from 'lucide-vue-next'
const props = defineProps<{ /** What failed; the general wording when absent. */ message?: string }>()
const { t } = useI18n()
const emit = defineEmits<{ retry: [] }>()
</script>

<template>
  <div class="text-center py-12">
    <AlertCircle class="mx-auto h-8 w-8 text-status-rejected" />
    <p class="mt-2 text-sm text-status-rejected">{{ props.message ?? t('common.loadFailed') }}</p>
    <Button variant="outline" class="mt-4" @click="emit('retry')">
      {{ t('common.retry') }}
    </Button>
  </div>
</template>
