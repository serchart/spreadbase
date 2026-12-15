import { createHash } from 'node:crypto';
import { MAX_DISTINCT_VALUES, PASSWORD_MARK, checkFilter, filterKind, fold, isBlank, isPasswordMark, sameValue, thumbnailOf, toSchema, uploadLimits, validateValue } from '@spreadbase/core';
import { EXTENSION, safeFileName, sniffType } from './storage.ts';
import type {
	BatchInput,
	BatchResult,
	CellValue,
	ChangeEvent,
	FieldConflict,
	LeavesScopeDetails,
	ListQuery,
	LookupQuery,
	LookupResult,
	LookupSpec,
	Page,
	Position,
	QueryColumn,
	QueryPage,
	ResolveResult,
	Row,
	ValuesResult,
	SheetDefinition,
	SheetSchema
} from '@spreadbase/core';
import { NotFoundError, SpreadBaseError, ValidationError } from './errors.ts';
import type { IdempotencyStore, LeftRow, ReadScope, SheetSource, SheetTx } from './source.ts';
import { isLeft } from './source.ts';
import { memorySource } from './memorySource.ts';
import { mongoSource, type MongoSourceOptions } from './mongoSource.ts';
import { postgresQuery, postgresSource, type FreeQueryOptions, type PostgresBaseOptions, type ViewFn } from './postgresSource.ts';
import { isSql, type Sql } from './sql.ts';

type MaybePromise<T> = T | Promise<T>;

/**
 * Lo que reciben los handlers: el contexto que pase la app (el usuario, la
 * petición…) y, si la fuente es transaccional, `tx`, la transacción del lote.
 */
export type BatchContext = Record<string, unknown> & { tx?: SheetTx };

/**
 * Escritura de dominio (SB-3). Si se da, SpreadBase la llama en lugar de
 * escribir la fuente directamente, **después** de validar y resolver la
 * concurrencia: el handler solo recibe lo que hay que aplicar. Con una fuente
 * transaccional, escribe con `ctx.tx.db` dentro de la misma transacción; si
 * lanza, el lote entero se deshace (SB-20).
 *
 * `insertMany` y `updateMany` devuelven las filas resultantes, en el mismo
 * orden en que las recibieron. El `rowVersion` lo pone la fuente: si la fila
 * devuelta no lo trae, el motor la vuelve a leer. Un handler que escribe con
 * la fuente (`ctx.tx.insert`, `ctx.tx.update`) puede devolver tal cual lo que
 * ella dio, `LeftRow` incluido (la fila salió de la vista, SB-44).
 */
export interface SheetHandlers {
	insertMany?: (items: { values: Record<string, CellValue> }[], ctx: BatchContext) => MaybePromise<(Record<string, unknown> | LeftRow)[]>;
	updateMany?: (
		items: { id: string; values: Record<string, CellValue>; row: Row }[],
		ctx: BatchContext
	) => MaybePromise<(Record<string, unknown> | LeftRow)[]>;
	deleteMany?: (items: { id: string; row: Row }[], ctx: BatchContext) => MaybePromise<void>;
}

/**
 * A sheet of a `SpreadBase` (SB-44): its definition, its domain writes and
 * where it reads and writes. With a Postgres base: `table` and `view`; with
 * a Mongo base: `collection` and `filter`; in memory: `rows`. `source`
 * replaces all of that with a source written by hand.
 */
export interface SheetConfig extends SheetDefinition {
	handlers?: SheetHandlers;
	/** A source written by hand (`SheetSource`): the base does not build one. */
	source?: SheetSource;
	/** Postgres: the base table, where it locks and writes. */
	table?: string;
	/** Postgres: where it reads. A name, or the `select` of each person: `(ctx) => sql`…`` (SB-44). */
	view?: string | ViewFn;
	/** Postgres: a version column the table already has (SB-4). */
	versionColumn?: string;
	/** Postgres, per sheet: overrides the base's. */
	collation?: string;
	count?: 'exact' | 'auto' | 'estimate';
	exactCountUpTo?: number;
	deferredJoinFrom?: number;
	/** Mongo: the collection and the fixed filter of the sheet. */
	collection?: string;
	filter?: Record<string, unknown>;
	/** Mongo: the version counter field. */
	versionField?: string;
	/** Mongo: the document field that identifies the row. Default: `_id`. */
	documentIdField?: string;
	/** Memory: the initial rows. */
	rows?: Record<string, unknown>[];
	/** Id of a new row when there is no handler. In memory it receives a counter. */
	createId?: (n: number) => string;
}

/**
 * The database (SB-44). `new SpreadBase({ pool })` for Postgres,
 * `new SpreadBase({ mongo: { client, db } })` for Mongo, `new SpreadBase()`
 * in memory. Sheets come out of it with `createSheet`; free read-only SQL
 * with `query`.
 */
export interface SpreadBaseOptions extends Partial<PostgresBaseOptions> {
	/** `sb.query`: máximo de filas por página. Default: 5 000. */
	queryMaxLimit?: number;
	mongo?: Omit<MongoSourceOptions, 'collection' | 'filter' | 'versionField' | 'createId' | 'idField'>;
}

/** Options of `sheet.query` (SB-44): the reads of the sheet plus which columns are seen. */
export interface SheetQueryOptions extends Partial<ListQuery> {
	/** Columns to show (no expressions). The SQL does not change; the id always goes. */
	columns?: string[];
}

