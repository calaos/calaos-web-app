import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import ColorTempControl from './ColorTempControl.vue';
import en from '../../i18n/en.json';

const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } });

function mountCt(props: { value?: number; min?: number; max?: number } = {}) {
    const { min = 2700, max = 6500, ...rest } = props;
    return mount(ColorTempControl, {
        props: { bounds: { min, max }, name: 'Lamp', ...rest },
        global: { plugins: [i18n] },
    });
}

const pressed = (w: ReturnType<typeof mountCt>, kind: string) =>
    w.get(`[data-testid="ct-chip-${kind}"]`).attributes('aria-pressed');

/** Releases the slider on `k` the way BaseSlider does: commit after a live. */
async function release(w: ReturnType<typeof mountCt>, k: number) {
    const slider = w.findComponent({ name: 'BaseSlider' });
    slider.vm.$emit('live', k);
    slider.vm.$emit('live', null);
    slider.vm.$emit('commit', k);
    await w.vm.$nextTick();
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('ColorTempControl captions', () => {
    it('writes the kelvin of both rail ends as a bare number', () => {
        const caps = mountCt({ min: 2200, max: 6500 }).findAll('.ct__caps > span');
        expect(caps.map((c) => c.text())).toEqual(['Warm 2200', 'Cold 6500']);
    });

    it('gives the slider a spoken value with its unit', () => {
        const input = mountCt({ value: 3200 }).get('input[type="range"]');
        expect(input.attributes('aria-valuetext')).toBe('3200 kelvins');
    });
});

describe('ColorTempControl chips', () => {
    it('lights Warm for 2703 and Cold for 6494 (mired echo)', () => {
        expect(pressed(mountCt({ value: 2703 }), 'warm')).toBe('true');
        expect(pressed(mountCt({ value: 6494 }), 'cold')).toBe('true');
        expect(pressed(mountCt({ value: 6494 }), 'warm')).toBe('false');
    });

    it('lights nothing when the value is unknown or off every preset', () => {
        const w = mountCt({ value: 3000 });
        for (const k of ['warm', 'neutral', 'cold']) expect(pressed(w, k)).toBe('false');
        expect(pressed(mountCt(), 'warm')).toBe('false');
    });

    it('compares the clamped preset on narrow bounds', () => {
        const w = mountCt({ min: 3000, max: 5000, value: 3010 });
        expect(pressed(w, 'min')).toBe('true');
        expect(pressed(w, 'max')).toBe('false');
        expect(pressed(mountCt({ min: 3000, max: 5000, value: 4990 }), 'max')).toBe('true');
    });

    it('does not light a chip when clicked, only when the server says so', async () => {
        const w = mountCt({ value: 3000 });
        await w.get('[data-testid="ct-chip-cold"]').trigger('click');
        expect(w.emitted('set')).toEqual([[6500]]);
        expect(pressed(w, 'cold')).toBe('false');
    });
});

describe('ColorTempControl released slider', () => {
    const sliderValue = (w: ReturnType<typeof mountCt>) =>
        w.findComponent({ name: 'BaseSlider' }).props('modelValue');

    it('keeps its position until the echo, accepted within 1 %', async () => {
        const w = mountCt({ value: 3000 });
        await release(w, 6500);
        expect(w.emitted('set')).toEqual([[6500]]);
        expect(sliderValue(w)).toBe(6500);
        expect(w.get('[data-testid="ct-value"]').text()).toContain('6500');

        await w.setProps({ value: 6494 });
        expect(sliderValue(w)).toBe(6494);
        expect(w.get('[data-testid="ct-value"]').text()).toContain('6494');
        // Released: later server values are followed again.
        await w.setProps({ value: 5000 });
        expect(sliderValue(w)).toBe(5000);
    });

    it('keeps holding while the server reports something else, then gives up after 4 s', async () => {
        const w = mountCt({ value: 3000 });
        await release(w, 6500);
        await w.setProps({ value: 3100 });
        expect(sliderValue(w)).toBe(6500);

        vi.advanceTimersByTime(3999);
        await w.vm.$nextTick();
        expect(sliderValue(w)).toBe(6500);
        vi.advanceTimersByTime(2);
        await w.vm.$nextTick();
        expect(sliderValue(w)).toBe(3100);
    });

    it('a second release restarts the hold', async () => {
        const w = mountCt({ value: 3000 });
        await release(w, 5000);
        vi.advanceTimersByTime(3000);
        await release(w, 6000);
        vi.advanceTimersByTime(3000);
        await w.vm.$nextTick();
        expect(sliderValue(w)).toBe(6000);
    });

    it('a chip click drops the held position', async () => {
        const w = mountCt({ value: 3000 });
        await release(w, 6500);
        await w.get('[data-testid="ct-chip-warm"]').trigger('click');
        expect(w.emitted('set')).toEqual([[6500], [2700]]);
        expect(sliderValue(w)).toBe(3000);
        expect(w.get('[data-testid="ct-value"]').text()).toContain('3000');
    });

    it('stays readable after a release on a lamp with no value yet', async () => {
        const w = mountCt();
        const slider = () => w.findComponent({ name: 'BaseSlider' });
        expect(slider().props('unknown')).toBe(true);
        await release(w, 5000);
        expect(slider().props('unknown')).toBe(false);
        vi.advanceTimersByTime(4001);
        await w.vm.$nextTick();
        expect(slider().props('unknown')).toBe(true);
    });
});
