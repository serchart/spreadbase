import { filterKind } from '@spreadbase/core';
import type {
	BatchResult,
	CellValue,
	ColumnFilter,
	ColumnType,
	DistinctValue,
	ListQuery,
	Page,
	QueryColumn,
	QueryColumnType,
	QueryPage,
	Row,
	SheetDefinition
} from '@spreadbase/core';
import type { IdempotencyStore, LeftRow, ReadScope, SheetSource, SheetTx } from './source.ts';
import { Params, isSql, quoteIdent, trimStatement, type Sql } from './sql.ts';
import { SpreadBaseError, ValidationError } from './errors.ts';

/** Lo mínimo de `pg`: la librería no depende de él, recibe el pool de la app. */
export interface Queryable {
	query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; fields?: { name: string; dataTypeID: number }[] }>;
}
export interface PoolLike extends Queryable {
	connect(): Promise<Queryable & { release(): void }>;
}

/**
 * The base `select` of a sheet for the person who asks (SB-44). Written with
 * `sql`…``; the library reads from it as `WITH t AS NOT MATERIALIZED (…)`.
 */
export type ViewFn = (ctx: Record<string, unknown>) => Sql | Promise<Sql>;

/** Lo que es de la base de datos y no de una hoja: lo comparten todas las hojas de un `SpreadBase` (SB-44). */
export interface PostgresBaseOptions {
	/** Pool de `pg` (u otro con `query` y `connect`). La conexión es de la app (SB-2). */
	pool: PoolLike;
	/** Tabla de idempotencia (SB-18). La crea la librería si no existe. Default: `spreadbase_idempotency`. */
	idempotencyTable?: string;
	/** Cuánto se guarda una respuesta idempotente. Default: 24 h. */
	idempotencyTtlHours?: number;
	/**
	 * Collation para ordenar las columnas de texto (`text`, `select`, `lookup`),
	 * p. ej. `es-x-icu`. Sin ella, la de la base: en imágenes con musl (alpine)
	 * ordena por bytes y «Óscar» queda después de «Zoe».
	 */
	collation?: string;
	/**
	 * Cuántas filas hay, para la barra de desplazamiento (SB-35). `exact` cuenta
	 * siempre (`count(*)`). `auto` (default) pregunta primero al planificador: si
	 * estima hasta `exactCountUpTo` filas, cuenta; si son más, devuelve la
	 * estimación. Contar 10 millones de filas en cada página tarda medio segundo;
	 * estimar, milisegundos. `estimate` estima siempre.
	 */
	count?: 'exact' | 'auto' | 'estimate';
	/** Con `count: 'auto'`, hasta cuántas filas estimadas se cuenta exacto. Default: 100 000. */
	exactCountUpTo?: number;
	/**
	 * Desde qué `offset` se pagina con una unión diferida (SB-35): primero los ids
	 * de la página (el salto recorre solo el índice) y luego sus filas. Saltar
	 * 5 millones de filas baja de segundos a décimas. Default: 2 000.
	 */
	deferredJoinFrom?: number;
	/**
	 * Tope de tiempo, en ms, de cada lectura con una condición de
	 * `sheet.query` o de `sb.query` (`statement_timeout`), que además corre en
	 * una transacción de solo lectura (SB-44). Default: 5 000.
	 */
	queryTimeout?: number;
}

export interface PostgresSourceOptions extends PostgresBaseOptions {
	/** Tabla base: aquí se bloquea (`FOR UPDATE`) y se escribe cuando no hay handlers. */
	table: string;
	/**
	 * De dónde lee la hoja. Default: `table`. Un nombre (una vista de Postgres,
	 * la misma para todos) o una función de la petición que devuelve el `select`
	 * de esa persona (SB-44):
	 *
	 *   view: (ctx) => sql`select * from leads_v c where c.branch_id = any(${ctx.user.branches})`
	 *
	 * Debe traer todas las columnas de la hoja con su valor guardado (una
	 * transformada va `readOnly`). Si falta el contexto, la función debe lanzar,
	 * nunca devolver la tabla entera.
	 */
	view?: string | ViewFn;
	/**
	 * Columna de versión que la tabla ya tenga (`updated_at`, `version`). Opcional: sin
	 * ella, `rowVersion` es una huella de las columnas escribibles (SB-4).
	 */
	versionColumn?: string;
	/** Id de una fila nueva cuando no hay handler. Sin él, lo pone la base (DEFAULT). */
	createId?: () => string;
}

const ident = quoteIdent;

/** Minúsculas y sin acentos, en SQL; debe coincidir con `foldSearch` en JS. */
const SQL_FOLD = (expr: string) => `translate(lower(${expr}), 'áéíóúüñàèìòù', 'aeiouunaeiou')`;
const foldSearch = (s: string) =>
	s
		.toLowerCase()
		.replace(/[áà]/g, 'a')
		.replace(/[éè]/g, 'e')
		.replace(/[íì]/g, 'i')
		.replace(/[óò]/g, 'o')
		.replace(/[úùü]/g, 'u')
		.replace(/ñ/g, 'n');

/** Escapa `\`, `%` y `_` para usar un texto literal dentro de `LIKE`. */
const likeLiteral = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Selección múltiple (SB-41), guardada como JSON en `jsonb` (recomendado) o en
 * texto: la lista como `jsonb`, o `[]` si está vacía o no es una lista.
 */
function multiExpr(col: string): string {
	const json = `NULLIF(${col}::text, '')::jsonb`;
	return `(CASE WHEN jsonb_typeof(${json}) = 'array' THEN ${json} ELSE '[]'::jsonb END)`;
}

