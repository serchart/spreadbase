import { sql } from '@spreadbase/server';
import { ValidationError } from '../../../common/errors.js';
import { productsSheet } from './products.sheet.js';

const RETURNING = 'id, name, sku, price, stock, status, image_url, owner_id, launch_date, restocked_at';

/**
 * Servicio de productos.
 * @typedef {import('../../orchestrator/orchestrator.js').default} Orchestrator
 */
class ProductsService {
	/**
	 * @param {Orchestrator} orchestrator
	 */
	constructor(orchestrator) {
		this.services = orchestrator;
		this.pool = orchestrator.pool;

		/**
		 * La hoja, de la base de SpreadBase (`sb.createSheet`, SB-44). Tres piezas:
		 * - LECTURA: `view(ctx)`, el `select` de cada persona. «demo» ve todo;
		 *   cualquier otro usuario (cabecera `x-user`), solo sus productos. La
		 *   librería lee de él con `WITH t AS (…)` y le pone encima filtros,
		 *   búsqueda, orden y página. Sin usuario, lanza: nunca la tabla entera.
		 * - HANDLERS: la escritura de dominio. Se ejecutan DENTRO de la
		 *   transacción, con su conexión (`ctx.tx.db`). El candado va sobre
		 *   `table`.
		 * - MOTOR: la hoja, con las reglas del lote.
		 */
		this.sheet = orchestrator.sb.createSheet({
			// La columna «Responsable» usa el lookup que define el módulo de usuarios.
			...productsSheet({ users: orchestrator.usersService }),
			table: 'products', // aquí bloquea (FOR UPDATE) y escribe la fuente
			view: (ctx) => {
				const user = ctx.user;
				if (!user?.id) throw new Error('products: la vista necesita el usuario');
				return user.id === 'demo' ? sql`select * from v_products` : sql`select * from v_products p where p.owner_id = ${user.id}`;
			},
			handlers: {
				insertMany: (items, ctx) => this.insertMany(items, ctx),
				updateMany: (items, ctx) => this.updateMany(items, ctx),
				deleteMany: (items, ctx) => this.deleteMany(items, ctx)
			}
		});
	}

	// ========================================
	// CONSULTAS (SB-44): el panel de consulta y los resultados
	// ========================================

	/**
	 * Las tres lecturas de una consulta (`POST /api/postgres/products/sheet/query`).
	 * Aquí una app de verdad revisa el SQL antes de ejecutarlo (en Aggy, QRY1:
	 * `analyzeSql` decide si es editable y `getScopedSql` lo acota). En este
	 * ejemplo local: un texto que empieza con `select` o `with` es un
	 * resultado de solo lectura (`sb.query`); cualquier otro es una condición
	 * sobre la hoja (`sheet.query`), que sigue editable.
	 *
	 * @param {import('@spreadbase/server').QueryRequest} request
	 * @param {Record<string, unknown>} ctx
	 */
	async runQuery(request, ctx) {
		const state = { sort: request.sort, columnFilters: request.columnFilters, search: request.search };
		const statement = sql.unsafe(request.sql); // ← revisado por la app (en Aggy, QRY1)
		if (!/^\s*(select|with)\b/i.test(request.sql)) {
			if (request.op === 'page') return this.sheet.query(statement, { ...state, offset: request.offset, limit: request.limit }, ctx);
			if (request.op === 'values') return this.sheet.queryValues(statement, request.field, state, ctx);
			return this.sheet.queryPosition(statement, request.id, state, ctx);
		}
		if (request.op === 'page') return this.services.sb.query(statement, { ...state, offset: request.offset, limit: request.limit });
		if (request.op === 'values') return this.services.sb.queryValues(statement, request.field, state);
		throw new ValidationError('Un resultado de solo lectura no tiene «Ir a la fila»');
	}

	// ========================================
	// ESCRITURA DE DOMINIO (handlers de la hoja)
	// ========================================
	//
	// Reciben SOLO lo que ya pasó la validación de columnas y la concurrencia:
	// no hay conflictos que revisar aquí. Escriben con `ctx.tx.db`, la conexión
	// de la transacción: si lanzan, el lote entero se deshace.

