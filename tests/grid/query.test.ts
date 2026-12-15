/**
 * Consultas en el navegador (SB-44): la caja de búsqueda, el panel de consulta
 * sobre la hoja de productos (la hoja sigue editable), el resultado de solo
 * lectura (pestaña Reporte) y el aviso de las filas que salen de tu vista al
 * guardar.
 *
 * La búsqueda corre sobre `/cases` (siempre encendido). Lo demás necesita el
 * ejemplo de Postgres (`DATABASE_URL` y `npm run postgres:setup`); si no
 * responde, se omite. Cada prueba deja los productos como estaban.
 */
import type { Locator, Page } from 'playwright';
import { describe, expect, it } from 'vitest';
import { browserHarness } from '../support/browser.ts';
import { api as casesApi } from '../support/api.ts';
import { API_URL, FRONT_URL } from '../support/env.ts';
import { GridPage, uiButton } from '../support/grid.ts';

const SHEET_API = `${API_URL}/api/postgres/products/sheet`;
const available = await fetch(`${SHEET_API}/schema`)
	.then((r) => r.ok)
	.catch(() => false);

const { user } = browserHarness();

type Json = Record<string, any>;
const api = async (path: string, init?: RequestInit, headers: Record<string, string> = {}): Promise<Json> => {
	const res = await fetch(`${SHEET_API}${path}`, { ...init, headers: { 'content-type': 'application/json', ...headers } });
	return res.json();
};
const runQuery = (body: Json) => api('/query', { method: 'POST', body: JSON.stringify(body) });

/** Total de filas del pie: «Filas 1–60 de 12,345». */
async function total(page: Page): Promise<number> {
	const text = await page.locator('.oc-grid__legend').innerText();
	const m = text.match(/de ([\d,]+)/);
	return m ? Number(m[1]!.replace(/,/g, '')) : NaN;
}

const column = (page: Page, grid: GridPage, label: string) =>
	page.locator('.oc-grid__sheet tbody tr').evaluateAll(
		(trs, x) => trs.map((tr) => tr.children[x]?.textContent?.trim() ?? '').filter((t) => t !== ''),
		grid.columns.get(label)!
	);

/** Abre el menú del encabezado de una columna. */
async function menu(page: Page, label: string): Promise<Locator> {
	await page.locator('.oc-grid__sheet thead td').filter({ hasText: new RegExp(`^${label}$`) }).first().hover();
	await page.getByRole('button', { name: new RegExp(`^Ordenar y filtrar «${label}»`) }).first().click();
	const dialog = page.getByRole('dialog', { name: `Ordenar y filtrar «${label}»` });
	await dialog.waitFor();
	return dialog;
}

const searchBox = (page: Page) => page.getByRole('searchbox', { name: 'Buscar en la hoja' });

/** El panel lateral «Consulta» y su editor (CodeMirror). */
const queryPanel = (page: Page) => page.getByRole('complementary', { name: 'Consulta' });
const editor = (page: Page) => queryPanel(page).locator('.cm-content');
const editorText = (page: Page) => editor(page).innerText();

async function openQueryPanel(page: Page) {
	if (!(await queryPanel(page).count())) await uiButton(page, 'Consulta').first().click();
	await editor(page).waitFor();
}

/** Escribe en el editor reemplazando lo que hubiera (⌘A selecciona solo la condición). */
async function typeSql(page: Page, text: string) {
	await editor(page).click();
	await page.keyboard.press('ControlOrMeta+a');
	await page.keyboard.press('Backspace');
	await page.keyboard.insertText(text);
}

describe('búsqueda (SB-44)', () => {
	it('Q-1 · la caja de búsqueda filtra en el servidor y el total coincide con la API', async () => {
		const u = await user('A');
		const grid = await new GridPage(u.page).open(`${FRONT_URL}/cases`);
		const all = await total(u.page);
		await searchBox(u.page).fill('case_0001');
		const expected = (await casesApi(`/api/cases?limit=1&search=case_0001`)).body.total;
		expect(expected).toBeGreaterThan(0);
		expect(expected).toBeLessThan(all);
		await expect.poll(() => total(u.page)).toBe(expected);
		expect((await column(u.page, grid, 'ID')).every((id) => id.includes('case_0001'))).toBe(true);
		await u.shot('busqueda');
		// Escape la quita y vuelve el total completo.
		await searchBox(u.page).press('Escape');
		await expect.poll(() => total(u.page)).toBe(all);
	});
});

