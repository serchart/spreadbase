/**
 * Una celda que llena otras (`fills`, SB-46), el menú propio de la fila (`rowMenu`, SB-47) y llegar a una celda con su
 * editor abierto. En la hoja sin servidor de los ejemplos.
 */
import { describe, expect, it } from 'vitest';
import { browserHarness } from '../support/browser.ts';
import { FRONT_URL } from '../support/env.ts';
import { GridPage } from '../support/grid.ts';

const { user } = browserHarness();

async function open() {
	const u = await user('A');
	const grid = await new GridPage(u.page).open(`${FRONT_URL}/local`);
	return { ...u, grid };
}

describe('llenar celdas y menú de la fila', () => {
	it('LL-1 · marcar pagado llena lo pagado, a la vista, y un solo deshacer regresa las dos', async () => {
		const { grid } = await open();
		const row = grid.rows().first();
		const before = [await grid.text(row, 'Estatus'), await grid.text(row, 'Pagado')];
		const y = 0;
		await grid.setField(y, 'Estatus', 'chg_pagado');
		await expect.poll(() => grid.text(row, 'Pagado')).toBe(await grid.text(row, 'Importe'));
		expect(await grid.state(row, 'Pagado')).toContain('oc-cell-dirty');
		await grid.toolbar('Deshacer');
		await expect.poll(async () => [await grid.text(row, 'Estatus'), await grid.text(row, 'Pagado')]).toEqual(before);
	});

	it('LL-2 · una opción propia del menú de la fila', async () => {
		const { grid, page } = await open();
		const total = await grid.rows().count();
		const row = grid.rows().nth(1);
		const notes = await grid.text(row, 'Folio');
		await grid.cell(row, 'Folio').click({ button: 'right' });
		await page.getByText('Duplicar cargo').click();
		await expect.poll(() => grid.rows().count()).toBe(total + 1);
		expect(await grid.text(grid.rows().nth(2), 'Folio')).toBe(notes);
		await grid.toolbar('Deshacer');
		await expect.poll(() => grid.rows().count()).toBe(total);
	});

	it('LL-3 · el texto de una celda con lista no sale cortado: su caja mide más que la línea', async () => {
		const { page } = await open();
		const text = page.locator('.oc-grid__sheet .oc-picker__text').first();
		const m = await text.evaluate((el) => ({ box: el.clientHeight, font: parseFloat(getComputedStyle(el).fontSize) }));
		expect(m.box).toBeGreaterThanOrEqual(m.font * 1.4);
	});
});
