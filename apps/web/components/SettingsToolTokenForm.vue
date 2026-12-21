<script setup lang="ts">
import { computed } from 'vue'
import { useForm } from 'vee-validate'
import { toTypedSchema } from '~/lib/zod-vee-adapter'
import * as z from 'zod'
import { inactiveFieldText, providerCredentialNameSchema, providerKeySchema } from '~/lib/provider-credentials'

interface RepoOption { value: string; label: string }
defineProps<{ providers: string[]; repositories: RepoOption[]; busy: boolean }>()
const emit = defineEmits<{ submit: [input: { providerId: string; name: string; key: string; repoId?: string }] }>()
const { t } = useI18n()
const schema = computed(() => toTypedSchema(z.object({
  scope: z.enum(['PROJECT', 'REPO']), repoId: inactiveFieldText(), provider: z.string().min(1, t('fleet.providerKeys.validation.invalid')),
  name: providerCredentialNameSchema(t), key: providerKeySchema(t),
}).superRefine((form, ctx) => {
  if (form.scope === 'REPO' && !form.repoId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['repoId'], message: t('fleet.providerKeys.validation.repoRequired') })
})))
const { handleSubmit, values, setFieldValue } = useForm({
  validationSchema: schema,
  initialValues: { scope: 'PROJECT', repoId: '', provider: '', name: '', key: '' },
  // The repository chooser unmounts on the way back to the project scope; keep what it held (B1).
  keepValuesOnUnmount: true,
})
const scope = computed(() => values.scope)
function chooseScope(next: 'PROJECT' | 'REPO') { setFieldValue('scope', next) }
const submit = handleSubmit(form => emit('submit', { providerId: form.provider, name: form.name, key: form.key, ...(form.scope === 'REPO' ? { repoId: form.repoId } : {}) }))
</script>

<template>
  <form class="space-y-3 border-t border-border pt-4" data-testid="tool-token-add-form" @submit="submit">
    <h4 class="font-medium">{{ t('fleet.providerKeys.addTitle') }}</h4>
    <FormField v-slot name="scope"><FormItem><FormLabel>{{ t('fleet.providerKeys.modelKeys.scope') }}</FormLabel><FormControl><div class="flex flex-wrap gap-2"><Button type="button" data-testid="tool-token-scope-project" :variant="scope === 'PROJECT' ? 'default' : 'outline'" @click="chooseScope('PROJECT')">{{ t('fleet.providerKeys.projectScope') }}</Button><Button type="button" data-testid="tool-token-scope-repo" :variant="scope === 'REPO' ? 'default' : 'outline'" @click="chooseScope('REPO')">{{ t('fleet.providerKeys.repoScope') }}</Button></div></FormControl><FormMessage /></FormItem></FormField>
    <FormField v-if="scope === 'REPO'" v-slot="{ componentField: repoField }" name="repoId"><FormItem><FormLabel>{{ t('fleet.providerKeys.modelKeys.repository') }}</FormLabel><FormControl><Select v-bind="repoField" data-testid="tool-token-repo"><SelectTrigger><SelectValue :placeholder="t('fleet.providerKeys.repoPlaceholder')" /></SelectTrigger><SelectContent><SelectItem v-for="repo in repositories" :key="repo.value" :value="repo.value">{{ repo.label }}</SelectItem></SelectContent></Select></FormControl><FormMessage /></FormItem></FormField>
    <FormField v-slot="{ componentField: providerField }" name="provider"><FormItem><FormLabel>{{ t('fleet.providerKeys.toolTokens.provider') }}</FormLabel><FormControl><Select v-bind="providerField" data-testid="tool-token-provider"><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem v-for="choice in providers" :key="choice" :value="choice">{{ choice }}</SelectItem></SelectContent></Select></FormControl><FormMessage /></FormItem></FormField>
    <FormField v-slot="{ componentField: nameField }" name="name"><FormItem><FormLabel>{{ t('fleet.providerKeys.name') }}</FormLabel><FormControl><Input v-bind="nameField" data-testid="tool-token-name" autocomplete="off" :placeholder="t('fleet.providerKeys.form.namePlaceholder')" /></FormControl><FormMessage /></FormItem></FormField>
    <FormField v-slot="{ componentField: keyField }" name="key"><FormItem><FormLabel>{{ t('fleet.providerKeys.key') }}</FormLabel><FormControl><Input v-bind="keyField" data-testid="tool-token-secret" type="password" autocomplete="new-password" :placeholder="t('fleet.providerKeys.form.keyPlaceholder')" /></FormControl><FormMessage /></FormItem></FormField>
    <div class="flex flex-wrap items-center gap-3"><Button type="submit" data-testid="tool-token-add" :disabled="busy">{{ t('fleet.providerKeys.add') }}</Button><span class="text-xs text-muted-foreground">{{ t('fleet.providerKeys.form.writeOnly') }}</span></div>
  </form>
</template>