/**
 * Cómo se agrupa y compara una columna en los filtros (SB-33), igual que
 * `filterValueOf` de core: número como número, fecha-hora por su día, texto
 * vacío como NULL.
 */
function filterExpr(col: string, type: ColumnType | undefined): string {
	switch (type) {
		case 'number':
			return `${col}::float8`;
		case 'date':
			return `${col}::text`;
		case 'datetime':
			return `${col}::date::text`;
		case 'boolean':
			return `${col}::text`;
		default:
			return `NULLIF(${col}::text, '')`;
	}
}

/**
 * Un filtro de columna (SB-33) en SQL. La regla de referencia es
 * `matchesFilter` de core (la usa la fuente en memoria): mismo trato de
 * vacíos, acentos, mayúsculas y días.
 */
function filterClause(filter: ColumnFilter, type: ColumnType, param: (value: unknown) => string): string {
	const col = ident(filter.field);
	const kind = filterKind(type);
	// Selección múltiple (SB-41): «contiene alguna de» las elegidas (`?|`); vacía = sin ninguna.
	if (type === 'multiselect') {
		const list = multiExpr(col);
		const none = `${list} = '[]'::jsonb`;
		if (filter.op === 'empty') return none;
		if (filter.op === 'not_empty') return `NOT (${none})`;
		if (filter.op !== 'in') return 'false';
		const values = filter.values ?? [];
		const present = values.filter((v) => v !== null).map(String);
		const parts: string[] = [];
		if (present.length) parts.push(`${list} ?| ${param(present)}::text[]`);
		if (values.some((v) => v === null)) parts.push(none);
		return parts.length ? `(${parts.join(' OR ')})` : 'false';
	}
	const expr = filterExpr(col, type);
	const blank = `${expr} IS NULL`;
	switch (filter.op) {
		case 'empty':
			return blank;
		case 'not_empty':
			return `${expr} IS NOT NULL`;
		case 'in': {
			const values = filter.values ?? [];
			const present = values.filter((v) => v !== null).map((v) => (typeof v === 'number' ? String(Number(v)) : String(v)));
			const parts: string[] = [];
			if (present.length) parts.push(`${expr}::text = ANY(${param(present)})`);
			if (values.some((v) => v === null)) parts.push(blank);
			return parts.length ? `(${parts.join(' OR ')})` : 'false';
		}
	}
	if (kind === 'text') {
		const text = SQL_FOLD(`${col}::text`);
		const needle = foldSearch(String(filter.value ?? ''));
		const like = (pattern: string) => `${text} LIKE ${param(pattern)}`;
		switch (filter.op) {
			case 'eq':
				return `(${expr} IS NOT NULL AND ${text} = ${param(needle)})`;
			case 'ne':
				return `(${blank} OR ${text} <> ${param(needle)})`;
			case 'contains':
				return `(${expr} IS NOT NULL AND ${like(`%${likeLiteral(needle)}%`)})`;
			case 'not_contains':
				return `(${blank} OR NOT ${like(`%${likeLiteral(needle)}%`)})`;
			case 'starts':
				return `(${expr} IS NOT NULL AND ${like(`${likeLiteral(needle)}%`)})`;
			case 'ends':
				return `(${expr} IS NOT NULL AND ${like(`%${likeLiteral(needle)}`)})`;
			default:
				return 'false';
		}
	}
	// Número o fecha: se compara el valor tipado (la fecha-hora, por su día).
	const typed = kind === 'number' ? `${col}::numeric` : `${col}::date`;
	const cast = kind === 'number' ? 'numeric' : 'date';
	const v = (value: unknown) => `${param(String(value))}::${cast}`;
	switch (filter.op) {
		case 'eq':
			return `${typed} = ${v(filter.value)}`;
		case 'ne':
			return `(${col} IS NULL OR ${typed} <> ${v(filter.value)})`;
		case 'gt':
			return `${typed} > ${v(filter.value)}`;
		case 'gte':
			return `${typed} >= ${v(filter.value)}`;
		case 'lt':
			return `${typed} < ${v(filter.value)}`;
		case 'lte':
			return `${typed} <= ${v(filter.value)}`;
		case 'between':
			return `${typed} BETWEEN ${v(filter.value)} AND ${v(filter.value2)}`;
		default:
			return 'false';
	}
}

/** Lo que hace falta saber de una columna para filtrar y buscar en ella. */
interface ColumnInfo {
	type: ColumnType;
	searchable?: boolean;
}

/**
 * The condition of `sheet.query` (SB-44), wrapped: between parentheses and
 * line breaks, so a `-- comment` at its end cannot cut the rest and an
 * `a or b` cannot escape the UI filters. Written without the word WHERE.
 */
function conditionText(where: Sql, p: Params): string {
	if (!isSql(where)) throw new TypeError('sheet.query: the condition must be sql`…`');
	const fragment = trimStatement(where);
	if (/^\s*where\b/i.test(fragment.strings[0]!)) throw new ValidationError('Escribe la condición sin WHERE');
	return `(\n${p.text(fragment)}\n)`;
}

/**
 * WHERE de filtros fijos, filtros por columna, búsqueda y la condición de
 * `sheet.query`, con sus parámetros en `p`.
 */
