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
const held = ref<number | null>(null);
// A released slider on a lamp with no value yet still has a position to show.
const unknown = computed(() => props.value === undefined && held.value === null);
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

function pick(k: number): void {
    // The chip's echo replaces whatever the slider was holding.
    release();
    emit('set', k);
}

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
            <span
                >{{ t('io.ct.warm') }}
                <span class="ct__cap-k">{{ t('io.ct.kelvin', { k: bounds.min }) }}</span></span
            >
            <span
                >{{ t('io.ct.cold') }}
                <span class="ct__cap-k">{{ t('io.ct.kelvin', { k: bounds.max }) }}</span></span
            >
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
                @click="pick(chip.k)"
            >
                <span class="ct__dot" :style="{ backgroundColor: whiteTint(chip.k) }" />
                {{ chipLabel(chip.kind) }} {{ t('io.ct.kelvin', { k: chip.k }) }}
            </button>
        </div>
    </div>
</template>

<style scoped>
/* The rail's children sit directly in this grid so the Warm / Cold captions
   share the slider's column instead of being padded into place. */
.ct {
    container-type: inline-size;
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) 4.5em;
    align-items: center;
    column-gap: var(--space-3);
    row-gap: var(--space-2);
}

.ct__rail {
    display: contents;
}

.ct__label {
    font-size: 0.8125rem;
    color: var(--c-text-muted);
}

.ct__slider {
    min-inline-size: 0;
}

.ct__value {
    text-align: end;
    font-variant-numeric: tabular-nums;
    color: var(--c-text);
}

.hf-skel {
    display: block;
    block-size: 0.875rem;
    border-radius: var(--radius-sm);
    background: linear-gradient(90deg, var(--c-surface-raised), var(--c-border), var(--c-surface-raised));
}

.ct__caps {
    grid-column: 2;
    display: flex;
    gap: 0 var(--space-2);
    justify-content: space-between;
    white-space: nowrap;
    font-size: 0.6875rem;
    color: var(--c-text-muted);
}

.ct__caps > :last-child {
    margin-inline-start: auto;
}

/* In the 352 px RGB dialog the rail is ~130 px: the kelvin is dropped from the
   captions (the chips carry it) so both stay on one line under the rail ends. */
@container (max-width: 24rem) {
    .ct__cap-k {
        display: none;
    }
}

.ct__chips {
    grid-column: 1 / -1;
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
    font-weight: 600;
}

.ct__dot {
    inline-size: 0.875rem;
    block-size: 0.875rem;
    border-radius: 50%;
    box-shadow: inset 0 0 0 1px var(--c-border-strong);
}
</style>
