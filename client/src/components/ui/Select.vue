<script setup lang="ts">
// Select.vue — Task 21 UI primitive.
//
// Design decision: Listbox (from @headlessui/vue) over a native <select>.
// A native <select>'s open dropdown panel is rendered by the OS/browser and
// can't be restyled to match this app's glassmorphism/rounded-2xl/
// token-driven visual language (ConfirmDialog.vue and Card.vue establish
// that language elsewhere via Dialog/TransitionRoot, also from
// @headlessui/vue) — a native select would look visibly out of place next
// to the rest of the UI kit. Listbox is already a project dependency, gives
// correct keyboard (Up/Down/Home/End/typeahead) and ARIA
// (combobox/listbox/option roles, aria-selected, aria-activedescendant)
// behavior for free, and follows the same "lean on headlessui for
// interactive primitives" precedent Task 21's brief sets for Toggle and
// the existing Dialog-based components.
//
// The option list is rendered in headlessui's portal root with fixed
// positioning: inside a Card (overflow-hidden, for its rounded corners) an
// absolutely positioned list was cut off at the card's edge. headlessui's
// Portal (not Vue's Teleport) keeps a Select inside a Dialog working: the
// Dialog counts its nested portals as inside, so picking an option does not
// close it. It opens upward when there is more
// room above, and follows the button on scroll and resize.
import { computed, onBeforeUnmount, ref } from 'vue';
import { Listbox, ListboxButton, ListboxOptions, ListboxOption, Portal } from '@headlessui/vue';
import { CheckIcon, ChevronUpDownIcon } from '@heroicons/vue/24/outline';

export interface SelectOption {
  value: string | number;
  label: string;
}

export interface SelectProps {
  modelValue?: string | number | null;
  options: SelectOption[];
  disabled?: boolean;
  placeholder?: string;
}

const props = withDefaults(defineProps<SelectProps>(), {
  modelValue: null,
  disabled: false,
  placeholder: 'Select…',
});

const emit = defineEmits<{ 'update:modelValue': [value: string | number] }>();

const selected = computed(() => props.options.find((o) => o.value === props.modelValue));

function onUpdate(value: string | number) {
  emit('update:modelValue', value);
}

const GAP = 8;
const MAX_HEIGHT = 240;
const anchor = ref<HTMLElement | null>(null);
const panelStyle = ref<Record<string, string>>({});
let tracking = false;

function place() {
  const el = anchor.value;
  if (!el) return;
  const r = el.getBoundingClientRect();
  const below = window.innerHeight - r.bottom - GAP * 2;
  const above = r.top - GAP * 2;
  const up = below < Math.min(MAX_HEIGHT, 160) && above > below;
  const room = Math.max(120, Math.min(MAX_HEIGHT, up ? above : below));
  panelStyle.value = {
    left: `${r.left}px`,
    width: `${r.width}px`,
    maxHeight: `${room}px`,
    ...(up ? { bottom: `${window.innerHeight - r.top + GAP}px` } : { top: `${r.bottom + GAP}px` }),
  };
}

function stopTracking() {
  if (!tracking) return;
  tracking = false;
  window.removeEventListener('scroll', place, true);
  window.removeEventListener('resize', place);
}

/** Ref callback of the option list: it exists only while the list is open. */
function onPanel(panel: unknown) {
  if (panel && !tracking) {
    tracking = true;
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
  } else if (!panel) {
    stopTracking();
  }
}

onBeforeUnmount(stopTracking);
</script>

<template>
  <Listbox :model-value="modelValue" :disabled="disabled" @update:model-value="onUpdate">
    <div ref="anchor" class="relative w-full">
      <ListboxButton
        class="relative w-full flex items-center justify-between gap-2 py-3 px-4 bg-brand-bg border border-brand-primary/20 rounded-xl text-sm text-left font-medium text-text-main outline-none transition-all focus:ring-2 focus:ring-brand-primary/50 focus:border-brand-primary/50 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <span class="truncate" :class="selected ? 'text-text-main' : 'text-text-muted'">
          {{ selected ? selected.label : placeholder }}
        </span>
        <ChevronUpDownIcon class="h-4 w-4 shrink-0 text-text-muted" aria-hidden="true" />
      </ListboxButton>
      <Portal>
      <transition
        leave-active-class="transition duration-100 ease-in"
        leave-from-class="opacity-100"
        leave-to-class="opacity-0"
      >
        <ListboxOptions
          :ref="onPanel"
          :style="panelStyle"
          class="fixed z-[60] overflow-auto rounded-xl bg-brand-surface border border-brand-primary/20 shadow-2xl shadow-brand-primary/10 py-1 text-sm outline-none"
        >
          <ListboxOption
            v-for="option in options"
            v-slot="{ active, selected: isSelected }"
            :key="option.value"
            :value="option.value"
            as="template"
          >
            <li
              :class="[
                'relative flex items-center justify-between cursor-pointer select-none py-2 px-4',
                active ? 'bg-brand-primary/10 text-brand-primary-text' : 'text-text-main',
              ]"
            >
              <span :class="isSelected ? 'font-bold' : 'font-medium'">{{ option.label }}</span>
              <CheckIcon v-if="isSelected" class="h-4 w-4 text-brand-primary" aria-hidden="true" />
            </li>
          </ListboxOption>
        </ListboxOptions>
      </transition>
      </Portal>
    </div>
  </Listbox>
</template>
