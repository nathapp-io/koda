<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { buildMockSrcdoc, MOCK_FRAME_SANDBOX } from '~/lib/mock-frame'
import type { MockAnchor } from '~/lib/mock-comment-types'
import {
  admitScroll, MOCK_MESSAGE, MOCK_PROTOCOL_VERSION, parseFrameMessage, type PageMessage, type PagePin, type ScrollPosition,
} from '~/lib/mock-frame-protocol'

/**
 * Shows one mock document and holds the conversation with it. The document is untrusted model output: the iframe's
 * `sandbox` and `srcdoc` are the security boundary. Never render it any other way and never add a sandbox token.
 *
 * A message is heard only from this iframe's window, and every one goes through `parseFrameMessage`. The frame is
 * told the comment mode, where the pins go and, once, where to scroll, nothing else; its origin is opaque, hence the
 * target `'*'`.
 *
 * `scrolled` reports where the document says it is, at most ten times a second; more is dropped. `restoreScroll` is
 * sent once, after a new document's first `ready`; a value set later, or a reload, is not.
 */
const props = withDefaults(defineProps<{
  html: string
  width: number | 'fit'
  title: string
  commenting?: boolean
  pins?: PagePin[]
  restoreScroll?: ScrollPosition | null
  /** A phone: one line of warning, and the height the page leaves. */
  phone?: boolean
}>(), { commenting: false, pins: () => [], restoreScroll: null })

const emit = defineEmits<{
  pick: [anchor: MockAnchor]
  pin: [n: number]
  placed: [missing: number[]]
  scrolled: [position: ScrollPosition]
  ready: []
}>()

const { t } = useI18n()

/** How long after its load the frame has to announce itself. */
const READY_TIMEOUT_MS = 3000
/** The mock's script can forge `ready`, so the mode and the pins are posted again at most this often. */
const REPOST_GAP_MS = 500

const srcdoc = computed(() => buildMockSrcdoc(props.html))
const maxWidth = computed(() => props.width === 'fit' ? '100%' : `${props.width}px`)

const frame = shallowRef<HTMLIFrameElement | null>(null)
const box = shallowRef<HTMLElement | null>(null)
/** How wide the frame is on screen, once measured. */
const shown = ref<number | null>(null)
/** A preset wider than the room for it is shown narrower, which looks like the preset unless it is said. */
const narrowed = computed(() => props.width !== 'fit' && shown.value !== null && shown.value < props.width)
let observer: ResizeObserver | null = null
const measure = (): void => { shown.value = box.value ? Math.round(box.value.clientWidth) : null }
const ready = ref(false)
const stalled = ref(false)
const reloads = ref(0)
let timer: ReturnType<typeof setTimeout> | null = null
let repostWindow: ReturnType<typeof setTimeout> | null = null
/** A `ready` arrived during the window and is answered at its end. */
let repostOwed = false
/** The document has not had its first `ready`, so its restore is still to be sent. */
let restoreDue = true
/** When the last `scroll` messages of this document were taken. */
let scrollTimes: readonly number[] = []

const clearRepost = (): void => {
  if (repostWindow !== null) clearTimeout(repostWindow)
  repostWindow = null
  repostOwed = false
}

const clearTimer = (): void => {
  if (timer !== null) clearTimeout(timer)
  timer = null
}

const post = (message: PageMessage): void => {
  if (ready.value) frame.value?.contentWindow?.postMessage(message, '*')
}

const postMode = (): void => {
  post({ koda: MOCK_PROTOCOL_VERSION, type: MOCK_MESSAGE.mode, commenting: props.commenting })
}

/** Each pin is rebuilt from the protocol's fields, so nothing else can travel with it. */
const postPins = (): void => {
  const pins = props.pins.map(({ n, mockElementId, selector, x, y, hot }): PagePin =>
    ({ n, ...(mockElementId ? { mockElementId } : {}), selector, x, y, hot }))
  post({ koda: MOCK_PROTOCOL_VERSION, type: MOCK_MESSAGE.pins, pins })
}

const postRestore = (): void => {
  if (!restoreDue) return
  restoreDue = false
  if (!props.restoreScroll) return
  const { x, y } = props.restoreScroll
  post({ koda: MOCK_PROTOCOL_VERSION, type: MOCK_MESSAGE.restoreScroll, x, y })
}

