/**
 * Mover filas (SB-45): con `allowReorder` el orden es parte de los datos. Se arrastra desde el agarre junto al número,
 * con ⌥↑/↓ o desde el menú; cuenta como cambio pendiente, se deshace y se guarda. Sin la opción, nada se mueve.
 */
import type { Page } from 'playwright';
import { describe, expect, it } from 'vitest';
import { browserHarness } from '../support/browser.ts';
import { FRONT_URL } from '../support/env.ts';
import { GridPage, uiButton } from '../support/grid.ts';

const { user } = browserHarness();

async function open(path: string) {
	const u = await user('A');
	const grid = await new GridPage(u.page).open(`${FRONT_URL}${path}`);
	return { ...u, grid };
}

const ids = (page: Page, n = 5) =>
	page.locator('.oc-grid__sheet tbody tr td:nth-child(2)').evaluateAll((tds, n) => tds.slice(0, n).map((td) => td.textContent!.trim()), n);

/** Arrastra por la celda del número: `x` desde su borde izquierdo. Suelta en la mitad baja de la fila destino. */
async function drag(page: Page, from: number, to: number, x = 8, release = true) {
	const cell = (i: number) => page.locator('.oc-grid__sheet tbody tr').nth(i).locator('td').first().boundingBox();
	const [a, b] = [(await cell(from))!, (await cell(to))!];
	const px = x < 0 ? a.x + a.width + x : a.x + x;
	await page.mouse.move(px, a.y + a.height / 2);
	await page.mouse.down();
	await page.mouse.move(px, b.y + b.height * (to > from ? 0.8 : 0.2), { steps: 10 });
	if (release) await page.mouse.up();
}

describe('mover filas (SB-45)', () => {
	it('M-1 · arrastrar mueve la fila; editar después cae en la fila que se ve; deshacer la regresa; guardar conserva el orden', async () => {
		const { page, grid, shot } = await open('/local');
		const before = await ids(page);
		await drag(page, 1, 3, 8, false);
		expect(await page.locator('tr.oc-drop-after').count()).toBe(1);
		await shot('arrastrando');
		await page.mouse.up();
		const moved = [before[0], before[2], before[3], before[1], before[4]];
		await expect.poll(() => ids(page)).toEqual(moved);
		expect(await page.locator('.oc-drop-after, .oc-drop-before, .oc-row-moving').count()).toBe(0);

		// Lo editado es de la fila que se ve, no de la que estaba ahí.
		await grid.editText(4, 'Notas', 'va con la movida');
		await grid.toolbar('Deshacer');
		await grid.toolbar('Deshacer');
		await expect.poll(() => ids(page)).toEqual(before);
		await grid.toolbar('Rehacer');
		await grid.toolbar('Rehacer');
		await expect.poll(() => ids(page)).toEqual(moved);

		expect(await grid.save()).toContain('Cambios guardados');
		await grid.closeDialog();
		await expect.poll(() => ids(page)).toEqual(moved);
		expect(await grid.text(grid.row(4), 'Notas')).toBe('va con la movida');
		await expect.poll(() => uiButton(page, 'Guardar').first().isDisabled()).toBe(true);
	});

	it('M-2 · solo mover ya se puede guardar o cancelar; Escape cancela el arrastre', async () => {
		const { page, grid } = await open('/local');
		const before = await ids(page);
		await drag(page, 3, 0, 8, false);
		await page.keyboard.press('Escape');
		await page.mouse.up();
		expect(await ids(page)).toEqual(before);
		expect(await uiButton(page, 'Guardar').first().isDisabled()).toBe(true);

		await drag(page, 3, 0);
		await expect.poll(() => ids(page)).toEqual([before[3], before[0], before[1], before[2], before[4]]);
		expect(await uiButton(page, 'Guardar').first().isDisabled()).toBe(false);
		await grid.toolbar('Cancelar');
		await expect.poll(() => ids(page)).toEqual(before);
		expect(await uiButton(page, 'Guardar').first().isDisabled()).toBe(true);
	});

	it('M-3 · ⌥↓ y ⌥↑ mueven la fila seleccionada, varias veces seguidas', async () => {
		const { page } = await open('/local');
		const before = await ids(page);
		await page.locator('.oc-grid__sheet tbody tr').nth(0).locator('td').nth(1).click();
		await page.keyboard.press('Alt+ArrowDown');
		await page.waitForTimeout(150);
		await page.keyboard.press('Alt+ArrowDown');
		await expect.poll(() => ids(page)).toEqual([before[1], before[2], before[0], before[3], before[4]]);
		await page.keyboard.press('Alt+ArrowUp');
		await expect.poll(() => ids(page)).toEqual([before[1], before[0], before[2], before[3], before[4]]);
	});

	it('M-4 · sin allowReorder no hay agarre, y el arrastre propio de jspreadsheet no mueve filas ni columnas', async () => {
		const { page } = await open('/cases');
		const before = await ids(page);
		await drag(page, 1, 3);
		await drag(page, 1, 3, -2);
		expect(await ids(page)).toEqual(before);

		const heads = () => page.locator('.oc-grid__sheet thead tr').last().locator('td').allInnerTexts();
		const titles = await heads();
		const box = (i: number) => page.locator('.oc-grid__sheet thead tr').last().locator('td').nth(i).boundingBox();
		const [a, b] = [(await box(2))!, (await box(4))!];
		await page.mouse.move(a.x + a.width / 2, a.y + a.height - 2);
		await page.mouse.down();
		await page.mouse.move(b.x + b.width / 2, b.y + b.height - 2, { steps: 10 });
		await page.mouse.up();
		expect(await heads()).toEqual(titles);
	});
});