export interface BatchOptions {
	/** Contexto para los handlers: el usuario, la petición… */
	context?: Record<string, unknown>;
	/** `Idempotency-Key` del cliente (SB-18). Sin ella, cada envío se aplica. */
	idempotencyKey?: string;
}

export interface BatchOutcome {
	result: BatchResult;
	/** La llave ya se había usado: es la respuesta guardada, no se aplicó nada. */
	replayed: boolean;
}

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
/** Tope de textos por petición de `resolve`: el cliente parte en tramos. */
export const MAX_RESOLVE_TEXTS = 500;

/** Idempotencia en memoria, para fuentes sin transacción. */
function memoryIdempotency(): IdempotencyStore {
	const saved = new Map<string, { bodyHash: string; result: BatchResult; expires: number }>();
	return {
		get(key) {
			const hit = saved.get(key);
			if (hit && hit.expires < Date.now()) saved.delete(key);
			return saved.get(key);
		},
		put(key, bodyHash, result) {
			const now = Date.now();
			for (const [k, v] of saved) if (v.expires < now) saved.delete(k);
			saved.set(key, { bodyHash, result, expires: now + IDEMPOTENCY_TTL_MS });
		}
	};
}

const PG_SHEET_KEYS = ['collation', 'count', 'exactCountUpTo', 'deferredJoinFrom'] as const;

export class SpreadBase {
	private readonly options: SpreadBaseOptions;
	private readonly free: ReturnType<typeof postgresQuery> | null;

	constructor(options: SpreadBaseOptions = {}) {
		if (options.pool && options.mongo) throw new Error('SpreadBase: pool (Postgres) or mongo, not both');
		this.options = options;
		this.free = options.pool
			? postgresQuery({ pool: options.pool, collation: options.collation, count: options.count, queryTimeout: options.queryTimeout, queryMaxLimit: options.queryMaxLimit })
			: null;
	}

	/** A sheet of this base. */
	createSheet(config: SheetConfig): Sheet {
		const { handlers, source, table, view, versionColumn, collation, count, exactCountUpTo, deferredJoinFrom, collection, filter, versionField, documentIdField, rows, createId, ...definition } =
			config;
		return new Sheet({ ...definition, handlers, source: source ?? this.sourceFor(config) });
	}

	private sourceFor(config: SheetConfig): SheetSource {
		const { pool, mongo, queryMaxLimit: _m, ...base } = this.options;
		if (pool) {
			if (!config.table) throw new Error(`La hoja ${config.id} necesita table (Postgres)`);
			const own = Object.fromEntries(PG_SHEET_KEYS.filter((k) => config[k] !== undefined).map((k) => [k, config[k]]));
			return postgresSource({
				...base,
				...own,
				pool,
				table: config.table,
				view: config.view,
				versionColumn: config.versionColumn,
				createId: config.createId ? () => config.createId!(0) : undefined
			});
		}
		if (mongo) {
			if (!config.collection) throw new Error(`La hoja ${config.id} necesita collection (Mongo)`);
			return mongoSource({
				...mongo,
				collection: config.collection,
				filter: config.filter,
				versionField: config.versionField,
				idField: config.documentIdField,
				createId: config.createId ? () => config.createId!(0) : undefined,
				...(config.count ? { count: config.count } : {}),
				...(config.exactCountUpTo ? { exactCountUpTo: config.exactCountUpTo } : {})
			});
		}
		if (config.table || config.view || config.collection) throw new Error(`La hoja ${config.id}: table/view/collection necesitan new SpreadBase({ pool }) o ({ mongo })`);
		return memorySource({ rows: config.rows ?? [], createId: config.createId });
	}

	private freeQuery(): ReturnType<typeof postgresQuery> {
		if (!this.free) throw new SpreadBaseError(400, 'query_not_supported', 'sb.query necesita una base Postgres: new SpreadBase({ pool })');
		return this.free;
	}

	/**
	 * Free SQL, read-only (SB-44): joins, `group by`, windows… with page,
	 * stable order, column filters, search and count. The library knows
	 * nothing about access: the SQL arrives already scoped by the host.
	 */
	async query(statement: Sql, options: FreeQueryOptions = {}): Promise<QueryPage> {
		return this.freeQuery().page(statement, options);
	}

	/** The checkbox list of a column of a free query, with the other filters (SB-33, SB-44). */
	async queryValues(statement: Sql, field: string, options: FreeQueryOptions = {}): Promise<ValuesResult> {
		const rows = await this.freeQuery().values(statement, field, options, MAX_DISTINCT_VALUES + 1);
		return { values: rows.slice(0, MAX_DISTINCT_VALUES).map((v) => ({ value: v.value, count: Number(v.count) })), truncated: rows.length > MAX_DISTINCT_VALUES };
	}
}

/**
 * Una hoja del lado del servidor: el motor de lectura por tramos y del lote
 * de guardado con concurrencia por campo. Vive en la capa de servicio; el
 * controlador y las rutas los pone la app (o `sheetRouter`). Se crea con
 * `sb.createSheet(config)` (SB-44).
 */
export class Sheet {
	readonly definition: SheetDefinition;
	readonly idField: string;
	private readonly source: SheetSource;
	private readonly handlers: SheetHandlers;
	private readonly listeners = new Set<(event: ChangeEvent) => void>();
	private readonly memoryStore = memoryIdempotency();
	/** Sin transacción, los lotes se aplican de uno en uno: leer, comparar y escribir no se intercalan. */
	private queue: Promise<unknown> = Promise.resolve();
	private readonly passwordFields: string[];

