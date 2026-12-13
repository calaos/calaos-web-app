// Colour temperature on the wire: set_ct goes out on release, and nothing on
// screen moves before the server's io_changed. The CT lamps are the Salon
// fixtures output_30..33 (mock-server/fixtures/home.json).

import { expect, loginAs, test } from './fixtures';
import type { LoggedFrame, MockControl } from './fixtures';
import type { Locator, Page, TestInfo } from '@playwright/test';

const LOUNGE = 2;
const SLOW_ECHO_MS = 1500;

const LAMP = {
    dimmer: { id: 'output_30', name: 'Suspension CT' },
    rgb: { id: 'output_31', name: 'Ruban CT' },
    narrow: { id: 'output_32', name: 'Spot CT étroit' },
    unknown: { id: 'output_33', name: 'Lampe CT inconnue' },
} as const;

function ioRow(page: Page, name: string): Locator {
    return page.locator('.io-row').filter({ has: page.locator('.io-row__name', { hasText: name }) });
}

async function openLounge(page: Page): Promise<void> {
    await page.goto('/');
    await loginAs(page);
    await page.locator('.room-tile').nth(LOUNGE).click();
    await expect(page).toHaveURL(new RegExp(`#/home/${LOUNGE}$`));
}

async function setStateFrames(mock: MockControl, id: string): Promise<LoggedFrame['frame'][]> {
    const entries = await mock.log();
    return entries
        .filter((e) => e.frame?.msg === 'set_state' && e.frame.data?.id === id)
        .map((e) => e.frame);
}

function frame(id: string, value: string): { msg: string; data: Record<string, string> } {
    return { msg: 'set_state', data: { id, value } };
}

async function expand(row: Locator): Promise<void> {
    await row.getByTestId('ct-toggle').click();
}

async function shoot(page: Page, testInfo: TestInfo, row: Locator, name: string): Promise<void> {
    await page.waitForTimeout(400);
    await row.screenshot({ path: testInfo.outputPath(`ct-${name}.png`) });
}

test.beforeEach(async ({ mock }) => {
    await mock.reset();
});

test('the dimmer sends set_ct on release only and shows the echo', async ({ page, mock }, testInfo) => {
    await openLounge(page);
    const row = ioRow(page, LAMP.dimmer.name);
    await expect(row.getByTestId('ct-summary')).toContainText('3200');
    await shoot(page, testInfo, row, 'dimmer-collapsed');

    await expand(row);
    const slider = row.getByRole('slider', { name: `Color temperature of ${LAMP.dimmer.name}` });
    await expect(slider).toHaveValue('3200');
    await shoot(page, testInfo, row, 'dimmer-expanded');

    await mock.latency(SLOW_ECHO_MS);
    await slider.press('End');
    await expect
        .poll(() => setStateFrames(mock, LAMP.dimmer.id))
        .toEqual([frame(LAMP.dimmer.id, 'set_ct 6500')]);
    // The echo is still held back: the value on screen is the old one.
    await expect(row.getByTestId('ct-value')).toContainText('3200');
    await expect(row.getByTestId('ct-value')).toContainText('6500');
    await mock.latency(0);
});

test('a preset chip sends the named preset', async ({ page, mock }) => {
    await openLounge(page);
    const row = ioRow(page, LAMP.dimmer.name);
    await expand(row);
    await row.getByTestId('ct-chip-warm').click();
    await expect
        .poll(() => setStateFrames(mock, LAMP.dimmer.id))
        .toEqual([frame(LAMP.dimmer.id, 'set_ct 2700')]);
    await expect(row.getByTestId('ct-chip-warm')).toHaveAttribute('aria-pressed', 'true');
});

test('the RGB lamp changes mode only at the echo', async ({ page, mock }, testInfo) => {
    await openLounge(page);
    const row = ioRow(page, LAMP.rgb.name);
    await row.getByRole('button', { name: /colou?r/i }).first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByTestId('color-mode-color')).toHaveAttribute('aria-pressed', 'true');

    await mock.latency(SLOW_ECHO_MS);
    await dialog.getByTestId('color-mode-temp').click();
    await expect
        .poll(() => setStateFrames(mock, LAMP.rgb.id))
        .toEqual([frame(LAMP.rgb.id, 'set_ct 3200')]);
    // Not yet: the shown mode is the server's.
    await expect(dialog.getByTestId('color-mode-color')).toHaveAttribute('aria-pressed', 'true');
    await expect(dialog.getByTestId('color-mode-temp')).not.toHaveAttribute('aria-pressed', 'true');
    // The held echo lands: only now does the shown mode follow.
    await expect(dialog.getByTestId('color-mode-temp')).toHaveAttribute('aria-pressed', 'true');
    await mock.latency(0);
    await shoot(page, testInfo, dialog, 'rgb-white');
});

test('narrow bounds replace the overflowing chips', async ({ page }, testInfo) => {
    await openLounge(page);
    const row = ioRow(page, LAMP.narrow.name);
    await expand(row);
    await expect(row.getByTestId('ct-chip-min')).toBeVisible();
    await expect(row.getByTestId('ct-chip-max')).toBeVisible();
    await shoot(page, testInfo, row, 'narrow-bounds');
});

test('an unknown value shows a skeleton and keeps the chips active', async ({ page }, testInfo) => {
    await openLounge(page);
    const row = ioRow(page, LAMP.unknown.name);
    await expand(row);
    await expect(row.getByTestId('ct-skeleton')).toBeVisible();
    await expect(row.getByTestId('ct-chip-warm')).toBeEnabled();
    await shoot(page, testInfo, row, 'unknown');
});