describe.skipIf(!available)('panel de consulta sobre la hoja (SB-44)', () => {
	async function openProducts(path = '/postgres') {
		const u = await user('A');
		const grid = await new GridPage(u.page).open(`${FRONT_URL}${path}`);
		return { ...u, grid };
	}

	async function applyCondition(page: Page, text: string) {
		await openQueryPanel(page);
		await typeSql(page, text);
		await page.keyboard.press('ControlOrMeta+Enter');
	}

	it('Q-2 · una condición filtra la hoja, la lista con casillas y el total la respetan, y sigue editable', async () => {
		const { page, grid, shot } = await openProducts();
		const all = await total(page);
		await applyCondition(page, "status = 'paused'");
		const paused = (await runQuery({ op: 'page', sql: "status = 'paused'", offset: 0, limit: 1 })).total;
		expect(paused).toBeGreaterThan(0);
		await expect.poll(() => total(page)).toBe(paused);
		await grid.settle();
		await (grid as any).readColumns();
		expect(new Set(await column(page, grid, 'Estado'))).toEqual(new Set(['Pausado']));
		await shot('condicion');

		// La lista con casillas solo trae lo que deja la condición (P3).
		const dialog = await menu(page, 'Estado');
		const list = dialog.getByRole('region', { name: 'Valores' });
		await list.getByText('Pausado', { exact: true }).waitFor();
		expect(await list.locator('li span.truncate').allTextContents()).toEqual(['Pausado']);
		await page.keyboard.press('Escape');

		// Sigue editable: el nombre de la primera fila se guarda por el /batch de la hoja.
		const firstId = (await column(page, grid, 'ID'))[0]!;
		const before = (await api(`/${firstId}`)).name;
		try {
			const row = grid.rowById(firstId);
			const cell = grid.cell(row, 'Nombre');
			await cell.dblclick();
			await page.locator('.oc-grid__sheet td.editor input').fill(`${before} (consulta)`);
			await page.keyboard.press('Enter');
			const text = await grid.save();
			expect(text).toContain('Cambios guardados');
			await grid.closeDialog();
			expect((await api(`/${firstId}`)).name).toBe(`${before} (consulta)`);
		} finally {
			const now = await api(`/${firstId}`);
			if (now.name !== before) {
				await api('/batch', { method: 'POST', body: JSON.stringify({ updates: [{ id: firstId, rowVersion: now.rowVersion, changes: { name: { from: now.name, to: before } } }] }) });
			}
		}

		// «Quitar» vuelve a la hoja completa.
		await queryPanel(page).getByRole('button', { name: 'Limpiar' }).click();
		await expect.poll(() => total(page)).toBe(all);
	});

	it('Q-3 · la hoja abre ya con una condición, y un SQL que el anfitrión rechaza deja la hoja como estaba', async () => {
		const { page } = await openProducts(`/postgres?where=${encodeURIComponent('stock = 0')}`);
		const empty = (await runQuery({ op: 'page', sql: 'stock = 0', offset: 0, limit: 1 })).total;
		await expect.poll(() => total(page)).toBe(empty);
		await applyCondition(page, 'columna_que_no_existe = 1');
		await expect.poll(() => queryPanel(page).getByRole('alert').innerText()).toContain('columna_que_no_existe');
		expect(await total(page)).toBe(empty);
	});

	it('Q-4 · «Ir a la fila» con una condición llega a la fila correcta', async () => {
		const { page, grid } = await openProducts();
		await applyCondition(page, "status = 'draft'");
		const draft = (await runQuery({ op: 'page', sql: "status = 'draft'", offset: 0, limit: 500 })).rows as Json[];
		expect(draft.length).toBeGreaterThan(100);
		await expect.poll(() => total(page)).toBe(draft.length);
		await grid.settle();
		await (grid as any).readColumns();
		const near = draft[0]!;
		const far = draft[draft.length - 5]!;
		const edit = async (row: Json, suffix: string) => {
			const cell = grid.cell(grid.rowById(row.id), 'Nombre');
			await cell.scrollIntoViewIfNeeded();
			await cell.dblclick();
			await page.locator('.oc-grid__sheet td.editor input').fill(`${row.name}${suffix}`);
			await page.keyboard.press('Enter');
		};
		await edit(near, ' (cerca)');
		await grid.scrollUntil('down', async () => (await grid.rowById(far.id).count()) === 1, 60_000);
		await edit(far, ' (lejos)');
		await grid.scrollUntil('up', async () => (await grid.rowById(near.id).count()) === 1, 60_000);

		await grid.toolbar('Cambios');
		await grid.panelRow(far.id).locator('button[title^="Ir a la fila"]').click();
		await expect.poll(() => grid.inView(far.id), { timeout: 15_000 }).toBe(true);
		expect(await grid.text(grid.rowById(far.id), 'Nombre')).toBe(`${far.name} (lejos)`);
		await grid.panelRow(near.id).locator('button[title^="Ir a la fila"]').click();
		await expect.poll(() => grid.inView(near.id), { timeout: 15_000 }).toBe(true);
	});

	it('Q-5 · guardar un cambio que saca la fila de tu vista pide confirmación; confirmado, la fila sale', async () => {
		const id = 'prd_0002';
		const original = await api(`/${id}`);
		const owner = original.owner_id as string;
		const other = owner === 'usr_0001' ? 'usr_0002' : 'usr_0001';
		const u = await user('A');
		// El dueño del producto: su vista es «solo mis productos».
		await u.page.setExtraHTTPHeaders({ 'x-user': owner });
		const grid = await new GridPage(u.page).open(`${FRONT_URL}/postgres`);
		try {
			const cell = grid.cell(grid.rowById(id), 'Responsable');
			await cell.click();
			await cell.evaluate((td, text) => {
				const data = new DataTransfer();
				data.setData('text/plain', text);
				td.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
			}, other);
			await expect.poll(() => grid.state(grid.rowById(id), 'Responsable')).toContain('dirty');
			const text = await grid.save();
			expect(text).toContain('Dejarás de ver 1 fila');
			expect((await api(`/${id}`)).owner_id).toBe(owner); // no se guardó nada
			await u.shot('confirmar');
			await u.page.locator('dialog[open]').getByRole('button', { name: 'Guardar de todos modos' }).click();
			await expect.poll(async () => (await api(`/${id}`)).owner_id).toBe(other);
			await expect.poll(() => grid.rowById(id).count()).toBe(0);
		} finally {
			const now = await api(`/${id}`);
			if (now.owner_id !== owner) {
				await api('/batch', { method: 'POST', body: JSON.stringify({ updates: [{ id, rowVersion: now.rowVersion, changes: { owner_id: { from: now.owner_id, to: owner } } }] }) });
			}
		}
	});
});