	constructor({ source, handlers, ...definition }: SheetDefinition & { source: SheetSource; handlers?: SheetHandlers }) {
		if (Object.keys(definition.columns).length === 0) throw new Error(`La hoja ${definition.id} no tiene columnas`);
		this.definition = definition;
		this.idField = definition.idField ?? 'id';
		this.source = source;
		this.handlers = handlers ?? {};
		// Una columna lookup a medias falla al arrancar, no en el primer uso.
		for (const [field, spec] of Object.entries(definition.columns)) {
			if (spec.type !== 'lookup') continue;
			const lookup = spec.lookup;
			if (!lookup?.value || !lookup.display || typeof lookup.search !== 'function' || typeof lookup.byIds !== 'function') {
				throw new Error(`La columna "${field}" (lookup) necesita lookup.value, lookup.display, lookup.search y lookup.byIds`);
			}
		}
		// Sin `hash`, una contraseña se guardaría en claro: no se arranca.
		for (const [field, spec] of Object.entries(definition.columns)) {
			if (spec.type === 'password' && typeof spec.hash !== 'function') {
				throw new Error(`La columna "${field}" (password) necesita hash(plain, ctx): nunca se guarda en claro`);
			}
		}
		// Subir archivos (SB-30): solo a `image` o `file`, con un destino que sepa guardar.
		for (const [field, spec] of Object.entries(definition.columns)) {
			if (!spec.upload) continue;
			if (spec.type !== 'image' && spec.type !== 'file' && spec.type !== 'folder') throw new Error(`La columna "${field}" (${spec.type}) no admite upload: solo image, file y folder`);
			if (typeof spec.upload.storage?.save !== 'function') throw new Error(`La columna "${field}" necesita upload.storage con save(file, ctx)`);
			uploadLimits(spec.type, spec.upload);
		}
		const sortBy = definition.defaultSort?.field;
		if (sortBy && (!(sortBy in definition.columns) || definition.columns[sortBy]!.type === 'password')) {
			throw new Error(`defaultSort: no se puede ordenar por "${sortBy}"`);
		}
		this.passwordFields = Object.entries(definition.columns)
			.filter(([, spec]) => spec.type === 'password')
			.map(([field]) => field);
		source.attach?.(definition);
	}

	get id(): string {
		return this.definition.id;
	}

	get policy() {
		return this.definition.policy ?? 'merge';
	}

	/**
	 * El esquema solo anuncia `upload` si la ruta de subida está montada
	 * (`sheetRouter` o `sheetUpload`): sin ella, el cliente no muestra «Subir»
	 * en vez de ofrecer un botón que termina en 404.
	 */
	schema(): SheetSchema {
		const schema = toSchema(this.definition);
		if (!this.uploadsMounted) for (const column of Object.values(schema.columns)) delete column.upload;
		return schema;
	}

	/** Hay una ruta de subida montada para esta hoja (lo marca `sheetUpload`). */
	private uploadsMounted = false;

	/** Lo llama `sheetUpload` al montar `POST /upload/:field`. */
	markUploadsMounted(): void {
		this.uploadsMounted = true;
	}

	// -- lectura --------------------------------------------------------------

	/** Un tramo de filas. Con columnas `lookup`, trae el nombre de cada id en `labels` (SB-21). */
	async list(query: ListQuery, context: Record<string, unknown> = {}): Promise<Page> {
		return this.readPage(query, { ctx: context });
	}

	private async readPage(query: ListQuery, scope: ReadScope): Promise<Page> {
		const context = scope.ctx ?? {};
		const page = { ...(await this.source.list(this.checkQuery(query), scope)) };
		page.rows = page.rows.map((row) => this.mask(row));
		const lookups = this.lookupFields();
		if (lookups.length === 0) return page;
		const labels: Record<string, Record<string, string>> = {};
		// La miniatura de cada registro: su imagen con `avatar.image` (SB-29) y su
		// ícono con `avatar.iconField` (SB-39), por el mismo camino.
		const images: Record<string, Record<string, string>> = {};
		const icons: Record<string, Record<string, string>> = {};
		for (const [field, lookup] of lookups) {
			const ids = unique(page.rows.map((row) => row[field]));
			labels[field] = {};
			const avatar = this.definition.columns[field]?.avatar;
			// La imagen puede venir de una URL o de una carpeta (SB-38): de esta, su principal si es imagen.
			const media = [
				[avatar?.image, images, thumbnailOf],
				[avatar?.iconField, icons, (v: unknown) => (typeof v === 'string' && v ? v : null)]
			].filter((m): m is [string, Record<string, Record<string, string>>, (v: unknown) => string | null] => !!m[0]);
			for (const [, into] of media) into[field] = {};
			if (ids.length === 0) continue;
			for (const row of await lookup.byIds(ids, context)) {
				const id = String(row[lookup.value]);
				labels[field][id] = String(row[lookup.display] ?? '');
				for (const [key, into, read] of media) {
					const value = read(row[key]);
					if (value) into[field]![id] = value;
				}
			}
		}
		return {
			...page,
			labels,
			...(Object.keys(images).length ? { images } : {}),
			...(Object.keys(icons).length ? { icons } : {})
		};
	}

