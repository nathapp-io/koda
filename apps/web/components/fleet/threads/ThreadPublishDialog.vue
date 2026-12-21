<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { safePrUrl } from '~/lib/fleet-jobs'
import type { ThreadDetailDto, ThreadWorktreeDto } from '~/lib/thread-types'

const props = defineProps<{ open: boolean; paths: string[]; thread: ThreadDetailDto; worktree: ThreadWorktreeDto }>()
const emit = defineEmits<{ (event:'update:open', value:boolean):void; (event:'confirm', value:{openPr:boolean}):void }>()
const { t } = useI18n()
/**
 * thread-grow-in-place US-014: the dialog publishes ONE worktree, so the PR it would push to is that row's
 * (`worktree.prUrl`), not the thread row's. A thread with two worktrees can already have a PR on one and none on the
 * other. Only an https link is rendered, and the number is interpolated text.
 */
const prHref = computed(() => safePrUrl(props.worktree.prUrl))
/**
 * pr-commands US-017 (PUBLISH-ENH-3): only a runner that reports `threadPublishPr` can open a draft PR, and the thread
 * detail says so through `publishPrSupported` (`null` when no runner is pinned). The switch starts on only when the
 * runner supports PR publishing and this specific worktree already has a PR, so a new worktree is not published as a
 * draft PR by default. A reloaded thread can change the capability under the open dialog, so the switch follows it.
 */
const supportsPr = computed(() => props.thread.publishPrSupported === true)
const defaultOpenPr = () => supportsPr.value && Boolean(props.worktree.prUrl)
const openPr = ref(defaultOpenPr())
/**
 * branch fix B6: a PROJECT worktree published from an `ask` or `full` turn opens a draft PR exactly as a REPO
 * thread's does, so the switch is offered for both kinds. Mode and runner capability still gate it below, and a
 * WORKSPACE thread has no worktree to publish.
 */
const showOpenPr = computed(() => props.thread.kind !== 'WORKSPACE' && (props.thread.mode === 'ask' || props.thread.mode === 'full'))
watch(supportsPr, () => { openPr.value = defaultOpenPr() })
// Each opening starts from the default: the dialog stays mounted between opens, so without this it would offer the
// previous publish's choice instead of the worktree's current PR state and runner capability.
watch(() => props.open, (open) => { if (open) openPr.value = defaultOpenPr() })
/**
 * branch fix B8: the switch is locked off for two different reasons, and they are not the same answer. `false` means
 * the pinned runner reported no `threadPublishPr` capability (it is outdated); `null` means no runner is pinned at all
 * (`publishPrSupported` is null when the thread carries no runner), so nothing is known about a runner's version and
 * saying "it is outdated" would be false.
 */
const unsupportedReasonKey = computed(() => props.thread.publishPrSupported === false
  ? 'fleet.threads.handoff.publishDialog.openPrUnsupported'
  : 'fleet.threads.handoff.publishDialog.openPrNoRunner')
</script>
<template>
  <Dialog :open="props.open" @update:open="emit('update:open',$event)">
    <DialogContent v-if="props.open">
      <DialogHeader><DialogTitle>{{ t('fleet.threads.handoff.publishDialog.title') }}</DialogTitle></DialogHeader>
      <a v-if="prHref" :href="prHref" target="_blank" rel="noopener noreferrer" class="text-link underline-offset-4 hover:underline" data-testid="thread-publish-pr-link">{{ t('fleet.threads.pr.link', { number: props.worktree.prNumber }) }}</a>
      <ul><li v-for="path in props.paths" :key="path" data-testid="thread-publish-path">{{ path }}</li></ul>
      <!-- An ask/full turn edits the worktree through the agent's own tools, so it has no write_doc paths to list. -->
      <p v-if="props.paths.length === 0" class="text-sm text-muted-foreground" data-testid="thread-publish-no-paths">{{ t('fleet.threads.handoff.publishDialog.noPaths') }}</p>
      <div v-if="showOpenPr" class="flex items-center gap-2">
        <Switch id="thread-publish-open-pr" data-testid="thread-publish-open-pr" :checked="openPr" :disabled="!supportsPr" @update:checked="openPr = $event" />
        <label id="thread-publish-open-pr-label" data-testid="thread-publish-open-pr-label" for="thread-publish-open-pr">{{ t(props.worktree.prUrl ? 'fleet.threads.handoff.publishDialog.openPrExisting' : 'fleet.threads.handoff.publishDialog.openPr') }}</label>
      </div>
      <!-- The switch is locked off on a runner that cannot open a PR, or on none at all: say which, instead of leaving it silently dead. -->
      <p v-if="showOpenPr && !supportsPr" class="text-xs text-muted-foreground" data-testid="thread-publish-open-pr-reason">{{ t(unsupportedReasonKey) }}</p>
      <DialogFooter><Button type="button" data-testid="thread-publish-confirm" @click="emit('confirm', { openPr: showOpenPr && openPr })">{{ t('fleet.threads.handoff.publishDialog.confirm') }}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
</template>
