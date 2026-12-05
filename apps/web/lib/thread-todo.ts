import type { ThreadTodoItem } from './thread-types'

/** Done and total counts of a todo list. */
export function todoProgress(items: readonly ThreadTodoItem[]): { done: number; total: number } {
  return { done: items.filter(item => item.status === 'completed').length, total: items.length }
}

/** True when the list has items and every one is completed. */
export function todoAllDone(items: readonly ThreadTodoItem[]): boolean {
  return items.length > 0 && items.every(item => item.status === 'completed')
}
