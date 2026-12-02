import { describe, expect, jest, test } from '@jest/globals'
import { useSchedulePreview } from '../../composables/useSchedulePreview'

describe('useSchedulePreview', () => {
  test('AC-4: posts the cron and timezone to the project preview route and returns next fires', async () => {
    const post = jest.fn(async () => ({ cron: '0 9 * * *', timezone: 'UTC', nextFires: ['one', 'two', 'three'] }))
    ;(globalThis as Record<string, unknown>).useApi = () => ({ $api: { post } })
    const preview = useSchedulePreview('my project').preview
    await expect(preview('0 9 * * *', 'UTC')).resolves.toEqual(['one', 'two', 'three'])
    expect(post).toHaveBeenCalledWith('/projects/my%20project/fleet/schedules/preview', { cron: '0 9 * * *', timezone: 'UTC' })
    delete (globalThis as Record<string, unknown>).useApi
  })
})