function whereText(
	query: ListQuery,
	columns: Map<string, ColumnInfo>,
	p: Params,
	options: { idField?: string; where?: Sql } = {}
): string {
	const clauses: string[] = [];
	if (options.where) clauses.push(conditionText(options.where, p));
	for (const [field, values] of Object.entries(query.fixedFilters ?? {})) {
		if (!columns.has(field) || values.length === 0) continue;
		// Selección múltiple (SB-41): la fila pasa si tiene alguno de los valores.
		if (columns.get(field)!.type === 'multiselect') clauses.push(`${multiExpr(ident(field))} ?| ${p.add(values)}::text[]`);
		else clauses.push(`${ident(field)}::text = ANY(${p.add(values)})`);
	}
	for (const filter of query.columnFilters ?? []) {
		const info = columns.get(filter.field);
		if (info) clauses.push(filterClause(filter, info.type, (v) => p.add(v)));
	}
	const needle = foldSearch((query.search ?? '').trim());
	if (needle) {
		const all = [...columns.entries()];
		const marked = all.filter(([, c]) => c.searchable).map(([f]) => f);
		const fields = marked.length ? marked : all.filter(([, c]) => c.type === 'text').map(([f]) => f);
		const pattern = p.add(`%${needle}%`);
		const list = options.idField ? [options.idField, ...fields.filter((f) => f !== options.idField)] : fields;
		const any = list.map((f) => `${SQL_FOLD(`${ident(f)}::text`)} LIKE ${pattern}`);
		clauses.push(any.length ? `(${any.join(' OR ')})` : 'false');
	}
	return clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
}

/**
 * Cuántas filas da una consulta: exacto, o la estimación del planificador si
 * son muchas (SB-35). `from` lleva `<select>` donde va la lista de salida.
 */
async function countRows(
	db: Queryable,
	from: string,
	where: string,
	params: unknown[],
	mode: 'exact' | 'auto' | 'estimate',
	exactUpTo: number
): Promise<number> {
	if (mode !== 'exact') {
		const { rows } = await db.query(`EXPLAIN (FORMAT JSON) ${from.replace('<select>', 'SELECT 1')} ${where}`, params);
		const plan = (rows[0]?.['QUERY PLAN'] as { Plan: { 'Plan Rows': number } }[] | undefined)?.[0]?.Plan;
		const estimate = Math.round(plan?.['Plan Rows'] ?? 0);
		if (mode === 'estimate' || estimate > exactUpTo) return estimate;
	}
	const { rows } = await db.query(`${from.replace('<select>', 'SELECT count(*)::int AS total')} ${where}`, params);
	return Number(rows[0]?.total ?? 0);
}

/**
 * Una estimación se corrige con lo que se ve: una página incompleta es el
 * final (una vacía no dice dónde: se queda lo contado, sin pasar de donde se pidió).
 */
function correctTotal(counted: number, offset: number, limit: number, seen: number): number {
	if (seen === 0) return Math.min(counted, offset);
	return seen < limit ? offset + seen : Math.max(counted, offset + seen);
}

/**
 * Fuente sobre Postgres.
 *
 * - **Sin requisitos en la tabla** (SB-4): `rowVersion` es la huella md5 de las
 *   columnas escribibles, calculada en la misma consulta. Cualquier escritura
 *   la cambia, venga de donde venga.
 * - **Transaccional** (SB-19): cada lote corre en `BEGIN … COMMIT`, con las
 *   filas bloqueadas; los handlers reciben la conexión en `ctx.tx.db`.
 * - **Idempotencia en la base** (SB-18), en la misma transacción que el lote.
 * - **Vista por persona** (SB-44): con `view` como función, cada lectura es
 *   `WITH t AS NOT MATERIALIZED (<select de esa persona>) …`; el resto del
 *   texto no cambia.
 */
