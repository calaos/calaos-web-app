<script setup lang="ts">
// The temperature rail and its preset chips, shared by the dimmer's expandable
// row and the RGB dialog's White mode. It owns no state: `value` is whatever
// the server last reported (undefined until it has), and `set` fires once per
// interaction. Only a released slider keeps its position until the echo (or
// HOLD_MS); chips and values follow the server alone.

import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import BaseSlider from '../ui/BaseSlider.vue';
import {
    clampKelvin,
    ctChips,
    ctMatches,
    defaultKelvin,
    whiteTint,
    type ColorTempBounds,
} from '../../protocol/io-states';

const props = defineProps<{
    /** Last reported temperature in K; undefined while unknown. */
    value?: number;
    bounds: ColorTempBounds;
    name: string;
}>();

const HOLD_MS = 4000;

const emit = defineEmits<{ set: [kelvin: number] }>();

const { t } = useI18n();

const dragging = ref<number | null>(null);
const unknown = computed(() => props.value === undefined);
const held = ref<number | null>(null);
let holdTimer: ReturnType<typeof setTimeout> | undefined;

function release(): void {
    clearTimeout(holdTimer);
    held.value = null;
}

function commit(k: number): void {
    clearTimeout(holdTimer);
    held.value = k;
    holdTimer = setTimeout(release, HOLD_MS);
    emit('set', k);
}

watch(
    () => props.value,
    (v) => {
        if (held.value !== null && ctMatches(held.value, v)) release();
    },
);
onBeforeUnmount(() => clearTimeout(holdTimer));

const shown = computed(() => dragging.value ?? held.value ?? props.value);
const sliderValue = computed(() =>
    clampKelvin(held.value ?? props.value ?? defaultKelvin(props.bounds), props.bounds),
);
// A 50 K step is comfortable on the keyboard, but only when it can reach both
// ends of the rail.
const step = computed(() =>
    props.bounds.min % 50 === 0 && props.bounds.max % 50 === 0 ? 50 : 1,
);
const chips = computed(() => ctChips(props.bounds));

function chipLabel(kind: string): string {
    return t(`io.ct.${kind}`);
}
</script>

<template>
    <div class="ct">
        <div class="ct__rail">
            <span class="ct__label">{{ t('io.ct.label') }}</span>
            <BaseSlider
                class="ct__slider"
                variant="ct"
                :unknown="unknown"
                :model-value="sliderValue"
                :min="bounds.min"
                :max="bounds.max"
                :step="step"
                :label="t('io.ct.slider', { name })"
                @live="dragging = $event"
                @commit="commit"
            />
            <span v-if="shown === undefined" class="ct__value hf-skel" data-testid="ct-skeleton" />
            <span v-else class="ct__value" data-testid="ct-value">{{
                t('io.ct.kelvin', { k: shown })
            }}</span>
        </div>

        <div class="ct__caps" aria-hidden="true">
            <span>{{ t('io.ct.warm') }} {{ t('io.ct.kelvin', { k: bounds.min }) }}</span>
            <span>{{ t('io.ct.cold') }} {{ t('io.ct.kelvin', { k: bounds.max }) }}</span>
        </div>

        <div class="ct__chips">
            <button
                v-for="chip in chips"
                :key="chip.kind"
                type="button"
                class="ct__chip"
                :class="{ 'ct__chip--on': ctMatches(chip.k, value) }"
                :aria-pressed="ctMatches(chip.k, value)"
                :data-testid="`ct-chip-${chip.kind}`"
                @click="emit('set', chip.k)"
            >
                <span class="ct__dot" :style="{ backgroundColor: whiteTint(chip.k) }" />
                {{ chipLabel(chip.kind) }} {{ t('io.ct.kelvin', { k: chip.k }) }}
            </button>
        </div>
    </div>
</template>

<style scoped>
.ct {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
}

.ct__rail {
    display: flex;
    align-items: center;
    gap: var(--space-3);
}

.ct__label {
    flex: none;
    font-size: 0.8125rem;
    color: var(--c-text-muted);
}

.ct__slider {
    flex: 1;
    min-inline-size: 0;
}

.ct__value {
    flex: none;
    inline-size: 4.5em;
    text-align: end;
    font-variant-numeric: tabular-nums;
    color: var(--c-text);
}

.hf-skel {
    display: block;
    block-size: 0.875rem;
    border-radius: var(--radius-sm);
    background: linear-gradient(90deg, #2a2a2a, #3a3a3a, #2a2a2a);
}

.ct__caps {
    display: flex;
    justify-content: space-between;
    padding-inline: 6.5em 4.5em;
    font-size: 0.6875rem;
    color: var(--c-text-muted);
}

.ct__chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
}

.ct__chip {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    min-block-size: var(--tap);
    padding-inline: var(--space-3);
    border: 1px solid var(--c-border-strong);
    border-radius: 999px;
    background: transparent;
    color: var(--c-text);
    font: inherit;
    font-size: 0.8125rem;
    cursor: pointer;
}

.ct__chip--on {
    border-color: var(--c-accent);
    color: var(--c-accent-text);
}

.ct__dot {
    inline-size: 0.875rem;
    block-size: 0.875rem;
    border-radius: 50%;
    box-shadow: inset 0 0 0 1px #fff4;
}
</style>
