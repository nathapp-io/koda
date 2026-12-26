<script setup lang="ts">
import { ref } from 'vue'

/** A destructive confirmation with one choice, where there is one: whether the copies on the forge go too. */
const props = defineProps<{ title: string; body: string; alsoLabel?: string; confirmLabel: string }>()
const emit = defineEmits<{ close: []; confirm: [alsoDelete: boolean] }>()

const { t } = useI18n()
/** Without the choice nothing on the forge is deleted. */
const also = ref(props.alsoLabel !== undefined)
</script>

<template>
  <Dialog :open="true" @update:open="(open: boolean) => { if (!open) emit('close') }">
    <DialogContent data-testid="ci-removal-dialog">
      <DialogHeader>
        <DialogTitle>{{ title }}</DialogTitle>
      </DialogHeader>
      <DialogDescription>{{ body }}</DialogDescription>
      <label v-if="alsoLabel" class="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
        <input type="checkbox" :checked="also" data-testid="ci-removal-also" @change="also = ($event.target as HTMLInputElement).checked">
        {{ alsoLabel }}
      </label>
      <DialogFooter>
        <Button type="button" variant="outline" class="max-sm:h-11" data-testid="ci-removal-cancel" @click="emit('close')">{{ t('common.cancel') }}</Button>
        <Button type="button" variant="destructive" class="max-sm:h-11" data-testid="ci-removal-confirm" @click="emit('confirm', also)">{{ confirmLabel }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