	// -- filtros por columna (SB-33) ---------------------------------------------

	/**
	 * Los valores distintos de una columna, con cuántas filas tiene cada uno,
	 * dentro de la consulta: la lista con casillas del filtro. El cliente manda
	 * la consulta **sin** el filtro de esa misma columna (como Excel: la lista
	 * muestra lo que queda con los demás filtros). En un `lookup`, con el nombre
	 * de cada id.
	 */
	async values(field: string, query: ListQuery, context: Record<string, unknown> = {}): Promise<ValuesResult> {
		return this.readValues(field, query, { ctx: context });
	}

	private async readValues(field: string, query: ListQuery, scope: ReadScope): Promise<ValuesResult> {
		const context = scope.ctx ?? {};
		const spec = this.definition.columns[field];
		if (!spec || !filterKind(spec.type)) throw new NotFoundError(`No se filtra por "${field}"`);
		if (!this.source.values) throw new SpreadBaseError(400, 'values_not_supported', 'La fuente no lista valores distintos');
		const rows = await this.source.values(field, this.checkQuery(query), MAX_DISTINCT_VALUES + 1, scope);
		const values = rows.slice(0, MAX_DISTINCT_VALUES).map((v) => ({ value: v.value, count: Number(v.count) }));
		const result: ValuesResult = { values, truncated: rows.length > MAX_DISTINCT_VALUES };
		if (spec.type === 'lookup' && spec.lookup) {
			const ids = values.filter((v) => !isBlank(v.value)).map((v) => String(v.value));
			result.labels = {};
			if (ids.length > 0) {
				for (const row of await spec.lookup.byIds(ids, context)) {
					result.labels[String(row[spec.lookup.value])] = String(row[spec.lookup.display] ?? '');
				}
			}
		}
		return result;
	}

	// -- archivos (SB-30) -------------------------------------------------------

	/** Tamaño máximo de subida de una columna, o `null` si no admite subir. */
	uploadMaxSize(field: string): number | null {
		const spec = this.definition.columns[field];
		return spec?.upload ? uploadLimits(spec.type, spec.upload).maxSize : null;
	}

	/**
	 * Guarda un archivo subido a una columna y devuelve su URL. No toca la fila:
	 * la URL la guarda el lote, como cualquier cambio de la celda.
	 *
	 * El tipo se revisa por el contenido: un HTML renombrado a `.png` no pasa,
	 * y SVG ni HTML se aceptan nunca.
	 */
	async upload(
		field: string,
		file: { bytes: Uint8Array; name: string },
		context: Record<string, unknown> = {}
	): Promise<{ url: string; name: string; type: string; size: number }> {
		const spec = this.definition.columns[field];
		if (!spec) throw new NotFoundError(`No existe la columna "${field}"`);
		if (!spec.upload) throw new SpreadBaseError(400, 'upload_not_allowed', `La columna "${field}" no admite subir archivos`);
		if (spec.readOnly || field === this.idField) throw new SpreadBaseError(403, 'read_only', `La columna "${field}" es de solo lectura`);
		if (spec.upload.allow && !(await spec.upload.allow(context))) throw new SpreadBaseError(403, 'forbidden', 'No tienes permiso para subir archivos aquí');
		const { maxSize, accept } = uploadLimits(spec.type, spec.upload);
		if (file.bytes.length === 0) throw new ValidationError('El archivo está vacío');
		if (file.bytes.length > maxSize) throw new SpreadBaseError(413, 'file_too_large', `El archivo pasa del máximo (${formatSize(maxSize)})`);
		const type = sniffType(file.bytes, file.name);
		if (!type || !accept.includes(type)) {
			throw new SpreadBaseError(415, 'file_type_not_allowed', `Tipo de archivo no permitido. Se aceptan: ${accept.map(describeType).join(', ')}`);
		}
		const name = safeFileName(file.name, type);
		const url = await spec.upload.storage.save({ bytes: file.bytes, type, name }, context);
		return { url, name, type, size: file.bytes.length };
	}

	// -- lookup (SB-21) -------------------------------------------------------

	/** Un tramo del recurso de una columna `lookup`, para el popover. */
	async lookup(field: string, query: LookupQuery, context: Record<string, unknown> = {}): Promise<LookupResult> {
		const lookup = this.lookupOf(field);
		const { rows, total } = await lookup.search(query.q, { offset: query.offset, limit: query.limit }, context);
		return { rows, total: Number(total), offset: query.offset, limit: query.limit };
	}

	/**
	 * Texto pegado → filas que coinciden, por `display` (sin acentos ni
	 * mayúsculas) o por `value`. La app devuelve candidatas; el emparejado es de aquí.
	 */
	async resolve(field: string, texts: string[], context: Record<string, unknown> = {}): Promise<ResolveResult> {
		const lookup = this.lookupOf(field);
		if (!lookup.resolve) throw new SpreadBaseError(400, 'lookup_not_resolvable', `La columna "${field}" no resuelve texto pegado`);
		const wanted = [...new Set(texts.map((t) => t.trim()).filter(Boolean))];
		if (wanted.length > MAX_RESOLVE_TEXTS) throw new ValidationError(`Hasta ${MAX_RESOLVE_TEXTS} textos por petición`);
		const matches: ResolveResult['matches'] = Object.fromEntries(wanted.map((t) => [t, []]));
		if (wanted.length === 0) return { matches };

		const candidates = await lookup.resolve(wanted, context);
		for (const text of wanted) {
			const needle = fold(text);
			const byValue = candidates.filter((row) => String(row[lookup.value]) === text);
			// Un id exacto gana: pegar una exportación con ids no debe dar «ambiguo».
			const fields = [lookup.display, ...(lookup.resolveBy ?? [])];
			matches[text] = byValue.length > 0 ? byValue : candidates.filter((row) => fields.some((f) => fold(String(row[f] ?? '')) === needle));
		}
		return { matches };
	}

