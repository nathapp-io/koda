import { describe, expect, test } from '@jest/globals'
import { todoAllDone, todoProgress } from '~/lib/thread-todo'
import type { ThreadTodoItem } from '~/lib/thread-types'

const items: ThreadTodoItem[] = [
  { text: 'a', status: 'completed' },
  { text: 'b', status: 'in_progress' },
  { text: 'c', status: 'pending' },
]

describe('thread todo helpers', () => {
  test('todoProgress counts completed items and total items', () => {
    expect(todoProgress(items)).toEqual({ done: 1, total: 3 })
  })

  test('todoAllDone requires a non-empty list with every item completed', () => {
    expect(todoAllDone([{ text: 'a', status: 'completed' }, { text: 'b', status: 'completed' }])).toBe(true)
    expect(todoAllDone([{ text: 'a', status: 'completed' }, { text: 'b', status: 'pending' }])).toBe(false)
    expect(todoAllDone([])).toBe(false)
  })
})
