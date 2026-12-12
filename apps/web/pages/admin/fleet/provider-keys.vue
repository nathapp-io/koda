<script setup lang="ts">
import { MODEL_ACCESS_PATH } from '~/lib/model-access-tabs'

await navigateTo({ path: MODEL_ACCESS_PATH, query: { tab: 'keys' } }, { replace: true })
</script>

<template>
  <div />
</template>
