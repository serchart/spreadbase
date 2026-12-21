import { types } from '@spreadbase/server';
import { uploadsFor } from '../../../../../common/uploads.ts';

/**
 * Definición de la hoja: lo que valida el servidor y lo que pinta el cliente.
 * Un campo de cada tipo.
 *
 * Es una función porque la columna «Responsable» depende de otro módulo: recibe
 * el servicio de usuarios en lugar de importarlo (`03-lookup.md` §3).
 *
 * @param {{ users: import('../users/users.service.js').default }} deps
 */
export const productsSheet = ({ users }) => ({
	id: 'products',
	idField: 'id',
	allowInsert: true,
	allowDelete: true,
	policy: 'merge',
	columns: {
		id: { type: types.TEXT, label: 'ID', width: 100 },
		// Se pega una URL o se sube la foto (SB-30).
		image_url: { type: types.IMAGE, label: 'Foto', width: 60, upload: { storage: uploadsFor('products'), maxSize: '1mb' } },
		name: { type: types.TEXT, label: 'Nombre', required: true, maxLength: 160, searchable: true, width: 220 },
		sku: {
			type: types.TEXT,
			label: 'SKU',
			required: true,
			pattern: '^[A-Z0-9-]{4,20}$',
			patternMessage: 'Mayúsculas, números y guiones (4 a 20)',
			searchable: true,
			width: 110
		},
		owner_id: {
			type: types.LOOKUP,
			label: 'Responsable',
			required: true,
			width: 200,
			lookup: users.lookup,
			// Su foto antes del nombre; sin foto o rota, sus iniciales (SB-29).
			avatar: { image: 'avatar', initials: true }
		},
		price: { type: types.NUMBER, label: 'Precio', required: true, min: 0, precision: 2, prefix: '$', thousands: true, width: 120 },
		stock: { type: types.NUMBER, label: 'Existencias', min: 0, width: 100 },
		status: {
			type: types.SELECT,
			label: 'Estado',
			required: true,
			width: 120,
			options: [
				// Un ícono por opción (SB-39): la página registra cuál es cuál.
				{ value: 'draft', label: 'Borrador', icon: 'pencil-line' },
				{ value: 'active', label: 'Activo', icon: 'circle-check' },
				{ value: 'paused', label: 'Pausado', icon: 'circle-pause' }
			]
		},
		launch_date: { type: types.DATE, label: 'Lanzamiento', width: 120 },
		restocked_at: { type: types.DATETIME, label: 'Último surtido', width: 150 }
	}
});
