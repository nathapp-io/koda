<script setup lang="ts">
import type { ThreadMcpStatus as ThreadMcpStatusDto } from '~/lib/thread-types'

const props = withDefaults(defineProps<{
  mcp: ThreadMcpStatusDto
  slug?: string
}>(), { slug: '' })

const { t } = useI18n()
const { permissions } = useProjectPermissionsFor(() => props.slug || null)
</script>

<template>
  <section class="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs" data-testid="thread-mcp-status">
    <h3 class="mb-2 font-medium">{{ t('fleet.threads.mcp.title') }}</h3>
    <ul v-if="mcp.servers.length" class="space-y-1">
      <li v-for="server in mcp.servers" :key="server.id" class="space-x-1" data-testid="thread-mcp-server">
        <span class="font-medium">{{ server.id }}</span>
        <span>{{ server.source }}</span>
        <span>{{ server.transport }}</span>
        <span>{{ server.state }}</span>
        <template v-if="server.signInRequired">
          <span>{{ t('fleet.threads.mcp.needsSignIn') }}</span>
          <a
            v-if="props.slug && permissions.has('project.update')"
            :href="`/${props.slug}/settings?tab=project`"
            data-testid="mcp-sign-in-link"
          >{{ t('fleet.threads.mcp.needsSignIn') }}</a>
        </template>
        <span v-else-if="server.reason">{{ server.reason }}</span>
      </li>
    </ul>
    <ul v-if="mcp.withheld.length" class="mt-2 space-y-2">
      <li v-for="tool in mcp.withheld" :key="`${tool.serverId}:${tool.name}`" class="space-y-1" data-testid="thread-mcp-withheld">
        <p><span class="font-medium">{{ tool.name }}</span> · {{ tool.reason }}</p>
        <p v-if="tool.description" class="text-muted-foreground">{{ tool.description }}</p>
        <p class="text-muted-foreground">{{ tool.source === 'project' ? t('fleet.threads.mcp.approveInSettings') : t('fleet.threads.mcp.pinInRepoLock') }}</p>
      </li>
    </ul>
    <p v-if="mcp.withheldOmitted !== undefined" class="mt-2 text-muted-foreground">
      {{ t('fleet.threads.mcp.withheldOmitted', { count: mcp.withheldOmitted }) }}
    </p>
  </section>
</template>
