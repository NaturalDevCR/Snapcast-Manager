<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import type { ManagerChoice } from './discovery';
const address = defineModel<string>({ required: true });
defineProps<{ items: ManagerChoice[]; disabled: boolean }>();
const { t } = useI18n({ useScope: 'global' });
</script>
<template>
  <div v-if="items.length" class="my-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
    <button
      v-for="item in items"
      :key="item.origin"
      type="button"
      class="rounded-xl border bg-inset px-3 py-2 text-left disabled:opacity-60"
      :class="address === item.origin ? 'border-brand-primary' : 'border-line'"
      :aria-pressed="address === item.origin"
      :disabled="disabled"
      @click="address = item.origin"
    >
      <span class="flex flex-wrap items-center justify-between gap-2">
        <strong class="break-all">{{ item.name }}</strong>
        <span class="text-xs" :class="item.detected ? 'text-success' : 'text-text-muted'">
          {{
            t(
              'calibration.' +
                (item.detected
                  ? item.matched
                    ? 'knownManager'
                    : 'foundManager'
                  : 'suggestedManager'),
            )
          }}
        </span>
      </span>
      <span class="mt-1 block break-all text-xs text-text-muted">{{ item.origin }}</span>
    </button>
  </div>
</template>
