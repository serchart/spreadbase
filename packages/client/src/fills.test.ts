/** `fills` (SB-46): una celda llena otras de su fila, en una sola acción del historial. */
import { expect, it } from 'vitest';
import { GridController } from './GridController.svelte';

const make = async () => {
	const grid = new GridController({
		id: 'fills',
		persist: 'none',
		dataSource: { load: async () => [{ id: 1, label: null, name: null, copy: null }] },
		columns: [
			{ field: 'label', label: 'L', type: 'text', fills: (value, row) => (row.name ? null : { name: String(value ?? '').toLowerCase() }) },
			{ field: 'name', label: 'N', type: 'text', fills: (value) => ({ copy: value }) },
			{ field: 'copy', label: 'C', type: 'text' }
		]
	});
	await grid.load();
	return grid;
};

it('llena, no encadena, y un solo deshacer regresa todo', async () => {
	const grid = await make();
	grid.setCellValue(0, 'label', 'HOLA');
	expect(grid.rows[0]).toMatchObject({ label: 'HOLA', name: 'hola', copy: null });
	grid.undo();
	expect(grid.rows[0]).toMatchObject({ label: null, name: null });
	expect(grid.canUndo).toBe(false);
	grid.redo();
	expect(grid.rows[0]).toMatchObject({ label: 'HOLA', name: 'hola' });
});

it('sin cambio real, o con null, no toca nada', async () => {
	const grid = await make();
	grid.setCellValue(0, 'name', 'x');
	expect(grid.rows[0]).toMatchObject({ copy: 'x' });
	grid.setCellValue(0, 'label', 'Otra');
	expect(grid.rows[0]).toMatchObject({ label: 'Otra', name: 'x' });
});
