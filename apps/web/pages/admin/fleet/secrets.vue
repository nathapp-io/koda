<script setup lang="ts">
import SecretStorePanel from '~/components/secrets/SecretStorePanel.vue'

definePageMeta({ layout: 'default' })

const { t } = useI18n()
</script>

<template>
  <div class="space-y-6">
    <PageHeader :title="t('secrets.title')" :subtitle="t('secrets.subtitle')" />
    <SecretStorePanel />
    <SettingsSecretsCard :scope="{ kind: 'global' }" />
  </div>
</template>
