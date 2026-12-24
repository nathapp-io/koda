<script setup lang="ts">
import { DropdownMenuContent, DropdownMenuPortal, type DropdownMenuContentProps } from 'radix-vue'
import { leaveFocusInDialog } from '~/lib/menu-dialog-focus'
import { cn } from '~/lib/utils'

// The root is the portal, which would drop the listeners (close-auto-focus among them) meant for the content.
defineOptions({ inheritAttrs: false })

// An absent boolean prop is cast to `false`, which would switch off the library's own `true`: menus would no longer
// flip or shift to stay on screen.
const props = withDefaults(defineProps<DropdownMenuContentProps & { class?: string }>(), {
  sideOffset: 4,
  avoidCollisions: undefined,
})
</script>

<template>
  <DropdownMenuPortal>
    <DropdownMenuContent
      :class="cn(
        'z-50 min-w-[8rem] overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2',
        props.class
      )"
      v-bind="{ ...$attrs, ...props, class: undefined }"
      @close-auto-focus="leaveFocusInDialog"
    >
      <slot />
    </DropdownMenuContent>
  </DropdownMenuPortal>
</template>
