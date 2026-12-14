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

test.beforeEach(async ({ mock }) => {
    await mock.reset();
});

test('the dimmer sends set_ct on release only and shows the echo', async ({ page, mock }) => {
    await openLounge(page);
    const row = ioRow(page, LAMP.dimmer.name);
    await expect(row.getByTestId('ct-summary')).toContainText('3200');

    await expand(row);
    const slider = row.getByRole('slider', { name: `Color temperature of ${LAMP.dimmer.name}` });
    await expect(slider).toHaveValue('3200');

    await mock.latency(SLOW_ECHO_MS);
    await slider.press('End');
    await expect
        .poll(() => setStateFrames(mock, LAMP.dimmer.id))
        .toEqual([frame(LAMP.dimmer.id, 'set_ct 6500')]);
    // The released slider keeps its position, but the summary and the chips
    // only follow the server: the echo is still held back.
    await expect(row.getByTestId('ct-value')).toContainText('6500');
    await expect(row.getByTestId('ct-summary')).toContainText('3200');
    await expect(row.getByTestId('ct-chip-cold')).toHaveAttribute('aria-pressed', 'false');
    // The echo comes back through mireds (6500 -> 6494) and still lights Cold.
    await expect(row.getByTestId('ct-summary')).toContainText('6494');
    await expect(row.getByTestId('ct-chip-cold')).toHaveAttribute('aria-pressed', 'true');
    await mock.latency(0);
});

test('a preset chip sends its kelvin and lights up on the mired-rounded echo', async ({ page, mock }) => {
    await openLounge(page);
    const row = ioRow(page, LAMP.dimmer.name);
    await expand(row);
    await row.getByTestId('ct-chip-warm').click();
    await expect
        .poll(() => setStateFrames(mock, LAMP.dimmer.id))
        .toEqual([frame(LAMP.dimmer.id, 'set_ct 2700')]);
    await expect(row.getByTestId('ct-summary')).toContainText('2703');
    await expect(row.getByTestId('ct-chip-warm')).toHaveAttribute('aria-pressed', 'true');
});

test('the RGB lamp changes mode only at the echo', async ({ page, mock }) => {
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
});

test('narrow bounds replace the overflowing chips', async ({ page }) => {
    await openLounge(page);
    const row = ioRow(page, LAMP.narrow.name);
    await expand(row);
    await expect(row.getByTestId('ct-chip-min')).toBeVisible();
    await expect(row.getByTestId('ct-chip-max')).toBeVisible();
});

test('an unknown value shows a skeleton and keeps the chips active', async ({ page }) => {
    await openLounge(page);
    const row = ioRow(page, LAMP.unknown.name);
    await expand(row);
    await expect(row.getByTestId('ct-skeleton')).toBeVisible();
    await expect(row.getByTestId('ct-chip-warm')).toBeEnabled();
});