describe.skipIf(!available)('editor del panel «Consulta» (SB-44)', () => {
	it('Q-7 · panel lateral con editor SQL: primera línea fija, números de línea, color, error en línea y marca en el botón', async () => {
		const u = await user('A');
		const { page } = u;
		const grid = await new GridPage(page).open(`${FRONT_URL}/postgres`);
		await openQueryPanel(page);

		// Lateral: a la derecha de la hoja, que sigue visible y usable.
		const [panelBox, sheetBox] = await Promise.all([queryPanel(page).boundingBox(), page.locator('.oc-grid__sheet').boundingBox()]);
		expect(panelBox!.x).toBeGreaterThan(sheetBox!.x + sheetBox!.width - 2);
		expect(sheetBox!.width).toBeGreaterThan(400);

		// Primera línea fija y atenuada; el cursor escribe debajo; no se puede borrar.
		const fixed = queryPanel(page).locator('.cm-line.cm-sb-fixed');
		expect(await fixed.innerText()).toBe('SELECT * FROM products WHERE');
		await page.keyboard.insertText("status = 'paused' and stock > 5");
		await fixed.click();
		await page.keyboard.press('Home');
		for (let i = 0; i < 40; i++) await page.keyboard.press('Backspace');
		expect(await fixed.innerText()).toBe('SELECT * FROM products WHERE');
		await typeSql(page, "status = 'paused'\nand stock > 5");
		expect(await editorText(page)).toBe("SELECT * FROM products WHERE\nstatus = 'paused'\nand stock > 5");
		// Números de línea y color de sintaxis.
		expect(await queryPanel(page).locator('.cm-lineNumbers .cm-gutterElement').allInnerTexts()).toEqual(expect.arrayContaining(['1', '2', '3']));
		expect(await queryPanel(page).locator('.cm-line span').count()).toBeGreaterThan(2);

		// Ctrl+Enter aplica: la hoja se filtra y el panel sigue abierto.
		await page.keyboard.press('ControlOrMeta+Enter');
		const expected = (await runQuery({ op: 'page', sql: "status = 'paused'\nand stock > 5", offset: 0, limit: 1 })).total;
		await expect.poll(() => total(page)).toBe(expected);
		await expect.poll(() => queryPanel(page).count()).toBe(1);

		// El error de Postgres en línea; la hoja no cambia.
		await typeSql(page, 'stok > 5');
		await page.keyboard.press('ControlOrMeta+Enter');
		await expect.poll(() => queryPanel(page).getByRole('alert').innerText()).toMatch(/stok/);
		expect(await total(page)).toBe(expected);

		// Cerrado, el botón «Consulta» marca que hay una condición aplicada.
		await queryPanel(page).getByRole('button', { name: 'Cerrar panel' }).click();
		await expect.poll(() => queryPanel(page).count()).toBe(0);
		expect(await uiButton(page, 'Consulta').first().locator('.status').count()).toBe(1);
		await grid.settle();
	});

	it('Q-8 · capturas del panel a 1440, 1024 y 820 px, en claro y oscuro', async () => {
		for (const scheme of ['oc-light', 'oc-midnight']) {
			for (const width of [1440, 1024, 820]) {
				const u = await user(`${scheme}-${width}`);
				const { page } = u;
				await page.addInitScript((t) => localStorage.setItem('sb:theme', t), scheme);
				await page.setViewportSize({ width, height: 860 });
				await new GridPage(page).open(`${FRONT_URL}/postgres?where=${encodeURIComponent("status = 'paused'")}`);
				await openQueryPanel(page);
				await expect.poll(() => total(page)).toBeGreaterThan(0);
				// El panel no tapa la hoja ni desborda la página, y la barra no se amontona.
				const scroll = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
				expect(scroll).toBeLessThanOrEqual(1);
				const crowd = await page.evaluate(() => {
					const bar = document.querySelector('[role="toolbar"]')!;
					let right = 0;
					for (const el of bar.children[0]!.querySelectorAll('button')) {
						if (el.closest('[inert]')) continue;
						const box = el.getBoundingClientRect();
						if (box.width) right = Math.max(right, box.right);
					}
					const actions = bar.querySelector('[aria-label="Acciones"]')!.getBoundingClientRect();
					return actions.left - right;
				});
				expect(crowd, `barra a ${width}px`).toBeGreaterThanOrEqual(0);
				await page.waitForTimeout(400);
				await u.shot(`panel-${scheme}-${width}`);
			}
		}
	});
});

