<template>
  <div class="space-y-2">
    <template v-if="hasList">
      <input
        v-if="files.length > 8"
        :value="query"
        @input="query = ($event.target as HTMLInputElement).value"
        @keydown.enter.prevent
        type="search"
        class="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
        :placeholder="t('fleet.dispatch.searchSpecs')"
        :aria-label="t('fleet.dispatch.searchSpecs')"
        :data-testid="`${testId}-search`"
      >
      <FleetNativeSelect
        :id="id"
        :aria-invalid="invalid"
        :aria-describedby="describedby"
        :testid="`${testId}-select`"
        :options="options"
        :placeholder="t('fleet.dispatch.specPlaceholder')"
        :model-value="selectValue"
        @update:model-value="onSelect"
      />
      <input
        v-if="selectValue === OTHER_VALUE"
        :id="`${id}-other`"
        :aria-label="t('fleet.dispatch.specOther')"
        :aria-describedby="describedby"
        :aria-invalid="invalid"
        :data-testid="`${testId}-input`"
        :value="modelValue"
        type="text"
        class="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
        @input="onInput"
      >
    </template>
    <input
      v-else
      :id="id"
      :data-testid="`${testId}-input`"
      :aria-invalid="invalid"
      :aria-describedby="describedby"
      :value="modelValue"
      type="text"
      class="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
      @input="onInput"
    >
    <p v-if="fallbackMessage" :data-testid="`${testId}-hint`" class="text-sm text-muted-foreground">{{ t(fallbackMessage) }}</p>
    <p v-if="truncated" :data-testid="`${testId}-truncated`" class="text-sm text-muted-foreground">{{ t('fleet.dispatch.specsTruncated') }}</p>
  </div>
</template>

<script setup lang="ts">
import type { SpecFileEntry } from '~/lib/fleet-types'

defineOptions({ inheritAttrs: false })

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
const hasList = computed(() => props.status === 'ready' && props.files.length > 0)
const fallbackMessage = computed(() => {
  if (props.status === 'failed') return 'fleet.dispatch.specsUnavailable'
  if (props.status === 'ready' && props.files.length === 0) return 'fleet.dispatch.specsNone'
  return ''
})
const query = ref('')
const otherChosen = ref(false)

watch(() => props.files, () => {
  otherChosen.value = false
  query.value = ''
})

const orderedFiles = computed(() => {
  const featurePath = props.feature ? `.nax/features/${props.feature}/spec.md` : ''
  const needle = query.value.trim().toLowerCase()
  return props.files.filter(entry => entry.path === props.modelValue || entry.path.toLowerCase().includes(needle)).sort((a, b) => {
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
  query.value = ''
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
