<script setup lang="ts">
import { ref } from 'vue'
import { handoffActionState, showCreatorOnlyNotice, showWorktreeActionBar } from '~/lib/thread-handoff'
import type { HandoffAction } from '~/lib/thread-handoff'
import type { ThreadHandoffBody } from '~/lib/thread-handoff-form'
import type { ChatMessageDto, ThreadDetailDto, ThreadWorktreeDto } from '~/lib/thread-types'
const props=defineProps<{thread:ThreadDetailDto;worktree:ThreadWorktreeDto;messages:ChatMessageDto[];isCreator:boolean;flowStep?:string|null}>()
const emit=defineEmits<{(event:'publish',payload:{repoId:string;openPr:boolean}):void;(event:'plan',body:ThreadHandoffBody&{repoId:string}):void;(event:'run',body:ThreadHandoffBody&{repoId:string}):void}>()
const {t}=useI18n()
const publishOpen=ref(false), handoffOpen=ref(false)
const command=ref<'PLAN'|'RUN'>('PLAN')
const actions:HandoffAction[]=['publish','plan','run']
const visibleActions = () => props.flowStep == null ? actions : ['publish' as const]
function openHandoff(value:'PLAN'|'RUN'){command.value=value;handoffOpen.value=true}
/** thread-grow-in-place US-014: every action addresses this row's worktree by its repository, never its row id. */
function onPublish(payload:{openPr:boolean}){publishOpen.value=false;emit('publish',{repoId:props.worktree.repoId,openPr:payload.openPr})}
function onSubmit(body:ThreadHandoffBody){handoffOpen.value=false;if(command.value==='PLAN')emit('plan',{...body,repoId:props.worktree.repoId});else emit('run',{...body,repoId:props.worktree.repoId})}
</script>
<template>
  <div v-if="showWorktreeActionBar(props.thread,props.worktree,props.isCreator)" class="flex flex-wrap items-center gap-2" data-testid="thread-action-bar">
    <template v-for="action in visibleActions()" :key="action">
      <div class="flex flex-col gap-1">
        <Button :data-testid="`thread-action-${action}`" :variant="action === 'publish' && props.worktree.unpublished !== true ? 'outline' : undefined" :disabled="!handoffActionState(props.thread,props.worktree,props.messages,action).enabled" :aria-describedby="handoffActionState(props.thread,props.worktree,props.messages,action).reason ? `thread-action-${action}-reason` : undefined" :title="handoffActionState(props.thread,props.worktree,props.messages,action).reason ? t(`fleet.threads.handoff.blocked.${handoffActionState(props.thread,props.worktree,props.messages,action).reason}`) : undefined" @click="action==='publish' ? publishOpen=true : openHandoff(action==='plan'?'PLAN':'RUN')">{{ t(`fleet.threads.handoff.actions.${action}`) }}</Button>
        <p v-if="handoffActionState(props.thread,props.worktree,props.messages,action).reason" :id="`thread-action-${action}-reason`" :data-testid="`thread-action-${action}-reason`" class="text-xs text-muted-foreground">{{ t(`fleet.threads.handoff.blocked.${handoffActionState(props.thread,props.worktree,props.messages,action).reason}`) }}</p>
      </div>
    </template>
    <p v-if="props.flowStep != null" data-testid="thread-action-flow" class="text-xs text-muted-foreground">{{ t('fleet.threads.handoff.flowRunning', { step: t(`fleet.flows.step.${props.flowStep}`) }) }}</p>
    <FleetThreadsThreadPublishDialog :open="publishOpen" :paths="props.worktree.writtenPaths" :thread="props.thread" :worktree="props.worktree" @update:open="publishOpen=$event" @confirm="onPublish" />
    <FleetThreadsThreadHandoffDialog :open="handoffOpen" :command="command" :ticket="props.thread.ticket" :ticket-open-pr="props.thread.ticketOpenPr" @update:open="handoffOpen=$event" @submit="onSubmit" />
  </div>
  <!-- web-ux-round4-leftovers US-005: a viewer who is not the creator is told why the bar is missing, in the place it
       would have stood. Where the creator would see no bar, nobody sees this line. -->
  <p v-else-if="showCreatorOnlyNotice(props.thread,props.worktree,props.isCreator)" class="text-xs text-muted-foreground" data-testid="thread-action-creator-only">{{ t('fleet.threads.handoff.creatorOnly') }}</p>
</template>