	private lookupFields(): [string, LookupSpec][] {
		return Object.entries(this.definition.columns)
			.filter(([, spec]) => spec.type === 'lookup' && spec.lookup)
			.map(([field, spec]) => [field, spec.lookup!]);
	}

	private lookupOf(field: string): LookupSpec {
		const spec = this.definition.columns[field];
		if (!spec || spec.type !== 'lookup' || !spec.lookup) throw new NotFoundError(`"${field}" no es una columna lookup`);
		return spec.lookup;
	}

	async get(id: string, context: Record<string, unknown> = {}): Promise<Row> {
		const row = await this.read(this.source, id, { ctx: context });
		if (!row) throw new NotFoundError(`No existe la fila ${id}`);
		return row;
	}

	// -- contraseñas (SB-22) ----------------------------------------------------

	/**
	 * Lo guardado en una columna `password` nunca sale: se cambia por una marca
	 * opaca derivada de ello (otro hash, de un solo sentido). La marca cambia
	 * cuando cambia la contraseña, así que la concurrencia por campo sigue
	 * funcionando sin exponer nada. Lo hace el motor, no cada fuente: aunque una
	 * fuente o un handler devuelvan el hash, lo que sale ya va enmascarado.
	 */
	private mask<R extends Record<string, unknown>>(row: R): R {
		if (this.passwordFields.length === 0) return row;
		const out: Record<string, unknown> = { ...row };
		for (const field of this.passwordFields) {
			const stored = out[field];
			out[field] = isBlank(stored)
				? null
				: isPasswordMark(stored)
					? stored
					: // Con el id de la fila: dos filas con lo mismo guardado no dan la misma marca.
						PASSWORD_MARK +
						createHash('sha256').update(`${String(row[this.idField])}\u0000${String(stored)}`).digest('hex').slice(0, 16);
		}
		return out as R;
	}

	/** Una fila de la fuente, ya enmascarada. */
	private async read(source: SheetSource, id: string, scope: ReadScope): Promise<Row | undefined> {
		const row = await source.get(id, scope);
		return row ? this.mask(row) : undefined;
	}

	/** Cambia cada contraseña en claro por `hash(plain)`, justo antes de escribir. */
	private async hashPasswords(values: Record<string, CellValue>, ctx: BatchContext): Promise<void> {
		for (const field of this.passwordFields) {
			const plain = values[field];
			if (typeof plain === 'string' && plain !== '') values[field] = await this.definition.columns[field]!.hash!(plain, ctx);
		}
	}

	/**
	 * Posición global de una fila dentro de una consulta. Es lo que permite al
	 * cliente llevar a una fila que no está cargada. `null` si la consulta la excluye.
	 */
	async position(id: string, query: ListQuery, context: Record<string, unknown> = {}): Promise<Position> {
		return this.readPosition(id, query, { ctx: context });
	}

	private async readPosition(id: string, query: ListQuery, scope: ReadScope): Promise<Position> {
		await this.get(id, scope.ctx);
		const { position, total } = await this.source.position(id, this.checkQuery(query), scope);
		return { id, position, total };
	}

	// -- la hoja con una condición más (sheet.query, SB-44) -------------------------

	/**
	 * The sheet's read with one more condition, outside the view: it only
	 * narrows what the person may see. Editable: the rows are the sheet's rows
	 * (id, `rowVersion`, canonical formats, lookup names, masked passwords).
	 * The condition is `sql`…`` without the word WHERE; the library trusts it
	 * (the host checks it first: in Aggy, QRY1).
	 */
	async query(where: Sql, options: SheetQueryOptions = {}, context: Record<string, unknown> = {}): Promise<QueryPage> {
		const { columns, ...rest } = options;
		const page = await this.readPage(this.asQuery(rest), { ctx: context, where: this.condition(where) });
		return { ...page, sheet: this.id, columns: this.visibleColumns(columns) };
	}

	/** The checkbox list of a column, with the same condition (SB-44, P3). */
	queryValues(where: Sql, field: string, options: SheetQueryOptions = {}, context: Record<string, unknown> = {}): Promise<ValuesResult> {
		const { columns: _columns, ...rest } = options;
		return this.readValues(field, this.asQuery(rest), { ctx: context, where: this.condition(where) });
	}

	/** «Go to row» with the same condition (SB-44, P3): `null` if the row does not meet it. */
	queryPosition(where: Sql, id: string, options: SheetQueryOptions = {}, context: Record<string, unknown> = {}): Promise<Position> {
		const { columns: _columns, ...rest } = options;
		return this.readPosition(id, this.asQuery(rest), { ctx: context, where: this.condition(where) });
	}

	private condition(where: Sql): Sql {
		if (!isSql(where)) throw new TypeError('sheet.query: the condition must be sql`…`');
		return where;
	}