describe.skipIf(!available)('resultado de solo lectura (SB-44)', () => {
	it('Q-6 · un select libre se ve con sus columnas, ordena, filtra, busca y no se edita', async () => {
		const u = await user('A');
		const { page } = u;
		const grid = await new GridPage(page).open(`${FRONT_URL}/postgres?sheet=report`);
		expect([...grid.columns.keys()]).toEqual(expect.arrayContaining(['status', 'responsable', 'productos', 'inventario']));
		const sql = (await editorText(page)).trim();
		expect(sql).toMatch(/^select p\.status/);
		const expected = (await runQuery({ op: 'page', sql, offset: 0, limit: 1 })).total;
		await expect.poll(() => total(page)).toBe(expected);
		await u.shot('reporte');

		// Lista con casillas de «status» desde el servidor.
		const dialog = await menu(page, 'status');
		const list = dialog.getByRole('region', { name: 'Valores' });
		await list.getByText('active', { exact: true }).waitFor();
		expect(await list.locator('li span.truncate').allTextContents()).toEqual(['active', 'draft', 'paused']);
		await list.getByRole('checkbox', { name: 'Seleccionar todo' }).uncheck();
		await list.locator('li').filter({ has: page.getByText('paused', { exact: true }) }).getByRole('checkbox').check();
		await dialog.getByRole('button', { name: 'Aplicar' }).click();
		const paused = (await runQuery({ op: 'page', sql, offset: 0, limit: 1, columnFilters: [{ field: 'status', op: 'in', values: ['paused'] }] })).total;
		await expect.poll(() => total(page)).toBe(paused);
		expect(new Set(await column(page, grid, 'status'))).toEqual(new Set(['paused']));

		// Búsqueda encima del filtro.
		const someone = (await column(page, grid, 'responsable'))[0]!;
		await searchBox(page).fill(someone);
		const found = (await runQuery({ op: 'page', sql, offset: 0, limit: 1, search: someone, columnFilters: [{ field: 'status', op: 'in', values: ['paused'] }] })).total;
		expect(found).toBeLessThan(paused);
		await expect.poll(() => total(page)).toBe(found);
		expect(await column(page, grid, 'responsable')).toContain(someone);

		// De solo lectura: doble clic no abre editor.
		await grid.cell(grid.row(1), 'productos').dblclick();
		expect(await page.locator('.oc-grid__sheet td.editor input').count()).toBe(0);
	});
});
