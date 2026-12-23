import { ref } from 'vue'

/**
 * The title of the mock on screen, for the layout's breadcrumb. The viewer writes it in the browser only
 * (the mock is read after mount), so the server never holds one request's title for another.
 */
export const mockCrumb = ref<{ id: string; title: string } | null>(null)