	private asQuery(o: Partial<ListQuery>): ListQuery {
		return {
			offset: o.offset ?? 0,
			limit: o.limit ?? 100,
			sort: o.sort ?? null,
			fixedFilters: o.fixedFilters ?? {},
			search: o.search ?? '',
			columnFilters: o.columnFilters ?? []
		};
	}

	/** The columns of the result, with their type; `columns` only chooses which are seen (the id always). */
	private visibleColumns(only?: string[]): QueryColumn[] {
		const wanted = only ? new Set([this.idField, ...only]) : null;
		return Object.entries(this.definition.columns)
			.filter(([field, spec]) => (!wanted || wanted.has(field)) && spec.type !== 'password')
			.map(([name, spec]) => ({ name, type: (['number', 'date', 'datetime', 'boolean'].includes(spec.type) ? spec.type : 'text') as QueryColumn['type'] }));
	}

	/**
	 * Filtros sobre columnas desconocidas se ignoran; ordenar por una desconocida
	 * es un error. Sin orden pedido, el de la hoja (`defaultSort`). Un filtro de
	 * columna (SB-33) con un operador que no aplica a su tipo, o sin valor, es un
	 * error: la persona vería filas que no pidió.
	 */
	private checkQuery(input: ListQuery): ListQuery {
		const query = input.sort ? input : { ...input, sort: this.definition.defaultSort ?? null };
		const columns = this.definition.columns;
		if (query.sort && (!(query.sort.field in columns) || this.passwordFields.includes(query.sort.field))) {
			throw new ValidationError(`No se puede ordenar por "${query.sort.field}"`);
		}
		// Filtrar por una contraseña sería un oráculo para adivinar el hash: se ignora.
		const fixedFilters = Object.fromEntries(
			Object.entries(query.fixedFilters ?? {}).filter(([field]) => field in columns && !this.passwordFields.includes(field))
		);
		const columnFilters = (query.columnFilters ?? []).filter((f) => f.field in columns && !this.passwordFields.includes(f.field));
		for (const filter of columnFilters) {
			const problem = checkFilter(filter, columns[filter.field]!.type);
			if (problem) throw new ValidationError(problem);
		}
		return { ...query, search: query.search ?? '', fixedFilters, columnFilters };
	}

	// -- escritura ------------------------------------------------------------

