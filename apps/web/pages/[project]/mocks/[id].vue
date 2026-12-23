<script setup lang="ts">
import { computed, ref } from 'vue'
import { useMock } from '~/composables/useMock'
import { apiPath } from '~/lib/api-path'
import { MOCK_WIDTHS } from '~/lib/mock-frame'

/** One mock: its document in a locked frame, a version switch and width presets. */
definePageMeta({ layout: 'default' })

const route = useRoute()
const slug = route.params.project as string
const { t } = useI18n()
const { mock, version, html, state, newVersion, selectVersion } = useMock(slug, route.params.id as string)

const width = ref<number | 'fit'>('fit')
const widths = [...MOCK_WIDTHS, 'fit' as const]

const versionOptions = computed(() => (mock.value?.versions ?? []).map(entry => ({
  value: String(entry.version),
  label: entry.note ? `v${entry.version} - ${entry.note}` : `v${entry.version}`,
})))

const threadLink = computed(() => mock.value ? apiPath`/${slug}/threads/${mock.value.threadId}` : null)
</script>

<template>
  <div class="space-y-3">
    <p v-if="state === 'notFound'" data-testid="mock-not-found" class="py-12 text-center text-muted-foreground">
      {{ t('fleet.mocks.notFound') }}
    </p>
    <template v-else>
      <template v-if="mock">
        <NuxtLink v-if="threadLink" :to="threadLink" class="inline-flex min-h-11 items-center text-sm text-muted-foreground hover:underline sm:min-h-0">
          {{ t('fleet.mocks.backToThread') }}
        </NuxtLink>
        <div class="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          <h1 class="min-w-0 break-words text-xl font-semibold">{{ mock.title }}</h1>
          <div class="w-full sm:w-72">
            <FleetNativeSelect
              :model-value="version === null ? '' : String(version)"
              :options="versionOptions"
              :aria-label="t('fleet.mocks.version')"
              testid="mock-version-select"
              @update:model-value="(value: string) => selectVersion(Number(value))"
            />
          </div>
          <Button v-if="newVersion !== null" data-testid="mock-new-version" size="sm" @click="selectVersion(newVersion)">
            {{ t('fleet.mocks.newVersion', { n: newVersion }) }}
          </Button>
        </div>
      </template>

      <LoadingState v-if="state === 'loading'" />
      <p v-else-if="state === 'expired'" data-testid="mock-expired" class="py-12 text-center text-muted-foreground">
        {{ t('fleet.mocks.expired') }}
      </p>
      <p v-else-if="state === 'error'" data-testid="mock-error" role="alert" class="py-12 text-center text-muted-foreground">
        {{ t('fleet.mocks.error') }}
      </p>
      <template v-else-if="mock">
        <FleetMocksMockFrame :html="html" :width="width" :title="mock.title" />
        <div role="group" :aria-label="t('fleet.mocks.width')" class="flex flex-wrap items-center justify-center gap-1 text-sm text-muted-foreground">
          <span class="mr-1">{{ t('fleet.mocks.width') }}</span>
          <Button
            v-for="option in widths"
            :key="option"
            :data-testid="`mock-width-${option}`"
            :variant="width === option ? 'default' : 'outline'"
            :aria-pressed="width === option"
            size="sm"
            @click="width = option"
          >
            {{ option === 'fit' ? t('fleet.mocks.fit') : option }}
          </Button>
        </div>
      </template>
    </template>
  </div>
</template>
