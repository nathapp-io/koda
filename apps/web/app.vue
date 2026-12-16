<script setup lang="ts">
import { computed } from 'vue'
import { Toaster } from 'vue-sonner'

// R3-13: vue-sonner renders its light theme unless told otherwise; follow the resolved color mode
// (`value` is already light/dark when the preference is "system").
const colorMode = useColorMode()
const { locale } = useI18n()
useHead({ htmlAttrs: { lang: computed(() => locale.value) } })
const toastTheme = computed(() => (colorMode.value === 'dark' ? 'dark' : 'light'))
</script>

<template>
  <div>
    <NuxtLayout>
      <NuxtPage />
    </NuxtLayout>
    <!-- Client-only: the server cannot see the stored color mode, and a hydrated attribute mismatch stays. -->
    <ClientOnly>
      <Toaster position="bottom-right" :visible-toasts="3" rich-colors :theme="toastTheme" />
    </ClientOnly>
    <ConfirmDialogHost />
  </div>
</template>