const takeScroll = ({ x, y }: ScrollPosition): void => {
  const next = admitScroll(scrollTimes, performance.now())
  if (!next) return
  scrollTimes = next
  emit('scrolled', { x, y })
}

/** The first `ready` is answered at once; those within the window share one answer at its end. */
const answerReady = (): void => {
  if (repostWindow !== null) {
    repostOwed = true
    return
  }
  postMode()
  postPins()
  repostWindow = setTimeout(() => {
    repostWindow = null
    if (!repostOwed) return
    repostOwed = false
    answerReady()
  }, REPOST_GAP_MS)
}

const onMessage = (event: MessageEvent): void => {
  const own = frame.value?.contentWindow
  if (!own || event.source !== own) return
  const message = parseFrameMessage(event.data)
  if (!message) return
  switch (message.type) {
    case MOCK_MESSAGE.ready:
      ready.value = true
      stalled.value = false
      clearTimer()
      answerReady()
      postRestore()
      emit('ready')
      break
    case MOCK_MESSAGE.pick:
      emit('pick', message.anchor)
      break
    case MOCK_MESSAGE.pin:
      emit('pin', message.n)
      break
    case MOCK_MESSAGE.placed:
      emit('placed', message.missing)
      break
    case MOCK_MESSAGE.scroll:
      takeScroll(message)
      break
  }
}

/** `ready` may arrive before the load event; only a frame still silent then is timed. */
const onLoad = (): void => {
  clearTimer()
  if (!ready.value) timer = setTimeout(() => { stalled.value = true }, READY_TIMEOUT_MS)
}

/** A new document has not announced itself yet. */
const reset = (): void => {
  clearTimer()
  clearRepost()
  ready.value = false
  stalled.value = false
  restoreDue = true
  scrollTimes = []
}

const reload = (): void => {
  reset()
  // A reloaded document starts at the top.
  restoreDue = false
  reloads.value += 1
}

watch(srcdoc, reset)
watch(() => props.commenting, postMode)
watch(() => props.pins, postPins)

onMounted(() => {
  measure()
  if (box.value && typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(measure)
    observer.observe(box.value)
  }
  if (typeof window !== 'undefined') window.addEventListener('message', onMessage)
})
onBeforeUnmount(() => {
  observer?.disconnect()
  clearTimer()
  clearRepost()
  if (typeof window !== 'undefined') window.removeEventListener('message', onMessage)
})
</script>

<template>
  <div ref="box" data-testid="mock-frame" class="mx-auto w-full" :style="{ maxWidth }">
    <div v-if="stalled" data-testid="mock-frame-stalled" role="alert" class="mb-2 flex flex-wrap items-center gap-2 text-sm">
      <span>{{ t('fleet.mocks.notStarted') }}</span>
      <Button data-testid="mock-frame-reload" type="button" variant="outline" size="sm" @click="reload">
        {{ t('fleet.mocks.reload') }}
      </Button>
    </div>
    <div class="inline-block max-w-full rounded-t-md border border-b-0 border-border bg-card px-2.5 py-0.5 text-xs text-muted-foreground">
      <p v-if="props.phone">{{ t('fleet.mocks.frameShort') }}</p>
      <template v-else>
        <p>{{ t('fleet.mocks.frameLabel') }}</p>
        <p>{{ t('fleet.mocks.frameWarning') }}</p>
      </template>
    </div>
    <iframe
      :key="reloads"
      ref="frame"
      :sandbox="MOCK_FRAME_SANDBOX"
      :srcdoc="srcdoc"
      referrerpolicy="no-referrer"
      :title="title"
      class="block min-h-[340px] w-full rounded-b-md rounded-tr-md border border-border bg-white"
      :class="props.phone ? 'h-[calc(100dvh-20rem)]' : 'h-[70vh]'"
      @load="onLoad"
    />
    <p v-if="narrowed" role="status" data-testid="mock-frame-narrowed" class="mt-2 text-center text-xs text-muted-foreground">
      {{ t('fleet.mocks.narrowed', { width: props.width, shown }) }}
    </p>
  </div>
</template>
