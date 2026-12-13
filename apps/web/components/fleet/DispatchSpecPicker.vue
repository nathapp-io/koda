<template>
  <div v-if="status === 'ready' && files.length" class="space-y-2">
    <FleetNativeSelect
      :id="id"
      :testid="`${testId}-select`"
      :options="options"
      :placeholder="t('fleet.dispatch.specPlaceholder')"
      :model-value="selectValue"
      @update:model-value="onSelect"
    />
    <input
      v-if="selectValue === OTHER_VALUE"
      :id="id"
      :data-testid="`${testId}-input`"
      :value="modelValue"
      type="text"
      class="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
      @input="onInput"
    >
  </div>
</template>

<script setup lang="ts">
import type { SpecFileEntry } from '~/lib/fleet-types'

const props = defineProps<{
  files: SpecFileEntry[]
  status: 'idle' | 'loading' | 'ready' | 'failed'
  truncated: boolean
  feature: string
  modelValue: string
  testId: string
  id: string
  invalid?: boolean
  describedby?: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
  pick: [entry: SpecFileEntry]
}>()

const { t } = useI18n()
const OTHER_VALUE = '__other__'
const otherChosen = ref(false)

watch(() => props.files, () => { otherChosen.value = false })

const orderedFiles = computed(() => {
  const featurePath = props.feature ? `.nax/features/${props.feature}/spec.md` : ''
  return [...props.files].sort((a, b) => {
    const aFeatured = a.path === featurePath
    const bFeatured = b.path === featurePath
    return aFeatured === bFeatured ? 0 : aFeatured ? -1 : 1
  })
})

const options = computed(() => [
  ...orderedFiles.value.map((entry) => ({
    value: entry.path,
    label: `${entry.path}${entry.path === `.nax/features/${props.feature}/spec.md` && props.feature ? t('fleet.dispatch.specThisFeature') : ''}`,
  })),
  { value: OTHER_VALUE, label: t('fleet.dispatch.specOther') },
])

const selectValue = computed(() => {
  if (otherChosen.value || (props.modelValue && !props.files.some((entry) => entry.path === props.modelValue))) return OTHER_VALUE
  return props.modelValue
})

function onSelect(value: string): void {
  if (value === OTHER_VALUE) {
    otherChosen.value = true
    return
  }
  otherChosen.value = false
  const entry = props.files.find((file) => file.path === value)
  if (entry) {
    emit('update:modelValue', entry.path)
    emit('pick', entry)
  }
}

function onInput(event: Event): void {
  emit('update:modelValue', (event.target as HTMLInputElement).value)
}
</script>
