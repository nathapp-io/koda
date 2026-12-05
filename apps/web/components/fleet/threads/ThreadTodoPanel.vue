<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ThreadTodos } from '~/lib/thread-types'
import { todoAllDone, todoProgress } from '~/lib/thread-todo'

const props = defineProps<{
  todos: ThreadTodos | null | undefined
}>()

const { t } = useI18n()
const hasItems = (todos: ThreadTodos | null | undefined): todos is ThreadTodos => Boolean(todos?.items.length)
const completed = (todos: ThreadTodos | null | undefined): boolean =>
  hasItems(todos) && todoAllDone(todos.items)
const expanded = ref(hasItems(props.todos) && !completed(props.todos))
const progress = computed(() => todoProgress(props.todos?.items ?? []))

watch(() => props.todos, (next, previous) => {
  const hadItems = hasItems(previous)
  const hasNextItems = hasItems(next)
  if (!hasNextItems) return
  if (!hadItems) {
    expanded.value = !completed(next)
    return
  }

  const wasDone = completed(previous)
  const isDone = completed(next)
  if (wasDone !== isDone) expanded.value = !isDone
})
</script>

<template>
  <section v-if="hasItems(todos)" class="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs" data-testid="thread-todo-panel">
    <button
      type="button"
      class="flex min-h-8 w-full items-center justify-between text-left font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid="thread-todo-toggle"
      :aria-expanded="expanded ? 'true' : 'false'"
      @click="expanded = !expanded"
    >
      <span>{{ t('fleet.threads.todo.title', progress) }}</span>
    </button>
    <ul v-if="expanded" class="mt-1 max-h-36 space-y-1 overflow-y-auto" data-testid="thread-todo-items">
      <li
        v-for="(item, index) in todos.items"
        :key="`${index}:${item.text}`"
        class="flex items-start gap-2"
        :class="item.status === 'completed' ? 'text-muted-foreground line-through' : ''"
        :data-status="item.status"
        data-testid="thread-todo-item"
      >
        <span aria-hidden="true" class="shrink-0" :class="item.status === 'in_progress' ? 'font-medium' : ''">
          {{ item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '▸' : '○' }}
        </span>
        <span class="sr-only">{{ t(`fleet.threads.todo.status.${item.status}`) }}</span>
        <span>{{ item.text }}</span>
      </li>
    </ul>
  </section>
</template>