	/**
	 * Altas desde la hoja.
	 * @param {{ values: Record<string, unknown> }[]} items
	 * @param {{ tx: { db: import('pg').PoolClient }, user?: { id: string } }} ctx
	 */
	async insertMany(items, { tx, user }) {
		const created = [];
		for (const { values } of items) {
			this.#checkActivation(values);
			const { rows } = await tx.db.query(
				`INSERT INTO products (id, name, sku, price, stock, status, image_url, owner_id, launch_date, restocked_at, updated_by)
				 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
				 RETURNING ${RETURNING}`,
				[
					`prd_${crypto.randomUUID().slice(0, 8)}`,
					values.name,
					values.sku,
					values.price,
					values.stock ?? 0,
					values.status,
					values.image_url ?? null,
					values.owner_id,
					values.launch_date ?? null,
					values.restocked_at ?? null,
					user?.id ?? null
				]
			);
			created.push(rows[0]);
		}
		return created;
	}

	/**
	 * Ediciones desde la hoja. `row` es la fila tal como está ahora (ya
	 * bloqueada); `values`, solo los campos que cambian.
	 * @param {{ id: string, values: Record<string, unknown>, row: Record<string, unknown> }[]} items
	 */
	async updateMany(items, { tx, user }) {
		const updated = [];
		for (const { id, values, row } of items) {
			this.#checkActivation({ ...row, ...values });

			// Efecto de dominio: el historial de precios, en la misma transacción.
			if ('price' in values) {
				await tx.db.query(
					`INSERT INTO price_history (product_id, old_price, new_price, changed_by) VALUES ($1, $2, $3, $4)`,
					[id, row.price, values.price, user?.id ?? null]
				);
			}

			// Los nombres de campo vienen de la definición de la hoja: el motor ya
			// rechazó cualquier columna que no sea escribible.
			const fields = Object.keys(values);
			const set = fields.map((f, i) => `${f} = $${i + 2}`).join(', ');
			const { rows } = await tx.db.query(
				`UPDATE products SET ${set}, updated_by = $${fields.length + 2}
				 WHERE id = $1 RETURNING ${RETURNING}`,
				[id, ...fields.map((f) => values[f]), user?.id ?? null]
			);
			// Sin rowVersion: Sheet relee la fila y la fuente calcula su huella nueva.
			updated.push(rows[0]);
		}
		return updated;
	}

	/**
	 * «Eliminar» en la hoja es borrado lógico: la fila sale de la vista.
	 * @param {{ id: string }[]} items
	 */
	async deleteMany(items, { tx, user }) {
		await tx.db.query(`UPDATE products SET deleted_at = now(), updated_by = $2 WHERE id = ANY($1)`, [
			items.map((i) => i.id),
			user?.id ?? null
		]);
	}

	/** Regla de negocio: no se activa un producto sin existencias. */
	#checkActivation(product) {
		if (product.status === 'active' && !(Number(product.stock) > 0)) {
			throw new ValidationError(`«${product.name}» no se puede activar sin existencias`);
		}
	}

	// ========================================
	// USO NORMAL DEL SERVICIO (fuera de la hoja)
	// ========================================
	//
	// Los mismos datos, usados por otras partes de la app (un worker, otro
	// servicio). `db` por defecto es el pool; dentro de una transacción ajena,
	// quien llama pasa la suya. La hoja se entera igual: cambia la huella.

	async findById(id, { db = this.pool } = {}) {
		const { rows } = await db.query(`SELECT ${RETURNING} FROM products WHERE id = $1`, [id]);
		return rows[0] ?? null;
	}

	/** Historial de precios de un producto. */
	async priceHistory(id, { db = this.pool } = {}) {
		const { rows } = await db.query(
			`SELECT old_price, new_price, changed_by, changed_at FROM price_history WHERE product_id = $1 ORDER BY changed_at DESC`,
			[id]
		);
		return rows;
	}

	/** Lo llamaría el worker de inventario cuando llega mercancía. */
	async addStock(id, quantity, { db = this.pool } = {}) {
		await db.query(`UPDATE products SET stock = stock + $2 WHERE id = $1`, [id, quantity]);
	}
}

export default ProductsService;
