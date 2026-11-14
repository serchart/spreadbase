/**
 * Un registro como formulario guardable (`RecordForm`, SB-32), en `/ficha`:
 * un contacto de la hoja del ejemplo básico. Cada prueba usa su propio
 * contacto; la hoja vive en memoria del servidor de ejemplos.
 *
 * Solo lectura (FR-6…FR-9): la hoja de contactos para quien solo consulta
 * (`/api/basic/contacts-viewer`), la opción `readOnly`, la opción
 * `showReadOnly` sobre la vitrina (su «avatar» es de solo lectura) y el aspecto
 * deshabilitado de cada tipo de `Field`.
 */
import type { Page } from 'playwright';
import { describe, expect, it } from 'vitest';
import { browserHarness } from '../support/browser.ts';
import { API_URL, FRONT_URL } from '../support/env.ts';

const { user } = browserHarness();
const BASE = `${API_URL}/api/basic/contacts`;

type Json = Record<string, any>;
const getContact = async (id: string): Promise<Json> => (await fetch(`${BASE}/${id}`)).json();
/** Otro usuario cambia un campo por la API. */
async function change(id: string, field: string, to: unknown) {
	const row = await getContact(id);
	await fetch(`${BASE}/batch`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ updates: [{ id, rowVersion: row.rowVersion, changes: { [field]: { from: row[field], to } } }] })
	});
}

async function open(id: string) {
	const u = await user('A');
	await u.page.goto(`${FRONT_URL}/ficha?id=${id}`);
	await u.page.getByRole('button', { name: 'Guardar' }).waitFor({ timeout: 20_000 });
	return u;
}

/** La ficha con otros parámetros (`sheet`, `readOnly`, `showReadOnly`); `theme`, el tema del ejemplo. */
async function openWith(query: string, theme?: string) {
	const u = await user('A');
	if (theme) await u.page.addInitScript((t) => localStorage.setItem('sb:theme', t), theme);
	await u.page.goto(`${FRONT_URL}/ficha?${query}`);
	await u.page.locator('fieldset').first().waitFor({ timeout: 20_000 });
	return u;
}

/** Los campos de la ficha deshabilitados (su `fieldset`) y los que no. */
const disabledFieldsets = (page: Page) => page.locator('fieldset').evaluateAll((all) => all.map((f) => (f as HTMLFieldSetElement).disabled));
/** Los batch que salen de la página. */
function batches(page: Page) {
	const sent: Json[] = [];
	page.on('request', (r) => r.url().includes('/batch') && sent.push(r.postDataJSON()));
	return sent;
}

const field = (page: Page, label: string) => page.getByLabel(label, { exact: true });
const save = (page: Page) => page.getByRole('button', { name: 'Guardar', exact: true });
/** La hoja vive en memoria entre corridas: valores distintos cada vez. */
const run = Date.now().toString(36);

