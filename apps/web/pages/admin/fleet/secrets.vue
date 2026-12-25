<script setup lang="ts">
definePageMeta({ layout: 'default' })

const { t } = useI18n()
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('secrets.title')" :subtitle="t('secrets.subtitle')" />
    <!-- Slot: the secret store status panel goes here, above the list. -->
    <SettingsSecretsCard :scope="{ kind: 'global' }" />
  </div>
</template>