test('the RGB row swatch is a disc in Color mode and a tinted square in White mode', async ({
    page,
}) => {
    await openLounge(page);
    const row = ioRow(page, LAMP.rgb.name);
    await expect(row.locator('.light-rgb-io__swatch--white')).toHaveCount(0);

    await row.getByRole('button', { name: /colou?r/i }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByTestId('color-mode-temp').click();
    await expect(dialog.getByTestId('color-mode-temp')).toHaveAttribute('aria-pressed', 'true');
    await dialog.getByRole('button', { name: /close/i }).click();
    await expect(row.locator('.light-rgb-io__swatch--white')).toHaveCount(1);
});

test('an off CT lamp keeps its row and its controls', async ({ page, mock }) => {
    await openLounge(page);
    const row = ioRow(page, LAMP.unknown.name);
    await expect(row.locator('.state-icon--on')).toHaveCount(0);

    await expand(row);
    await expect(row.getByTestId('ct-chip-warm')).toBeEnabled();
    await row.getByTestId('ct-chip-warm').click();
    await expect
        .poll(() => setStateFrames(mock, LAMP.unknown.id))
        .toEqual([frame(LAMP.unknown.id, 'set_ct 2700')]);
    // The server turns the lamp on with the echo.
    await expect(row.locator('.state-icon--on')).toHaveCount(1);
});

test('the active mode segment sends nothing when clicked again', async ({ page, mock }) => {
    await openLounge(page);
    await ioRow(page, LAMP.rgb.name).getByRole('button', { name: /colou?r/i }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByTestId('color-mode-color').click();
    await dialog.getByTestId('color-mode-temp').click();
    await expect(dialog.getByTestId('color-mode-temp')).toHaveAttribute('aria-pressed', 'true');
    await dialog.getByTestId('color-mode-temp').click();
    // The probe is another round trip: once its echo is in, an earlier
    // duplicate would be in the log too.
    await dialog.getByTestId('ct-chip-warm').click();
    await expect(dialog.getByTestId('ct-chip-warm')).toHaveAttribute('aria-pressed', 'true');
    expect((await setStateFrames(mock, LAMP.rgb.id)).map((f) => f?.data?.value)).toEqual([
        'set_ct 3200',
        'set_ct 2700',
    ]);
});

for (const [lang, locale, warm, cold] of [
    ['en', 'en-US', 'Warm', 'Cold'],
    ['fr', 'fr-FR', 'Chaud', 'Froid'],
] as const) {
    test.describe(`rail captions on a narrow screen (${lang})`, () => {
        test.use({ locale, viewport: { width: 360, height: 740 } });

        // Kelvin as a bare number, one line, the two captions apart.
        async function expectCaptions(page: Page, scope: Locator, min: string, max: string): Promise<void> {
            const caps = scope.locator('.ct__caps > span');
            await expect(caps).toHaveCount(2);
            await expect(caps.nth(0)).toHaveText(`${warm} ${min}`);
            await expect(caps.nth(1)).toHaveText(`${cold} ${max}`);
            const [a, b] = await caps.evaluateAll((els) =>
                els.map((el) => {
                    const r = el.getBoundingClientRect();
                    return { top: r.top, left: r.left, right: r.right, height: r.height };
                }),
            );
            const lineHeight = await caps
                .first()
                .evaluate((el) => parseFloat(getComputedStyle(el).lineHeight) || el.getBoundingClientRect().height);
            expect(b.top).toBe(a.top);
            expect(a.height).toBeLessThanOrEqual(lineHeight + 1);
            expect(a.right).toBeLessThanOrEqual(b.left);
        }

        test('the RGB dialog shows the kelvin of both ends without overlap', async ({ page }) => {
            await openLounge(page);
            await ioRow(page, LAMP.rgb.name).getByRole('button', { name: /colou?r|couleur/i }).first().click();
            const dialog = page.getByRole('dialog');
            await dialog.getByTestId('color-mode-temp').click();
            await expectCaptions(page, dialog, '2200', '6500');
            await expect(dialog.locator('.ct__slider')).toHaveAttribute('aria-valuetext', /kelvins/);
        });

        test('an expanded Dimmer CT row shows the kelvin of both ends', async ({ page }) => {
            await openLounge(page);
            const row = ioRow(page, LAMP.dimmer.name);
            await expand(row);
            await expectCaptions(page, row, '2200', '6500');
        });
    });
}

// Screenshots of every state in both languages, kept by bin/test with ARCHI_SHOT=1.
for (const lang of ['fr', 'en'] as const) {
    test.describe(`screenshots of the states (${lang})`, () => {
        test.use({ locale: lang === 'fr' ? 'fr-FR' : 'en-US' });

        async function shoot(page: Page, testInfo: TestInfo, target: Locator, state: string): Promise<void> {
            // Let the expand and dialog fades finish.
            await page.waitForTimeout(400);
            await target.screenshot({ path: testInfo.outputPath(`ct-${state}-${lang}.png`) });
        }

        test('rows and dialogs', async ({ page, mock }, testInfo) => {
            await openLounge(page);
            const dimmer = ioRow(page, LAMP.dimmer.name);
            await expect(dimmer.getByTestId('ct-summary')).toContainText('3200');
            await shoot(page, testInfo, dimmer, 'dimmer-collapsed');
            await expand(dimmer);
            await shoot(page, testInfo, dimmer, 'dimmer-expanded');

            const narrow = ioRow(page, LAMP.narrow.name);
            await expand(narrow);
            await expect(narrow.getByTestId('ct-chip-min')).toBeVisible();
            await shoot(page, testInfo, narrow, 'narrow-bounds');

            const unknown = ioRow(page, LAMP.unknown.name);
            await expand(unknown);
            await expect(unknown.getByTestId('ct-skeleton')).toBeVisible();
            await shoot(page, testInfo, unknown, 'unknown');

            // D6a: a lamp switched off with a known temperature keeps its row.
            await mock.pushIo(LAMP.dimmer.id, 'false');
            await expect(dimmer.locator('.state-icon--on')).toHaveCount(0);
            await shoot(page, testInfo, dimmer, 'off-known-ct');

            const rgb = ioRow(page, LAMP.rgb.name);
            await shoot(page, testInfo, rgb, 'rgb-swatch-color');
            await rgb.getByRole('button', { name: /colou?r|couleur/i }).first().click();
            const dialog = page.getByRole('dialog');
            await dialog.getByTestId('color-mode-temp').click();
            await expect(dialog.getByTestId('color-mode-temp')).toHaveAttribute('aria-pressed', 'true');
            await shoot(page, testInfo, dialog, 'rgb-white');
            await dialog.getByRole('button', { name: /close|fermer/i }).click();
            await expect(rgb.locator('.light-rgb-io__swatch--white')).toHaveCount(1);
            await shoot(page, testInfo, rgb, 'rgb-swatch-white');
        });

        test('a long lamp name wraps without covering the controls', async ({ page }, testInfo) => {
            await openLounge(page);
            // Mock names are short; stretch one well past +30 % of the longest label.
            // The row is found by name, so it is tagged before the rename.
            await ioRow(page, LAMP.dimmer.name).locator('.io-row__name').evaluate((el) => {
                el.closest('.io-row')?.setAttribute('data-long', '');
                el.textContent = 'Suspension de la grande salle à manger, variateur température de couleur';
            });
            const row = page.locator('.io-row[data-long]');
            await expand(row);
            // Wrapped, not ellipsed: the name grows onto several lines and stays
            // above the expanded controls.
            const name = row.locator('.io-row__name');
            const box = (await name.boundingBox())!;
            const lineHeight = await name.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
            expect(box.height).toBeGreaterThan(lineHeight * 1.5);
            expect(await name.evaluate((el) => getComputedStyle(el).textOverflow)).not.toBe('ellipsis');
            const ct = (await row.locator('.ct').boundingBox())!;
            expect(box.y + box.height).toBeLessThanOrEqual(ct.y);
            await shoot(page, testInfo, row, 'long-name');
        });
    });
}
