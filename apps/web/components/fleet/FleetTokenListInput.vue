<script setup lang="ts">
import { computed, ref } from 'vue'
import { X } from 'lucide-vue-next'
import { addToken, filterSuggestions, groupSuggestionsByPrefix, removeToken } from '~/lib/fleet-dispatch'

/** An ordered list of names (profile chain, labels): typed or picked from suggestions. */
const props = defineProps<{
  modelValue: string[]
  suggestions?: string[]
  placeholder?: string
  testId: string
  groupByPrefix?: boolean
  descriptions?: Record<string, string>
  collapsible?: boolean
  disabled?: boolean
  labelledby?: string
}>()
const emit = defineEmits<{ 'update:modelValue': [value: string[]] }>()
const { t } = useI18n()

const draft = ref('')
const unused = computed(() => filterSuggestions((props.suggestions ?? []).filter(s => !props.modelValue.includes(s)), draft.value))
const groupedUnused = computed(() => groupSuggestionsByPrefix(unused.value))
const showAll = ref(false)
const suggestionsVisible = computed(() => unused.value.length > 0 && (!props.collapsible || draft.value.length > 0 || showAll.value))
const showAllVisible = computed(() => Boolean(props.collapsible) && unused.value.length > 0 && draft.value.length === 0)

function add(token: string): void {
  emit('update:modelValue', addToken(props.modelValue, token))
  draft.value = ''
}

function remove(token: string): void {
  emit('update:modelValue', removeToken(props.modelValue, token))
}

/**
 * A profile name is untrusted: it can be `toString` or `constructor`, which a bare index would
 * resolve to an inherited Object.prototype method and render as the description.
 */
function descriptionFor(name: string): string | undefined {
  const descriptions = props.descriptions
  return descriptions !== undefined && Object.hasOwn(descriptions, name) ? descriptions[name] : undefined
}
</script>

<template>
  <div class="space-y-2">
    <div v-if="modelValue.length > 0" class="flex flex-wrap gap-2">
      <Badge v-for="(item, index) in modelValue" :key="item" variant="secondary" class="gap-1" :title="descriptionFor(item)" :data-testid="`${testId}-item`">
        <span class="text-muted-foreground">{{ index + 1 }}.</span>
        {{ item }}
        <Button type="button" variant="ghost" size="icon" class="h-4 w-4" :aria-label="t('fleet.dispatch.remove', { item })" :disabled="disabled" @click="remove(item)">
          <X class="h-3 w-3" />
        </Button>
      </Badge>
    </div>
    <div class="flex gap-2">
      <Input v-model="draft" :placeholder="placeholder" :aria-labelledby="labelledby" :data-testid="`${testId}-input`" :disabled="disabled" @keydown.enter.prevent="add(draft)" />
      <Button type="button" variant="outline" :data-testid="`${testId}-add`" :disabled="disabled" @click="add(draft)">{{ t('fleet.dispatch.add') }}</Button>
    </div>
    <Button v-if="showAllVisible" type="button" variant="ghost" size="sm" :data-testid="`${testId}-show-all`" :disabled="disabled" @click="showAll = !showAll">
      {{ showAll ? t('fleet.dispatch.profilesHideAll') : t('fleet.dispatch.profilesShowAll', { count: unused.length }) }}
    </Button>
    <div v-if="suggestionsVisible" class="max-h-48 space-y-2 overflow-y-auto pr-1" :data-testid="`${testId}-suggestions`">
      <template v-if="groupByPrefix">
        <div v-for="group in groupedUnused" :key="group.prefix || 'other'" role="group" :aria-label="group.prefix || t('fleet.dispatch.profileGroupOther')" class="space-y-1">
          <p class="text-xs font-medium text-muted-foreground">{{ group.prefix || t('fleet.dispatch.profileGroupOther') }}</p>
          <div class="flex flex-wrap gap-2">
            <Button v-for="s in group.names" :key="s" type="button" variant="ghost" size="sm" :data-testid="`${testId}-suggestion`" :disabled="disabled" @click="add(s)">
              + {{ s }} <span v-if="descriptionFor(s)" class="ml-1 text-muted-foreground">{{ descriptionFor(s) }}</span>
            </Button>
          </div>
        </div>
      </template>
      <div v-else class="flex flex-wrap gap-2">
        <Button v-for="s in unused" :key="s" type="button" variant="ghost" size="sm" :data-testid="`${testId}-suggestion`" :disabled="disabled" @click="add(s)">
          + {{ s }} <span v-if="descriptionFor(s)" class="ml-1 text-muted-foreground">{{ descriptionFor(s) }}</span>
        </Button>
      </div>
    </div>
  </div>
</template>
