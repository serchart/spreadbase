/**
 * La búsqueda de la hoja (SB-44): la búsqueda inicial (`search` de la
 * configuración) entra en cada petición de la fuente remota, y `setSearch` la cambia.
 */
import { describe, expect, it } from 'vitest';
import { GridController } from './GridController.svelte';
import type { PageRequest } from './types';

function controller(search?: string) {
	const requests: PageRequest[] = [];
	const grid = new GridController({
		id: `search-${Math.random()}`,
		columns: [{ field: 'id', label: 'ID', type: 'text' }, { field: 'name', label: 'Nombre', type: 'text' }],
		persist: 'none',
		search,
		dataSource: {
			queryable: true,
			loadPage: async (request) => {
				requests.push(request);
				return { rows: [], total: 0 };
			}
		}
	});
	return { grid, requests };
}

describe('búsqueda (SB-44)', () => {
	it('la búsqueda inicial viaja en la consulta de cada página', async () => {
		const { grid, requests } = controller('honda');
		expect(grid.query.search).toBe('honda');
		await grid.load();
		expect(requests.at(-1)?.search).toBe('honda');
	});

	it('setSearch la cambia y recarga', async () => {
		const { grid, requests } = controller();
		expect(grid.query.search).toBe('');
		await grid.setSearch('byd');
		expect(requests.at(-1)?.search).toBe('byd');
	});
});
