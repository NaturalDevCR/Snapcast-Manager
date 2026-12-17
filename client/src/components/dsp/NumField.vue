<script setup lang="ts">
// Labelled number input that clamps to [min, max] and rounds to `step`
// when the value is committed (change/blur), so a half-typed value never
// fights the user but a saved one is always inside the server's bounds.

import { useId } from 'vue';

const props = withDefaults(
  defineProps<{
    modelValue: number;
    label: string;
    min: number;
    max: number;
    step?: number;
    disabled?: boolean;
    hideLabel?: boolean;
  }>(),
  { step: 0.1, disabled: false, hideLabel: false },
);

const emit = defineEmits<{ 'update:modelValue': [value: number] }>();
const id = `num-${useId()}`;

function commit(ev: Event) {
  const raw = Number((ev.target as HTMLInputElement).value);
  const base = Number.isFinite(raw) ? raw : props.modelValue;
  const clamped = Math.min(props.max, Math.max(props.min, base));
  const decimals = (String(props.step).split('.')[1] ?? '').length;
  const value = Number(clamped.toFixed(decimals));
  (ev.target as HTMLInputElement).value = String(value);
  emit('update:modelValue', value);
}
</script>

<template>
  <div class="min-w-0">
    <label :for="id" class="block text-[10px] font-semibold text-text-muted uppercase tracking-wider mb-1" :class="{ 'sr-only': hideLabel }">
      {{ label }}
    </label>
    <input
      :id="id"
      type="number"
      inputmode="decimal"
      :value="modelValue"
      :min="min"
      :max="max"
      :step="step"
      :disabled="disabled"
      class="w-full py-2 px-3 bg-brand-bg border border-brand-primary/20 rounded-lg text-sm font-mono tabular-nums text-text-main outline-none focus:ring-2 focus:ring-brand-primary/50 disabled:opacity-50"
      @change="commit"
    />
  </div>
</template>