describe('ficha de un registro (SB-32)', () => {
	it('FR-1 · los campos son las columnas editables de la hoja, con lo guardado; «Guardar» espera un cambio', async () => {
		const row = await getContact('c_00101');
		const { page, shot } = await open('c_00101');
		expect(await page.locator('fieldset legend').allInnerTexts()).toEqual(['Nombre', 'Correo', 'Estado', 'Límite de crédito', 'Cliente desde']);
		expect(await field(page, 'Nombre').inputValue()).toBe(row.name);
		expect(await field(page, 'Correo').inputValue()).toBe(row.email);
		expect(await save(page).isDisabled()).toBe(true);
		await shot('ficha');
	});

	it('FR-2 · cambiar texto y lista y guardar: solo lo cambiado, y queda «Guardado»', async () => {
		const { page } = await open('c_00102');
		const status = (await getContact('c_00102')).status === 'inactive' ? ['Activo', 'active'] : ['Inactivo', 'inactive'];
		await field(page, 'Nombre').fill(`Ficha ${run}`);
		await field(page, 'Estado').click();
		await page.locator('.oc-cell-editor .oc-cell-editor__option').filter({ has: page.getByText(status[0]!, { exact: true }) }).click();
		expect(await save(page).isDisabled()).toBe(false);
		await save(page).click();
		await page.getByRole('status').filter({ hasText: 'Guardado' }).waitFor();
		expect(await getContact('c_00102')).toMatchObject({ name: `Ficha ${run}`, status: status[1] });
		expect(await save(page).isDisabled()).toBe(true);
	});

	it('FR-3 · las reglas de la hoja: un correo inválido se marca y no se envía', async () => {
		const { page } = await open('c_00103');
		const sent: string[] = [];
		page.on('request', (r) => r.url().includes('/batch') && sent.push(r.url()));
		await field(page, 'Correo').fill('no-es-correo');
		await save(page).click();
		await page.getByText('Debe ser un correo válido').waitFor();
		expect(sent).toHaveLength(0);
	});

	it('FR-4 · otro cambió el mismo campo: conflicto; «Guardar lo mío» lo pisa con lo tuyo', async () => {
		const { page } = await open('c_00104');
		await field(page, 'Nombre').fill(`Mío ${run}`);
		await change('c_00104', 'name', `Del otro ${run}`);
		await save(page).click();
		await page.getByRole('alert').filter({ hasText: 'Otra persona cambió Nombre' }).waitFor();
		expect((await getContact('c_00104')).name).toBe(`Del otro ${run}`);
		await page.getByRole('button', { name: 'Guardar lo mío' }).click();
		await page.getByRole('status').filter({ hasText: 'Guardado' }).waitFor();
		expect((await getContact('c_00104')).name).toBe(`Mío ${run}`);
	});

	it('FR-5 · otro cambió otro campo: se combina sin conflicto', async () => {
		const { page } = await open('c_00105');
		await field(page, 'Nombre').fill(`Nombre ${run}`);
		await change('c_00105', 'email', `otro.${run}@ejemplo.mx`);
		await save(page).click();
		await page.getByRole('status').filter({ hasText: 'Guardado' }).waitFor();
		expect(await getContact('c_00105')).toMatchObject({ name: `Nombre ${run}`, email: `otro.${run}@ejemplo.mx` });
		// El formulario queda con lo vigente, incluido lo del otro.
		expect(await field(page, 'Correo').inputValue()).toBe(`otro.${run}@ejemplo.mx`);
	});

	it('FR-6 · quien solo consulta la hoja (ninguna columna editable): todas las visibles, de solo lectura, sin Guardar', async () => {
		const row = await getContact('c_00106');
		const { page, shot } = await openWith('sheet=/api/basic/contacts-viewer&id=c_00106');
		await page.getByText('Solo lectura', { exact: true }).waitFor();
		expect(await page.locator('fieldset legend').allInnerTexts()).toEqual(['Nombre', 'Correo', 'Estado', 'Límite de crédito', 'Cliente desde']);
		expect(await disabledFieldsets(page)).toEqual([true, true, true, true, true]);
		expect(await field(page, 'Nombre').inputValue()).toBe(row.name);
		expect(await field(page, 'Nombre').isDisabled()).toBe(true);
		expect(await field(page, 'Estado').getAttribute('aria-disabled')).toBe('true');
		expect(await page.getByRole('button', { name: 'Guardar', exact: true }).count()).toBe(0);
		// La lista no se abre.
		await field(page, 'Estado').click({ force: true });
		expect(await page.locator('.oc-cell-editor').count()).toBe(0);
		await shot('solo-lectura');
	});

	it('FR-7 · `readOnly: true` sobre una hoja editable: lo mismo, y nada sale al servidor', async () => {
		const { page } = await openWith('id=c_00107&readOnly=1');
		const sent = batches(page);
		await page.getByText('Solo lectura', { exact: true }).waitFor();
		expect(await page.locator('fieldset legend').allInnerTexts()).toEqual(['Nombre', 'Correo', 'Estado', 'Límite de crédito', 'Cliente desde']);
		expect(await disabledFieldsets(page)).toEqual([true, true, true, true, true]);
		expect(await page.getByRole('button', { name: 'Guardar', exact: true }).count()).toBe(0);
		await field(page, 'Cliente desde').click({ force: true });
		expect(await page.locator('.oc-cell-editor').count()).toBe(0);
		expect(sent).toHaveLength(0);
	});

	it('FR-8 · editable: sin opción, igual que antes; con `showReadOnly`, también las de solo lectura, que no se guardan', async () => {
		// La hoja del vendedor: «Límite de crédito» y «Cliente desde» son de solo lectura.
		const plain = await openWith('sheet=/api/basic/contacts-seller&id=c_00108');
		expect(await plain.page.locator('fieldset legend').allInnerTexts()).toEqual(['Nombre', 'Correo', 'Estado']);
		expect(await disabledFieldsets(plain.page)).toEqual([false, false, false]);
		await plain.page.close();

		const row = await getContact('c_00108');
		const { page, shot } = await openWith('sheet=/api/basic/contacts-seller&id=c_00108&showReadOnly=1');
		const sent = batches(page);
		expect(await page.locator('fieldset legend').allInnerTexts()).toEqual(['Nombre', 'Correo', 'Estado', 'Límite de crédito', 'Cliente desde']);
		expect(await disabledFieldsets(page)).toEqual([false, false, false, true, true]);
		expect(await page.getByText('Solo lectura', { exact: true }).count()).toBe(0);
		await shot('show-read-only');
		await field(page, 'Nombre').fill(`Vendedor ${run}`);
		await save(page).click();
		await page.getByRole('status').filter({ hasText: 'Guardado' }).waitFor();
		expect(sent).toHaveLength(1);
		const update = sent[0]!.updates[0];
		expect(Object.keys(update.changes)).toEqual(['name']);
		expect(Object.keys(update.base)).toEqual(['email', 'status']);
		expect(await getContact('c_00108')).toMatchObject({ name: `Vendedor ${run}`, credit_limit: row.credit_limit, since: row.since });
	});

	it('FR-9 · cada tipo de solo lectura se ve deshabilitado: el mismo fondo y cursor que un input deshabilitado, claro y oscuro', async () => {
		const sheets = [
			['vitrina', 'sheet=/api/showcase/customers&id=cus_00042&readOnly=1'],
			['casos', 'sheet=/api/cases&id=case_000001&readOnly=1'],
			['agencias', 'sheet=/api/catalog/agencies&id=ag_3&readOnly=1'],
			['modelos', 'sheet=/api/catalog/models&id=md_1&readOnly=1']
		] as const;
		for (const theme of ['oc-light', 'oc-midnight']) {
			for (const [name, query] of sheets) {
				const { page, shot } = await openWith(query, theme);
				await page.getByText('Solo lectura', { exact: true }).waitFor();
				const looks = await page.locator('fieldset .input').evaluateAll((all) =>
					all.map((el) => {
						const style = getComputedStyle(el);
						return { bg: style.backgroundColor, cursor: style.cursor, color: style.color };
					})
				);
				expect(looks.length).toBeGreaterThan(0);
				// Todos iguales entre sí: texto, número, lista, fecha, fecha-hora, lookup, imagen, archivo,
				// selección múltiple y carpeta.
				for (const look of looks) expect(look).toEqual(looks[0]);
				expect(looks[0]!.cursor).toBe('not-allowed');
				const checkbox = page.locator('fieldset input[type=checkbox]');
				if (await checkbox.count()) expect(await checkbox.isDisabled()).toBe(true);
				await shot(`${name}-${theme}`);
				await page.close();
			}
		}
		const { page } = await openWith('sheet=/api/showcase/customers&id=cus_00042', 'oc-light');
		const editable = await page.locator('fieldset .input').evaluateAll((all) => all.map((el) => getComputedStyle(el).cursor));
		expect(editable.every((c) => c !== 'not-allowed')).toBe(true);
	});
});