	/** Recibe cada fila aplicada (SB-8), tras confirmar. Devuelve la función para dejar de escuchar. */
	subscribe(listener: (event: ChangeEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Aplica un lote de altas, cambios y bajas.
	 *
	 * **Dos niveles de rechazo, deliberadamente distintos:**
	 * - Un lote **mal formado** —campo inexistente, valor inválido, campo no
	 *   editable— se rechaza entero con 400 y no se aplica nada.
	 * - Una fila **en conflicto** —otro usuario la cambió o la eliminó— se
	 *   devuelve en `conflicts` y **el resto del lote se aplica** (G-11).
	 *
	 * Con una fuente transaccional, todo ocurre en una transacción: bloqueo,
	 * comparación, escritura e idempotencia. Si algo lanza, no queda nada escrito.
	 */
	async batch(input: BatchInput, options: BatchOptions = {}): Promise<BatchOutcome> {
		const key = options.idempotencyKey || undefined;
		if (key && key.length > 200) {
			throw new SpreadBaseError(400, 'invalid_idempotency_key', 'Idempotency-Key admite hasta 200 caracteres');
		}
		const bodyHash = key ? createHash('sha256').update(JSON.stringify(input)).digest('hex') : '';
		const context = options.context ?? {};

		const run = async (source: SheetSource, tx: SheetTx | undefined, store: IdempotencyStore) => {
			if (key) {
				const saved = await store.get(key);
				if (saved) {
					if (saved.bodyHash !== bodyHash) {
						throw new SpreadBaseError(422, 'idempotency_key_reused', 'Esta Idempotency-Key ya se usó con otro cuerpo');
					}
					return { result: saved.result, replayed: true, events: [] as ChangeEvent[] };
				}
			}
			const { result, events } = await this.applyBatch(input, { ...context, tx }, source, tx, { ctx: context });
			if (key) await store.put(key, bodyHash, result);
			return { result, replayed: false, events };
		};

		let outcome: { result: BatchResult; replayed: boolean; events: ChangeEvent[] };
		if (this.source.transaction) {
			outcome = await this.source.transaction((tx) => run(tx, tx, tx.idempotency ?? this.memoryStore));
		} else {
			const queued = this.queue.then(() => run(this.source, undefined, this.memoryStore));
			this.queue = queued.catch(() => undefined);
			outcome = await queued;
		}

		// Los eventos salen después de confirmar: nadie se entera de algo que se deshizo.
		for (const event of outcome.events) for (const listener of this.listeners) listener(event);
		return { result: outcome.result, replayed: outcome.replayed };
	}

	private async applyBatch(
		input: BatchInput,
		ctx: BatchContext,
		source: SheetSource,
		tx: SheetTx | undefined,
		scope: ReadScope
	): Promise<{ result: BatchResult; events: ChangeEvent[] }> {
		// Bloquear primero, en orden de id: dos lotes sobre las mismas filas no se esperan en círculo.
		if (tx) {
			const ids = [...new Set([...input.updates.map((u) => u.id), ...input.deletes.map((d) => d.id)])].sort();
			if (ids.length > 0) await tx.lock(ids);
		}

		await this.validateBatch(input, source, ctx, scope);

		const result: BatchResult = { created: [], updated: [], deleted: [], notices: [], conflicts: [] };
		const events: ChangeEvent[] = [];
		const writable = this.writableFields();

		// -- ediciones: concurrencia por campo (G-14) y política (G-15)
		const toUpdate: { id: string; values: Record<string, CellValue>; row: Row }[] = [];
		for (const { id, rowVersion, changes, base } of input.updates) {
			const row = await this.read(source, id, scope);
			if (!row) {
				result.conflicts.push({ op: 'update', id, reason: 'not_found', remote: null });
				continue;
			}
			const fields = Object.entries(changes);

			// Atajo: el testigo que leyó el cliente → nadie más tocó la fila.
			if (!sameVersion(row.rowVersion, rowVersion)) {
				// Conflicto solo si otro dejó el campo en un valor distinto del que lee el
				// cliente **y** del que quiere: si los dos quieren lo mismo, no hay nada que resolver.
				const clashes: FieldConflict[] = fields
					.filter(([field, change]) => !sameValue(row[field], change.from) && !sameValue(row[field], change.to))
					.map(([field, change]) => ({ field, from: change.from, yours: change.to, remote: row[field] }));
				if (clashes.length > 0) {
					result.conflicts.push({ op: 'update', id, reason: 'field_conflict', fields: clashes, remote: { ...row } });
					continue;
				}
				if (this.policy === 'strict') {
					result.conflicts.push({ op: 'update', id, reason: 'version_mismatch', remote: { ...row } });
					continue;
				}
				// Lo que el cliente leyó en los campos que no tocó y ya es otro: lo cambió otro usuario (SB-16).
				const touched = new Set(fields.map(([field]) => field));
				const foreign = Object.entries(base ?? {})
					.filter(([field, seen]) => writable.has(field) && !touched.has(field) && !sameValue(row[field], seen))
					.map(([field]) => field);
				if (foreign.length > 0) result.notices.push({ id, fields: foreign });
			}
			toUpdate.push({ id, values: Object.fromEntries(fields.map(([field, change]) => [field, change.to])), row });
		}

		// -- bajas: eliminar lo que otro editó es siempre conflicto (G-16)
		const toDelete: { id: string; row: Row }[] = [];
		for (const { id, rowVersion } of input.deletes) {
			const row = await this.read(source, id, scope);
			// Ya no existe: lo que el cliente quería ya ocurrió. No es un conflicto.
			if (!row) {
				result.deleted.push(id);
				continue;
			}
			if (!sameVersion(row.rowVersion, rowVersion)) {
				result.conflicts.push({ op: 'delete', id, reason: 'version_mismatch', remote: { ...row } });
				continue;
			}
			toDelete.push({ id, row });
		}

		// -- aplicar: los handlers de dominio si los hay; si no, la fuente.
		// Las contraseñas llegan ya como hash: ni los handlers ni la fuente ven el texto en claro.
		for (const u of toUpdate) await this.hashPasswords(u.values, ctx);
		const updated = this.handlers.updateMany
			? await this.withVersions(source, await this.handlers.updateMany(toUpdate, ctx), scope)
			: await sequential(toUpdate, (u) => source.update(u.id, u.values, scope));
		// Filas que quien guarda deja de ver con su vista (SB-44): se guardan solo si lo confirmó.
		const left: LeavesScopeDetails['left'] = [];
		updated.forEach((row, i) => {
			const u = toUpdate[i]!;
			if (isLeft(row)) {
				left.push({ id: u.id, op: 'update' });
				events.push({ sheet: this.id, op: 'update', id: u.id, fields: Object.keys(u.values), rowVersion: null });
				return;
			}
			result.updated.push(this.mask({ ...row }));
			events.push({ sheet: this.id, op: 'update', id: u.id, fields: Object.keys(u.values), rowVersion: row.rowVersion });
		});

		if (this.handlers.deleteMany) await this.handlers.deleteMany(toDelete, ctx);
		else await sequential(toDelete, (d) => source.remove(d.id));
		for (const d of toDelete) {
			result.deleted.push(d.id);
			events.push({ sheet: this.id, op: 'delete', id: d.id, fields: [], rowVersion: null });
		}

		const toInsert = input.creates.map((c) => ({ values: { ...c.values } }));
		for (const c of toInsert) await this.hashPasswords(c.values, ctx);
		const created = this.handlers.insertMany
			? await this.withVersions(source, await this.handlers.insertMany(toInsert, ctx), scope)
			: await sequential(toInsert, (c) => source.insert(c.values, scope));
		created.forEach((row, i) => {
			const c = input.creates[i]!;
			if (isLeft(row)) {
				left.push({ id: row.id, key: c.key, op: 'create' });
				events.push({ sheet: this.id, op: 'create', id: row.id, fields: Object.keys(c.values), rowVersion: null });
				return;
			}
			result.created.push({ key: c.key, row: this.mask({ ...row }) });
			events.push({ sheet: this.id, op: 'create', id: String(row[this.idField]), fields: Object.keys(c.values), rowVersion: row.rowVersion });
		});

		if (left.length > 0) {
			// Sin confirmar, el lote entero se deshace (lanzar deshace la transacción) y la persona decide.
			if (!input.confirm?.leavesScope) {
				const details: LeavesScopeDetails = { left };
				throw new SpreadBaseError(
					409,
					'leaves_scope',
					left.length === 1 ? 'Al guardar dejarás de ver 1 fila' : `Al guardar dejarás de ver ${left.length} filas`,
					details
				);
			}
			result.left = left.map(({ id, key }) => (key ? { id, key } : { id }));
		}

		return { result, events };
	}

	/** Filas devueltas por un handler sin `rowVersion`: se vuelven a leer de la fuente, que lo calcula. */
	private async withVersions(source: SheetSource, rows: (Record<string, unknown> | LeftRow)[], scope: ReadScope): Promise<(Row | LeftRow)[]> {
		return sequential(rows, async (row) => {
			if (isLeft(row)) return row;
			if (row.rowVersion !== undefined && row.rowVersion !== null) return row as Row;
			const id = String(row[this.idField]);
			// No aparece con la vista de quien guarda: se guardó, pero ya no la ve (SB-44).
			return (await source.get(id, scope)) ?? ({ left: true, id } as LeftRow);
		});
	}

	private writableFields(): Set<string> {
		return new Set(
			Object.entries(this.definition.columns)
				.filter(([field, spec]) => !spec.readOnly && field !== this.idField)
				.map(([field]) => field)
		);
	}

	private async validateBatch(input: BatchInput, source: SheetSource, ctx: BatchContext, scope: ReadScope): Promise<void> {
		const problems: { path: string; message: string }[] = [];
		const seen = new Set<string>();
		const columns = this.definition.columns;
		/** Por columna lookup: id → rutas donde aparece. Se comprueban todos juntos al final. */
		const lookupIds = new Map<string, Map<string, string[]>>();

		const check = (path: string, values: Record<string, unknown>, row: Record<string, unknown>) => {
			for (const [field, value] of Object.entries(values)) {
				const spec = columns[field];
				const message = !spec
					? 'Campo inexistente'
					: spec.readOnly || field === this.idField
						? 'Campo de solo lectura'
						: (validateValue(spec, value) ?? spec.validate?.(value as CellValue, row) ?? null);
				if (message) problems.push({ path: `${path}.${field}`, message });
				else if (spec?.type === 'lookup' && !isBlank(value)) {
					const ids = lookupIds.get(field) ?? new Map<string, string[]>();
					const paths = ids.get(String(value)) ?? [];
					paths.push(`${path}.${field}`);
					ids.set(String(value), paths);
					lookupIds.set(field, ids);
				}
			}
		};

		for (const [i, u] of input.updates.entries()) {
			if (seen.has(u.id)) problems.push({ path: `updates[${i}].id`, message: 'Fila repetida en el lote' });
			seen.add(u.id);
			const targets = Object.fromEntries(Object.entries(u.changes).map(([f, c]) => [f, c?.to]));
			const current = (await this.read(source, u.id, scope)) ?? {};
			check(`updates[${i}].changes`, targets, { ...current, ...targets });
		}
		input.deletes.forEach((d, i) => {
			if (seen.has(d.id)) problems.push({ path: `deletes[${i}].id`, message: 'Fila repetida en el lote' });
			seen.add(d.id);
		});
		if (input.creates.length > 0 && !this.definition.allowInsert) {
			problems.push({ path: 'creates', message: 'La hoja no admite altas' });
		}
		if (input.deletes.length > 0 && !this.definition.allowDelete) {
			problems.push({ path: 'deletes', message: 'La hoja no admite bajas' });
		}
		input.creates.forEach((c, i) => {
			check(`creates[${i}].values`, c.values, c.values);
			for (const [field, spec] of Object.entries(columns)) {
				if (spec.required && field !== this.idField && !spec.readOnly && isBlank(c.values[field]) && spec.defaultValue == null) {
					problems.push({ path: `creates[${i}].values.${field}`, message: 'Obligatorio' });
				}
			}
		});

		// Una sola consulta por columna lookup, con todos los ids del lote.
		for (const [field, ids] of lookupIds) {
			const lookup = columns[field]!.lookup!;
			const found = new Set((await lookup.byIds([...ids.keys()], ctx)).map((row) => String(row[lookup.value])));
			for (const [id, paths] of ids) {
				if (!found.has(id)) for (const path of paths) problems.push({ path, message: 'No corresponde a ningún registro' });
			}
		}

		if (problems.length > 0) throw new ValidationError('El lote tiene valores inválidos', problems);
	}
}

/** Ids distintos y no vacíos, como texto. */
const unique = (values: unknown[]): string[] => [...new Set(values.filter((v) => !isBlank(v)).map(String))];

/** Los testigos son opacos: se comparan como texto (`1` y `"1"` son el mismo). */
const sameVersion = (a: unknown, b: unknown) => a !== null && a !== undefined && String(a) === String(b);

/** Una conexión de base no admite consultas en paralelo dentro de una transacción. */
async function sequential<T, R>(items: T[], fn: (item: T) => MaybePromise<R>): Promise<R[]> {
	const out: R[] = [];
	for (const item of items) out.push(await fn(item));
	return out;
}

/** `2097152` → `2 MB`. */
function formatSize(bytes: number): string {
	if (bytes >= 1024 ** 2) return `${Math.round((bytes / 1024 ** 2) * 10) / 10} MB`;
	if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${bytes} B`;
}

/** `application/pdf` → `PDF`, `image/jpeg` → `JPEG`. */
function describeType(type: string): string {
	return (EXTENSION[type] === 'jpg' ? 'jpeg' : (EXTENSION[type] ?? type)).toUpperCase();
}