export function postgresSource(options: PostgresSourceOptions): SheetSource {
	const table = ident(options.table);
	const viewFn = typeof options.view === 'function' ? options.view : null;
	const view = ident(typeof options.view === 'string' ? options.view : options.table);
	const idempotencyTable = ident(options.idempotencyTable ?? 'spreadbase_idempotency');
	const countMode = options.count ?? 'auto';
	const exactCountUpTo = options.exactCountUpTo ?? 100_000;
	const deferredJoinFrom = options.deferredJoinFrom ?? 2_000;
	const ttlHours = options.idempotencyTtlHours ?? 24;

	let definition: SheetDefinition | null = null;
	let idField = 'id';
	let ready: Promise<void> | null = null;
	let columnInfo = new Map<string, ColumnInfo>();

	const def = () => {
		if (!definition) throw new Error('postgresSource: la fuente no está unida a una hoja (sb.createSheet)');
		return definition;
	};
	const columns = () => Object.entries(def().columns);
	const writable = () => columns().filter(([f, c]) => !c.readOnly && f !== idField).map(([f]) => f);

	/**
	 * Cómo se lee cada columna, en el formato canónico del cliente: números
	 * como número, fecha `AAAA-MM-DD`, fecha-hora `AAAA-MM-DD HH:mm` (en la zona
	 * de la sesión). Leer otro formato haría que `from` y `base` no coincidieran
	 * con lo guardado y daría conflictos y avisos falsos.
	 */
	function selectExpr(field: string): string {
		const col = ident(field);
		// El id viaja como texto (protocolo): una llave `integer` o `uuid` también.
		if (field === idField) return `${col}::text AS ${col}`;
		switch (def().columns[field]?.type) {
			case 'number':
				return `${col}::float8 AS ${col}`;
			case 'date':
				return `${col}::text AS ${col}`;
			case 'datetime':
				return `to_char(${col}, 'YYYY-MM-DD HH24:MI') AS ${col}`;
			default:
				return col;
		}
	}

	/**
	 * Archivos (SB-38): `FILE` y `FOLDER` se guardan como JSON, en una columna
	 * `jsonb` o de texto. Al leer, el texto JSON vuelve a ser objeto (`jsonb` ya
	 * llega así); una URL suelta (SB-30) se queda como texto. Al escribir, el
	 * objeto o la lista van como JSON (`pg` convertiría una lista en un arreglo
	 * de Postgres).
	 */
	const isFileColumn = (field: string) => {
		const type = def().columns[field]?.type;
		// La selección múltiple (SB-41) también va como JSON: una lista de valores.
		return type === 'file' || type === 'folder' || type === 'multiselect';
	};
	function fromDb<T extends Record<string, unknown> | undefined>(row: T): T {
		if (!row) return row;
		for (const [field, c] of columns()) {
			if (c.type !== 'file' && c.type !== 'folder' && c.type !== 'multiselect') continue;
			const v = row[field];
			if (typeof v === 'string' && /^\s*[[{]/.test(v)) {
				try {
					(row as Record<string, unknown>)[field] = JSON.parse(v);
				} catch {
					// No era JSON: se queda como texto.
				}
			}
		}
		return row;
	}
	const toDb = (field: string, value: unknown) => (isFileColumn(field) && value !== null && typeof value === 'object' ? JSON.stringify(value) : value);

	function versionExpr(): string {
		if (options.versionColumn) return `${ident(options.versionColumn)}::text`;
		const fields = writable();
		return fields.length ? `md5(jsonb_build_array(${fields.map(ident).join(', ')})::text)` : `'1'`;
	}

	const selectList = () => `${columns().map(([f]) => selectExpr(f)).join(', ')}, ${versionExpr()} AS "rowVersion"`;

	/** El orden **siempre** termina en el id, para paginar sin repetir ni saltar filas. */
	function orderBy(query: ListQuery, from: string): string {
		const id = ident(idField);
		if (!query.sort || !columnInfo.has(query.sort.field)) return `ORDER BY ${from}.${id}`;
		const dir = query.sort.dir === 'desc' ? 'DESC' : 'ASC';
		const type = def().columns[query.sort.field]?.type;
		const textual = type === 'text' || type === 'select' || type === 'lookup';
		const collate = options.collation && textual ? ` COLLATE ${ident(options.collation)}` : '';
		// Calificada con la vista: un nombre suelto en ORDER BY es la columna de *salida*, y la
		// fecha-hora sale formateada a minuto (`selectExpr`): dos del mismo minuto empataban.
		return `ORDER BY ${from}.${ident(query.sort.field)}${collate} ${dir} NULLS LAST, ${from}.${id}`;
	}

	/**
	 * La vista de quien pregunta (SB-44), una vez por contexto: una petición —o
	 * un lote entero— llama a `view(ctx)` una sola vez aunque haga varias lecturas.
	 */
	const resolved = new WeakMap<object, Promise<Sql>>();
	const NO_CONTEXT = {};
	function viewOf(scope?: ReadScope): Promise<Sql> | null {
		if (!viewFn) return null;
		const ctx = scope?.ctx ?? NO_CONTEXT;
		let hit = resolved.get(ctx);
		if (!hit) {
			hit = Promise.resolve()
				.then(() => viewFn(ctx as Record<string, unknown>))
				.then((fragment) => {
					if (!isSql(fragment)) throw new TypeError('postgresSource: view(ctx) must return sql`…`');
					return trimStatement(fragment);
				});
			resolved.set(ctx, hit);
		}
		return hit;
	}

	/** El origen de una lectura: la vista por nombre, o `t` con su `WITH` delante. */
	async function origin(scope: ReadScope | undefined, p: Params): Promise<{ cte: string; from: string }> {
		const fragment = await viewOf(scope);
		if (!fragment) return { cte: '', from: view };
		return { cte: `WITH t AS NOT MATERIALIZED (\n${p.text(fragment)}\n) `, from: 't' };
	}

	/** Una columna que falta en la vista se dice claro, no con el 42703 pelón de Postgres. */
	async function run<T>(fn: () => Promise<T>, scope?: ReadScope): Promise<T> {
		try {
			return await fn();
		} catch (err) {
			const e = err as { code?: string; message?: string };
			// Con la condición de `sheet.query`, un error de Postgres es de esa condición: se
			// devuelve con su código para que el anfitrión lo traduzca (como `sb.query`).
			if (scope?.where) throw queryError(err);
			if (e.code === '42703' && viewFn) {
				throw new Error(`postgresSource: view(ctx) — ${e.message}. The select must bring every column of the sheet.`);
			}
			throw err;
		}
	}

	/**
	 * Las lecturas con una condición de `sheet.query` (SB-44) corren en su propia
	 * conexión, en solo lectura y con tope de tiempo: la condición viene de fuera.
	 */
	async function guarded<T>(db: Queryable, scope: ReadScope | undefined, fn: (db: Queryable) => Promise<T>): Promise<T> {
		if (!scope?.where || db !== options.pool) return fn(db);
		const client = await options.pool.connect();
		try {
			await client.query('BEGIN READ ONLY');
			await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(options.queryTimeout ?? 5_000))}`);
			const result = await fn(client);
			await client.query('COMMIT');
			return result;
		} catch (err) {
			await client.query('ROLLBACK').catch(() => undefined);
			throw err;
		} finally {
			client.release();
		}
	}

	/** Crea la tabla de idempotencia la primera vez (SB-18). */
	function ensureReady(): Promise<void> {
		ready ??= options.pool
			.query(
				`CREATE TABLE IF NOT EXISTS ${idempotencyTable} (
					sheet      text NOT NULL,
					key        text NOT NULL,
					body_hash  text NOT NULL,
					response   jsonb NOT NULL,
					expires_at timestamptz NOT NULL,
					PRIMARY KEY (sheet, key)
				)`
			)
			.then(() => undefined)
			.catch((err) => {
				ready = null;
				throw err;
			});
		return ready;
	}

	/** Las operaciones, sobre el pool o sobre la conexión de una transacción. */
	function bind(db: Queryable) {
		async function get(id: string, scope?: ReadScope): Promise<Row | undefined> {
			const p = new Params();
			const { cte, from } = await origin(scope, p);
			try {
				const { rows } = await run(() => db.query(`${cte}SELECT ${selectList()} FROM ${from} WHERE ${ident(idField)} = ${p.add(id)}`, p.values));
				return fromDb(rows[0] as Row | undefined);
			} catch (err) {
				// Un id que no es del tipo de la llave («abc» en una `integer`) no existe: 404, no 500.
				if ((err as { code?: string }).code === '22P02') return undefined;
				throw err;
			}
		}

		/** Tras escribir, la fila como la ve quien escribió; si ya no la ve, `LeftRow` (SB-44). */
		async function reread(id: string, scope?: ReadScope): Promise<Row | LeftRow> {
			return (await get(id, scope)) ?? { left: true, id };
		}

		const src: SheetSource = {
			attach(d) {
				definition = d;
				idField = d.idField ?? 'id';
				columnInfo = new Map(Object.entries(d.columns).map(([f, c]) => [f, { type: c.type, searchable: c.searchable }]));
			},

			async list(query, scope): Promise<Page> {
				const p = new Params();
				const { cte, from } = await origin(scope, p);
				const w = whereText(query, columnInfo, p, { idField, where: scope?.where });
				const filterParams = [...p.values];
				const order = orderBy(query, from);
				const limit = p.add(query.limit);
				const offset = p.add(query.offset);
				// Un salto hondo: los ids de la página primero (solo índice), luego sus filas (SB-35).
				const text =
					query.offset >= deferredJoinFrom
						? `${cte}SELECT ${selectList()} FROM ${from} WHERE ${from}.${ident(idField)} IN (
								SELECT ${from}.${ident(idField)} FROM ${from} ${w} ${order} LIMIT ${limit} OFFSET ${offset}
							) ${order}`
						: `${cte}SELECT ${selectList()} FROM ${from} ${w} ${order} LIMIT ${limit} OFFSET ${offset}`;
				const [data, counted] = await run(
					() =>
						guarded(db, scope, async (c) =>
							// En una conexión propia, una consulta a la vez; sobre el pool, las dos en paralelo.
							c === db
								? Promise.all([c.query(text, p.values), countRows(c, `${cte}<select> FROM ${from}`, w, filterParams, countMode, exactCountUpTo)])
								: [await c.query(text, p.values), await countRows(c, `${cte}<select> FROM ${from}`, w, filterParams, countMode, exactCountUpTo)]
						),
					scope
				);
				return {
					rows: (data.rows as Row[]).map(fromDb),
					total: correctTotal(counted, query.offset, query.limit, data.rows.length),
					offset: query.offset,
					limit: query.limit,
					version: 0
				};
			},

			async position(id, query, scope) {
				const p = new Params();
				const { cte, from } = await origin(scope, p);
				const idParam = p.add(id);
				const w = whereText(query, columnInfo, p, { idField, where: scope?.where });
				const { rows } = await run(
					() =>
						guarded(db, scope, (c) =>
					c.query(
						`${cte}SELECT position, total FROM (
							SELECT ${ident(idField)}::text AS id, (row_number() OVER (${orderBy(query, from)}))::int - 1 AS position,
							       (count(*) OVER ())::int AS total
							FROM ${from} ${w}
						) pos WHERE pos.id = ${idParam}`,
						p.values
					)
						),
					scope
				);
				if (rows[0]) return { position: Number(rows[0].position), total: Number(rows[0].total) };
				// La consulta excluye la fila: solo hace falta el total.
				const q = new Params();
				const s = await origin(scope, q);
				const all = whereText(query, columnInfo, q, { idField, where: scope?.where });
				const count = await run(() => guarded(db, scope, (c) => c.query(`${s.cte}SELECT count(*)::int AS total FROM ${s.from} ${all}`, q.values)), scope);
				return { position: null, total: Number(count.rows[0]?.total ?? 0) };
			},

			get,

			async values(field, query, limit, scope) {
				const p = new Params();
				const { cte, from } = await origin(scope, p);
				const w = whereText(query, columnInfo, p, { idField, where: scope?.where });
				const type = def().columns[field]?.type;
				// Selección múltiple (SB-41): cada opción con las filas que la contienen; las que no tienen ninguna, vacías.
				if (type === 'multiselect') {
					const multi = await run(
						() =>
							guarded(db, scope, (c) =>
								c.query(
									`${cte}SELECT value, count FROM (
										SELECT e.value AS value, count(*)::int AS count
										FROM ${from} LEFT JOIN LATERAL jsonb_array_elements_text(${multiExpr(`${from}.${ident(field)}`)}) AS e(value) ON true
										${w} GROUP BY 1
									) v ORDER BY v.value NULLS FIRST LIMIT ${p.add(limit)}`,
									p.values
								)
							),
						scope
					);
					return multi.rows.map((r) => ({ value: r.value === null ? null : String(r.value), count: Number(r.count) })) as DistinctValue[];
				}
				const textual = type === 'text' || type === 'select' || type === 'lookup';
				const collate = options.collation && textual ? ` COLLATE ${ident(options.collation)}` : '';
				const { rows } = await run(
					() =>
						guarded(db, scope, (c) =>
							c.query(
								`${cte}SELECT value, count FROM (
									SELECT ${filterExpr(ident(field), type)} AS value, count(*)::int AS count FROM ${from} ${w} GROUP BY 1
								) v ORDER BY v.value${collate} NULLS FIRST LIMIT ${p.add(limit)}`,
								p.values
							)
						),
					scope
				);
				return rows.map((r) => ({
					value: r.value === null ? null : type === 'number' ? Number(r.value) : type === 'boolean' ? r.value === 'true' : String(r.value),
					count: Number(r.count)
				})) as DistinctValue[];
			},

			async insert(values, scope) {
				const fields = Object.keys(values).filter((f) => f in def().columns);
				const params: unknown[] = fields.map((f) => toDb(f, values[f]));
				if (options.createId) {
					fields.unshift(idField);
					params.unshift(options.createId());
				}
				const text = fields.length
					? `INSERT INTO ${table} (${fields.map(ident).join(', ')}) VALUES (${fields.map((_, i) => `$${i + 1}`).join(', ')})`
					: `INSERT INTO ${table} DEFAULT VALUES`;
				const { rows } = await db.query(`${text} RETURNING ${ident(idField)} AS id`, params);
				return reread(String(rows[0]!.id), scope);
			},

			async update(id, values: Record<string, CellValue>, scope) {
				const fields = Object.keys(values).filter((f) => f in def().columns);
				if (fields.length > 0) {
					await db.query(`UPDATE ${table} SET ${fields.map((f, i) => `${ident(f)} = $${i + 2}`).join(', ')} WHERE ${ident(idField)} = $1`, [
						id,
						...fields.map((f) => toDb(f, values[f]))
					]);
				}
				return reread(id, scope);
			},

			async remove(id) {
				await db.query(`DELETE FROM ${table} WHERE ${ident(idField)} = $1`, [id]);
			}
		};
		return src;
	}

	function idempotencyStore(db: Queryable): IdempotencyStore {
		return {
			async get(key) {
				const { rows } = await db.query(
					`SELECT body_hash, response FROM ${idempotencyTable} WHERE sheet = $1 AND key = $2 AND expires_at > now()`,
					[def().id, key]
				);
				return rows[0] ? { bodyHash: String(rows[0].body_hash), result: rows[0].response as BatchResult } : undefined;
			},
			async put(key, bodyHash, result) {
				await db.query(`DELETE FROM ${idempotencyTable} WHERE sheet = $1 AND expires_at < now()`, [def().id]);
				// INSERT a secas, a propósito: si otro reintento con la misma llave se
				// adelantó, choca con la clave primaria y esta transacción se deshace
				// entera. Así un lote nunca se aplica dos veces.
				await db.query(
					`INSERT INTO ${idempotencyTable} (sheet, key, body_hash, response, expires_at)
					 VALUES ($1, $2, $3, $4, now() + make_interval(hours => $5))`,
					[def().id, key, bodyHash, JSON.stringify(result), ttlHours]
				);
			}
		};
	}

	const root = bind(options.pool);

	root.transaction = async <T>(fn: (tx: SheetTx) => Promise<T>): Promise<T> => {
		await ensureReady();
		const client = await options.pool.connect();
		try {
			await client.query('BEGIN');
			const tx: SheetTx = {
				...bind(client),
				db: client,
				idempotency: idempotencyStore(client),
				// El candado va sobre la tabla real, por id (SB-44): `FOR UPDATE` necesita una
				// tabla. Si la fila es del alcance de quien guarda lo decide el `get` que sigue.
				async lock(ids) {
					await client.query(`SELECT 1 FROM ${table} WHERE ${ident(idField)} = ANY($1) ORDER BY ${ident(idField)} FOR UPDATE`, [ids]);
				}
			};
			const result = await fn(tx);
			await client.query('COMMIT');
			return result;
		} catch (error) {
			await client.query('ROLLBACK').catch(() => undefined);
			// Alguien borró la tabla de idempotencia con el servidor en marcha: se recrea en el próximo lote.
			if ((error as { code?: string }).code === '42P01') ready = null;
			throw error;
		} finally {
			client.release();
		}
	};

	return root;
}

// -- consultas libres de solo lectura (sb.query, SB-44) ----------------------

/** Opciones de una lectura de `sb.query`. */
export interface FreeQueryOptions {
	offset?: number;
	limit?: number;
	/** El orden de la persona (clic en el encabezado). Manda sobre `order`. */
	sort?: { field: string; dir: 'asc' | 'desc' } | null;
	/**
	 * El orden de la consulta, sobre sus columnas de salida: lo que traía su
	 * `order by` exterior (`sql`"created_at" desc, folio``). Envolverla en un
	 * `with` no conserva ese orden, así que va aparte; siempre se desempata
	 * con el resto de las columnas, para paginar sin repetir ni saltar filas.
	 */
	order?: Sql;
	columnFilters?: ColumnFilter[];
	search?: string;
	/** Tope de tiempo de esta consulta, en ms. Default: el de la base (5 000). */
	timeout?: number;
}

/** Opciones de la base para `sb.query`. */
export interface FreeQueryBaseOptions extends Pick<PostgresBaseOptions, 'pool' | 'collation' | 'count'> {
	/** Tope de tiempo de cada consulta libre, en ms (`statement_timeout`). Default: 5 000. */
	queryTimeout?: number;
	/** Máximo de filas por página. Default: 5 000. */
	queryMaxLimit?: number;
}

const NUMBER_OIDS = new Set([20, 21, 23, 26, 700, 701, 1700, 790]);
/** Tipos que Postgres sabe ordenar tal cual; el resto se ordena por su texto. */
const ORDERABLE_OIDS = new Set([16, 18, 19, 20, 21, 23, 25, 26, 700, 701, 790, 1042, 1043, 1082, 1083, 1114, 1184, 1186, 1266, 1700, 2950]);

function columnTypeOf(oid: number): QueryColumnType {
	if (oid === 16) return 'boolean';
	if (NUMBER_OIDS.has(oid)) return 'number';
	if (oid === 1082) return 'date';
	if (oid === 1114 || oid === 1184) return 'datetime';
	return 'text';
}

/** Cómo sale cada columna, en el formato canónico del cliente (el mismo de la hoja). */
function canonical(name: string, oid: number): string {
	const col = `q.${ident(name)}`;
	switch (columnTypeOf(oid)) {
		case 'number':
			return `${col}::float8 AS ${ident(name)}`;
		case 'date':
			return `${col}::text AS ${ident(name)}`;
		case 'datetime':
			return `to_char(${col}, 'YYYY-MM-DD HH24:MI') AS ${ident(name)}`;
		case 'boolean':
			return `${col} AS ${ident(name)}`;
		default:
			return `${col}::text AS ${ident(name)}`;
	}
}

/**
 * Un error de Postgres en una consulta libre (SB-44), sin perderlo: `code`
 * estable (`query_failed`, `query_timeout`, `query_read_only`) y en `details`
 * el código de Postgres (`pgCode`), la posición en el texto y el mensaje
 * original, para que el anfitrión lo traduzca a su lenguaje (y quite nombres
 * internos) antes de mostrarlo.
 */
export class QueryError extends SpreadBaseError {
	constructor(code: string, message: string, details: { pgCode?: string; position?: number; detail?: string; hint?: string }) {
		super(code === 'query_timeout' ? 408 : 400, code, message, details);
	}
}

function queryError(err: unknown): unknown {
	const e = err as { code?: string; message?: string; position?: string; detail?: string; hint?: string };
	if (err instanceof SpreadBaseError || typeof e?.code !== 'string' || !/^[0-9A-Z]{5}$/.test(e.code)) return err;
	const code = e.code === '57014' ? 'query_timeout' : e.code === '25006' ? 'query_read_only' : 'query_failed';
	const message = code === 'query_timeout' ? 'La consulta tardó demasiado' : code === 'query_read_only' ? 'La consulta intenta escribir: solo se permite leer' : (e.message ?? 'La consulta falló');
	return new QueryError(code, message, { pgCode: e.code, position: e.position ? Number(e.position) : undefined, detail: e.detail, hint: e.hint });
}

/**
 * `sb.query` sobre Postgres: cualquier `select` (joins, `group by`,
 * ventanas…), con página, orden estable, filtros por columna, búsqueda,
 * total y valores distintos. **Siempre de solo lectura** (`BEGIN READ ONLY`)
 * y con tope de tiempo (`statement_timeout`). La librería no sabe de acceso:
 * el SQL llega acotado por el anfitrión.
 */
export function postgresQuery(options: FreeQueryBaseOptions) {
	const timeoutDefault = options.queryTimeout ?? 5_000;
	const maxLimit = options.queryMaxLimit ?? 5_000;
	/** Las columnas de una consulta no cambian entre páginas: se piden una vez por texto. */
	const metadata = new Map<string, Promise<{ name: string; dataTypeID: number }[]>>();

	/** Una conexión en `BEGIN READ ONLY` con su `statement_timeout`. */
	async function readOnly<T>(timeout: number, fn: (db: Queryable) => Promise<T>): Promise<T> {
		const client = await options.pool.connect();
		try {
			await client.query('BEGIN READ ONLY');
			await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeout))}`);
			const result = await fn(client);
			await client.query('COMMIT');
			return result;
		} catch (err) {
			await client.query('ROLLBACK').catch(() => undefined);
			throw queryError(err);
		} finally {
			client.release();
		}
	}

	function prepare(statement: Sql) {
		if (!isSql(statement)) throw new TypeError('sb.query: expects sql`…`');
		return trimStatement(statement);
	}

	async function fieldsOf(statement: Sql, timeout: number): Promise<{ name: string; dataTypeID: number }[]> {
		const p = new Params();
		const text = `WITH q AS NOT MATERIALIZED (\n${p.text(statement)}\n) SELECT * FROM q LIMIT 0`;
		const key = `${text}\u0000${JSON.stringify(p.values.map((v) => typeof v))}`;
		let hit = metadata.get(key);
		if (!hit) {
			hit = readOnly(timeout, (db) => db.query(text, p.values)).then((r) => {
				const fields = r.fields ?? [];
				const seen = new Set<string>();
				for (const f of fields) {
					if (seen.has(f.name)) throw new ValidationError(`La consulta trae dos columnas «${f.name}»: dales un alias distinto`);
					seen.add(f.name);
				}
				return fields;
			});
			hit.catch(() => metadata.delete(key));
			if (metadata.size >= 200) metadata.delete(metadata.keys().next().value!);
			metadata.set(key, hit);
		}
		return hit;
	}

	const infoOf = (fields: { name: string; dataTypeID: number }[]) =>
		new Map<string, ColumnInfo>(fields.map((f) => [f.name, { type: columnTypeOf(f.dataTypeID) as ColumnType }]));

	function asListQuery(o: FreeQueryOptions, columns: Map<string, ColumnInfo>): ListQuery {
		if (o.sort && !columns.has(o.sort.field)) throw new ValidationError(`No se puede ordenar por "${o.sort.field}"`);
		const limit = o.limit ?? Math.min(100, maxLimit);
		if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) throw new ValidationError(`limit debe ser un entero entre 1 y ${maxLimit}`);
		return {
			offset: o.offset ?? 0,
			limit,
			sort: o.sort ?? null,
			fixedFilters: {},
			search: o.search ?? '',
			columnFilters: (o.columnFilters ?? []).filter((f) => columns.has(f.field))
		};
	}

	return {
		async page(statement: Sql, o: FreeQueryOptions = {}): Promise<QueryPage> {
			const timeout = o.timeout ?? timeoutDefault;
			const s = prepare(statement);
			const fields = await fieldsOf(s, timeout);
			const columns = infoOf(fields);
			const query = asListQuery(o, columns);
			const p = new Params();
			const cte = `WITH q AS NOT MATERIALIZED (\n${p.text(s)}\n) `;
			const w = whereText(query, columns, p);
			const filterParams = [...p.values];
			// Orden estable sin id: el de la persona, o el de la consulta, y luego el resto de las columnas.
			const key = (f: { name: string; dataTypeID: number }) => (ORDERABLE_OIDS.has(f.dataTypeID) ? `q.${ident(f.name)}` : `q.${ident(f.name)}::text`);
			const keys: string[] = [];
			if (query.sort) {
				const f = fields.find((x) => x.name === query.sort!.field)!;
				const collate = options.collation && columnTypeOf(f.dataTypeID) === 'text' ? ` COLLATE ${ident(options.collation)}` : '';
				keys.push(`${key(f)}${collate} ${query.sort.dir === 'desc' ? 'DESC' : 'ASC'} NULLS LAST`);
			} else if (o.order) {
				if (!isSql(o.order)) throw new TypeError('sb.query: order must be sql`…`');
				keys.push(`\n${p.text(trimStatement(o.order))}\n`);
			}
			for (const f of fields) if (query.sort?.field !== f.name) keys.push(key(f));
			const order = keys.length ? `ORDER BY ${keys.join(', ')}` : '';
			const select = fields.length ? fields.map((f) => canonical(f.name, f.dataTypeID)).join(', ') : '*';
			// El total en la misma pasada: ordenar ya obliga a calcular el resultado entero, así
			// que `count(*) OVER ()` no lo ejecuta dos veces (un `group by` se calcula una sola).
			const estimate = options.count === 'estimate';
			const totalCol = estimate ? '' : ', count(*) OVER ()::int AS "__sb_total"';
			const text = `${cte}SELECT ${select}${totalCol} FROM q ${w} ${order} LIMIT ${p.add(query.limit)} OFFSET ${p.add(query.offset)}`;
			const [data, estimated] = await Promise.all([
				readOnly(timeout, (db) => db.query(text, p.values)),
				estimate ? readOnly(timeout, (db) => countRows(db, `${cte}<select> FROM q`, w, filterParams, 'estimate', 0)) : Promise.resolve(null)
			]);
			let total: number;
			if (estimated !== null) total = correctTotal(estimated, query.offset, query.limit, data.rows.length);
			else if (data.rows.length > 0) total = Number(data.rows[0]!.__sb_total);
			// Una página pedida más allá del final: el total aparte (solo en ese caso).
			else total = query.offset === 0 ? 0 : await readOnly(timeout, (db) => countRows(db, `${cte}<select> FROM q`, w, filterParams, 'exact', 0));
			if (!estimate) for (const row of data.rows) delete row.__sb_total;
			return {
				rows: data.rows,
				columns: fields.map((f): QueryColumn => ({ name: f.name, type: columnTypeOf(f.dataTypeID) })),
				total,
				offset: query.offset,
				limit: query.limit
			};
		},

		async values(statement: Sql, field: string, o: FreeQueryOptions = {}, limit = 1000): Promise<DistinctValue[]> {
			const timeout = o.timeout ?? timeoutDefault;
			const s = prepare(statement);
			const fields = await fieldsOf(s, timeout);
			const columns = infoOf(fields);
			const info = columns.get(field);
			if (!info) throw new SpreadBaseError(404, 'not_found', `La consulta no trae la columna "${field}"`);
			const query = asListQuery({ ...o, sort: null, limit: 1 }, columns);
			const p = new Params();
			const cte = `WITH q AS NOT MATERIALIZED (\n${p.text(s)}\n) `;
			const w = whereText(query, columns, p);
			const collate = options.collation && info.type === 'text' ? ` COLLATE ${ident(options.collation)}` : '';
			const { rows } = await readOnly(timeout, (db) =>
				db.query(
					`${cte}SELECT value, count FROM (
						SELECT ${filterExpr(ident(field), info.type)} AS value, count(*)::int AS count FROM q ${w} GROUP BY 1
					) v ORDER BY v.value${collate} NULLS FIRST LIMIT ${p.add(limit)}`,
					p.values
				)
			);
			return rows.map((r) => ({
				value: r.value === null ? null : info.type === 'number' ? Number(r.value) : info.type === 'boolean' ? r.value === 'true' : String(r.value),
				count: Number(r.count)
			})) as DistinctValue[];
		}
	};
}
