import { filterKind, type QueryPage, type QueryRequest, type SchemaColumn, type SheetSchema, type ValuesResult } from '@spreadbase/core';
import { applyColumnOverrides, type ColumnOverride } from './columns';
import { GridController } from './GridController.svelte';
import { filterParams, remoteClient, type RemoteOptions } from './remote';
import type { CellValue, ColumnAction, ColumnDef, GridConfig, PageRequest, PageResult, QueryState, RemoteDataSource, SortSpec } from './types';

type Remote = Pick<ReturnType<typeof remoteClient>, 'upload' | 'lookup' | 'resolve'>;

export interface SheetOptions extends RemoteOptions {
	/**
	 * Lo que solo existe en el cliente, por columna (SB-23): un parche que se
	 * mezcla sobre la columna del servidor (`{ width: 300 }`), o una función que
	 * la recibe y devuelve la final. Un campo que no está en el esquema es una
	 * columna solo del cliente (p. ej. `type: 'action'`), al principio o al
	 * final (`at`), siempre de solo lectura.
	 */
	columns?: Record<string, ColumnOverride>;
	/** Atajo: un botón por fila al principio de la hoja, por acción (columnas `action`). */
	actions?: ColumnAction[];
	/** Borrador local. Con servidor, cualquier valor distinto de `none` usa IndexedDB. Default: `local`. */
	persist?: GridConfig['persist'];
	debug?: boolean;
	frozenColumns?: number;
	height?: string;
	/** Filas por petición. Default 60. */
	pageSize?: number;
	/** Máximo de filas retenidas en la ventana. Default 180. */
	windowSize?: number;
	/** Orden inicial, en lugar del de la hoja en el servidor (SB-33): `{ field: 'due_date', dir: 'desc' }`. */
	sort?: SortSpec;
	/** Búsqueda inicial de la caja de la barra (SB-44): la hoja abre ya buscando ese texto. */
	search?: string;
	/**
	 * Consultas (SB-44): la hoja con una condición escrita en el panel de
	 * consulta, o un resultado de solo lectura. La hoja no interpreta el SQL:
	 * se lo pasa a `fetch`, del anfitrión, que lo revisa y lo ejecuta.
	 */
	query?: SheetQuery;
}

/** Lo que el anfitrión responde a cada una de las tres lecturas (SB-44). */
export type QueryResponse = QueryPage | ValuesResult | { position: number | null; total: number };

export interface SheetQuery {
	/**
	 * Las tres lecturas de una consulta (página, valores del filtro y posición),
	 * todas con el mismo `sql`. En Aggy: `POST /tables/query`. Un error con
	 * mensaje (p. ej. el SQL no pasó la revisión) se muestra en el panel.
	 */
	fetch: (request: QueryRequest, signal?: AbortSignal) => Promise<QueryResponse>;
	/** SQL aplicado al abrir: la hoja abre ya con esa condición (o ese resultado). */
	sql?: string;
	/**
	 * El nombre que muestra el editor en su primera línea fija
	 * (`SELECT * FROM <table> WHERE`) y con el que autocompleta. Default: el id
	 * de la hoja.
	 */
	table?: string;
}

/** Un resultado de solo lectura, sin hoja del servidor detrás (SB-44): `new Sheet({ query })`. */
export interface ResultSource extends Omit<SheetOptions, 'query' | 'columns' | 'actions' | 'fixedFilters' | 'persist'> {
	query: SheetQuery & { sql: string };
}

const isResultSource = (source: unknown): source is ResultSource =>
	typeof source === 'object' && source !== null && 'query' in source && !('dataSource' in source);

/** Columna de un resultado (SB-44) → columna del grid, de solo lectura. */
function resultColumn(name: string, type: string): ColumnDef {
	return { field: name, label: name, type, readOnly: true, filterable: true, width: type === 'text' ? 180 : 130 };
}

/** La llave de cada fila de un resultado sin id: su posición en la consulta. */
const RESULT_KEY = '__row';


/**
 * Columnas del esquema del servidor → columnas del grid. Una columna `lookup`
 * busca y resuelve contra `/lookup/:field` de `remote` (SB-21). La usan la hoja
 * y el importador (SB-34), con el esquema de un formato.
 */
export function schemaColumns(columns: Record<string, SchemaColumn>, remote: Remote): ColumnDef[] {
	return Object.entries(columns).map(([field, spec]) => {
		const { pattern, searchable: _searchable, lookup, upload, ...rest } = spec;
		// Ordenar y filtrar desde el encabezado (SB-33): lo que el servidor sabe filtrar.
		const column: ColumnDef = { field, ...rest, filterable: filterKind(spec.type) !== null };
		// Texto largo (SB-38): el visor amplio de `longtext`.
		if (spec.type === 'text' && spec.multiline) column.type = 'longtext';
		if (upload) column.upload = { ...upload, send: (file) => remote.upload(field, file) };
		if (pattern) column.pattern = new RegExp(pattern);
		if (lookup) {
			column.lookup = {
				value: lookup.value,
				display: lookup.display,
				columns: lookup.columns,
				minLength: lookup.minLength,
				search: (q, page, signal) => remote.lookup(field, q, page, signal),
				resolve: lookup.resolvable ? (texts) => remote.resolve(field, texts) : undefined,
				ambiguous: new Map(),
				resolved: new Map()
			};
		}
		return column;
	});
}

/**
 * Una hoja del lado del cliente: el estado que el componente `<SpreadBase>`
 * dibuja —esquema, ventana de filas, cambios pendientes, historial, borrador,
 * conflictos, guardado—.
 *
 * - `new Sheet('/api/cases')`: contra un servidor de SpreadBase. El esquema se
 *   pide a `GET /api/cases/schema` al conectar (SB-12).
 * - `new Sheet({ id, columns, dataSource })`: sin servidor, con la definición
 *   escrita aquí (datos locales u otra fuente).
 * - `new Sheet({ query: { fetch, sql } })`: un resultado de solo lectura de una
 *   consulta (SB-44), con orden, filtros, búsqueda y copiar.
 *
 * Con `query.fetch`, `setQuery(sql)` aplica una condición a la hoja (sigue
 * editable: son sus filas) y `setQuery(null)` la quita.
 *
 * Crearlo no hace peticiones: `<SpreadBase>` llama a `connect()` al montarse,
 * así que se puede crear en el `<script>` de una página con SSR. Quien quiera
 * esperarlo fuera del componente puede llamar a `connect()` también.
 */
export class Sheet {
	/** El controlador del grid, cuando ya se conoce el esquema. Léelo para escuchar cambios. */
	grid = $state<GridController | null>(null);
	schema = $state<SheetSchema | null>(null);
	/** Por qué no se pudo conectar, si falló. */
	error = $state<string | null>(null);
	/** El SQL aplicado (SB-44): la condición de la hoja o el del resultado. `null`: sin consulta. */
	query = $state<string | null>(null);
	/** Por qué no se aplicó la última consulta (el SQL no pasó la revisión, cambios sin guardar…). */
	queryError = $state<string | null>(null);
	/** Se está aplicando una consulta. */
	queryLoading = $state(false);
	/** Columnas del último resultado de solo lectura, para autocompletar. */
	#resultColumns = $state<string[]>([]);
	readonly url: string | null;
	/** Un resultado de solo lectura, sin hoja del servidor detrás. */
	readonly isResult: boolean;

	#options: SheetOptions;
	#connecting: Promise<GridController> | null = null;
	#remote: ReturnType<typeof remoteClient> | null = null;

	constructor(source: string | GridConfig | ResultSource, options: SheetOptions = {}) {
		this.#options = options;
		this.isResult = false;
		if (typeof source === 'string') {
			this.url = source.replace(/\/+$/, '');
			this.query = options.query?.sql?.trim() || null;
		} else if (isResultSource(source)) {
			this.url = null;
			this.isResult = true;
			this.#options = { ...source };
			this.query = source.query.sql;
		} else {
			this.url = null;
			this.grid = new GridController(source);
		}
	}

	/** La hoja acepta consultas (SB-44): hay un `fetch` del anfitrión. */
	get queryable(): boolean {
		return !!this.#options.query?.fetch;
	}

	/** La tabla que nombra el editor de consultas: `query.table` o el id de la hoja. */
	get queryTable(): string {
		return this.#options.query?.table ?? this.schema?.id ?? 'resultado';
	}

	/** Las columnas que el editor autocompleta. */
	get queryColumns(): string[] {
		if (this.isResult) return this.#resultColumns;
		return Object.entries(this.schema?.columns ?? {})
			.filter(([, c]) => c.type !== 'password')
			.map(([field]) => field);
	}

	/** Abre o cierra el panel lateral «Consulta». */
	toggleQueryPanel(): void {
		this.grid?.toggleQuery();
	}

	/**
	 * El cliente HTTP de la hoja, con sus mismas cabeceras y `fetch`, y filtros
	 * fijos propios si se dan. Para piezas fuera del grid que hablan el mismo
	 * protocolo (`RecordForm`, SB-32). Sin servidor, `null`.
	 */
	client(fixedFilters?: RemoteOptions['fixedFilters']) {
		return this.url ? remoteClient(this.url, { ...this.#options, fixedFilters }) : null;
	}

	connect(): Promise<GridController> {
		if (this.grid) return Promise.resolve(this.grid);
		this.error = null;
		this.#connecting ??= this.#open().catch((err) => {
			this.error = err instanceof Error ? err.message : String(err);
			this.#connecting = null;
			throw err;
		});
		return this.#connecting;
	}

	/**
	 * Aplica una consulta (SB-44). En una hoja del servidor, `sql` es una
	 * condición sobre sus filas: la hoja sigue editable. En un resultado, es el
	 * `select` completo. `null` la quita. Con cambios sin guardar no cambia:
	 * hay que guardarlos o descartarlos antes. Si el anfitrión rechaza el SQL,
	 * la hoja se queda como estaba y el motivo queda en `queryError`.
	 */
	async setQuery(sql: string | null, options: { sort?: SortSpec | null } = {}): Promise<boolean> {
		const text = sql?.trim() || null;
		this.queryError = null;
		if (text === null && this.isResult) {
			this.queryError = 'Un resultado necesita una consulta';
			return false;
		}
		if (this.grid?.hasPendingChanges) {
			this.queryError = 'Guarda o descarta tus cambios antes de cambiar la consulta';
			return false;
		}
		if (!this.grid) {
			this.query = text;
			try {
				const grid = await this.connect();
				if (options.sort !== undefined) await grid.setSort(options.sort);
				return true;
			} catch (err) {
				this.queryError = err instanceof Error ? err.message : String(err);
				return false;
			}
		}
		this.queryLoading = true;
		try {
			const grid = await this.#build(text, options.sort);
			// El panel abierto sigue abierto con la hoja nueva: aplicar no lo cierra.
			grid.sidePanel = this.grid.sidePanel;
			this.query = text;
			this.grid = grid;
			return true;
		} catch (err) {
			this.queryError = err instanceof Error ? err.message : String(err);
			return false;
		} finally {
			this.queryLoading = false;
		}
	}

	async #open(): Promise<GridController> {
		const grid = await this.#build(this.query);
		this.grid = grid;
		return grid;
	}

	/** El controlador para una consulta (o sin ella): la hoja del servidor o el resultado. */
	async #build(sql: string | null, sort?: SortSpec | null): Promise<GridController> {
		if (this.isResult) return this.#buildResult(sql!, sort);
		const options = this.#options;
		const remote = (this.#remote ??= remoteClient(this.url!, options));
		const schema = (this.schema ??= await remote.schema());
		let dataSource: RemoteDataSource = {
			loadPage: remote.loadPage,
			locate: remote.locate,
			saveBatch: remote.saveBatch,
			queryable: true,
			values: remote.values,
			strategy: 'window',
			pageSize: options.pageSize,
			windowSize: options.windowSize
		};
		let columns = applyColumnOverrides(schemaColumns(schema.columns, remote), options.columns, options.actions);
		if (sql) {
			// La condición viaja al anfitrión en las tres lecturas; guardar sigue siendo el /batch de la hoja.
			const reads = this.#queryReads(sql, sort);
			const first = (await reads.first) as QueryPage;
			if (first.sheet !== schema.id) {
				throw new Error('La consulta no es un filtro de esta hoja: ábrela como resultado (Reportes)');
			}
			dataSource = { ...dataSource, loadPage: reads.loadPage, values: reads.values, locate: reads.locate };
			// `columns` del resultado: solo qué columnas se ven; el id y las del cliente siempre.
			const visible = new Set(first.columns.map((c) => c.name));
			columns = columns.filter((c) => c.field === schema.idField || !(c.field in schema.columns) || visible.has(c.field));
		}
		// Con filtros fijos (SB-28), el borrador local es de esa parte: el estado de
		// cuenta de un cliente no se mezcla con el de otro.
		const scope = filterParams(options.fixedFilters).map(([k, v]) => `${k}=${v}`).join('&');
		return new GridController({
			id: scope ? `${schema.id}?${scope}` : schema.id,
			idField: schema.idField,
			allowInsert: schema.allowInsert,
			allowDelete: schema.allowDelete,
			columns,
			// Los nombres y miniaturas de los `lookup` de cada tramo los guarda el
			// controlador, igual que con una fuente escrita a mano (SB-39).
			dataSource,
			persist: options.persist ?? 'local',
			debug: options.debug,
			frozenColumns: options.frozenColumns,
			height: options.height,
			sort: sort ?? options.sort,
			search: options.search,
			// Con filtros fijos, las altas nacen dentro de esa parte (un contacto nuevo es de ese cliente).
			fixedValues: fixedValues(options.fixedFilters)
		});
	}

	/** Un resultado de solo lectura (SB-44): las columnas y sus tipos vienen en la respuesta. */
	async #buildResult(sql: string, sort?: SortSpec | null): Promise<GridController> {
		const options = this.#options;
		const reads = this.#queryReads(sql, sort, true);
		const first = (await reads.first) as QueryPage;
		this.#resultColumns = first.columns.map((c) => c.name);
		const grid = new GridController({
			id: `result:${sql}`,
			idField: RESULT_KEY,
			allowInsert: false,
			allowDelete: false,
			columns: first.columns.map((c) => resultColumn(c.name, c.type)),
			dataSource: {
				loadPage: reads.loadPage,
				values: reads.values,
				queryable: true,
				strategy: 'window',
				pageSize: options.pageSize,
				windowSize: options.windowSize
			},
			persist: 'none',
			debug: options.debug,
			frozenColumns: options.frozenColumns,
			height: options.height,
			sort: sort ?? options.sort
		});
		// Un resultado abre con su consulta a la vista.
		grid.sidePanel = 'query';
		return grid;
	}

	/**
	 * Las tres lecturas de una consulta por el `fetch` del anfitrión. La primera
	 * página se pide una vez para conocer las columnas y se reutiliza cuando el
	 * grid la pide: abrir una consulta cuesta una petición, no dos.
	 */
	#queryReads(sql: string, sort?: SortSpec | null, result = false) {
		const fetchQuery = this.#options.query!.fetch;
		const limit = this.#options.pageSize ?? 60;
		const keyed = (page: QueryPage): PageResult => {
			if (!result) return page as PageResult;
			return { ...page, rows: page.rows.map((row, i) => ({ ...row, [RESULT_KEY]: String(page.offset + i) })) };
		};
		const firstRequest = { op: 'page' as const, sql, offset: 0, limit, sort: sort ?? this.#options.sort ?? null, columnFilters: [], search: '' };
		const first = fetchQuery(firstRequest);
		let cached: Promise<QueryResponse> | null = first;
		const sameAsFirst = (r: PageRequest) =>
			r.offset === 0 && r.limit === limit && !r.columnFilters?.length && !r.search?.trim() && JSON.stringify(r.sort ?? null) === JSON.stringify(firstRequest.sort);
		return {
			first,
			loadPage: async (request: PageRequest, signal: AbortSignal): Promise<PageResult> => {
				if (cached && sameAsFirst(request)) {
					const hit = cached;
					cached = null;
					return keyed((await hit) as QueryPage);
				}
				cached = null;
				const { offset, limit: size, sort: s, columnFilters, search } = request;
				return keyed((await fetchQuery({ op: 'page', sql, offset, limit: size, sort: s ?? null, columnFilters: columnFilters ?? [], search: search ?? '' }, signal)) as QueryPage);
			},
			values: async (field: string, state: QueryState, signal?: AbortSignal) =>
				(await fetchQuery({ op: 'values', sql, field, sort: null, columnFilters: state.columnFilters ?? [], search: state.search ?? '' }, signal)) as ValuesResult,
			locate: async (id: unknown, signal: AbortSignal, state?: QueryState) =>
				(
					(await fetchQuery(
						{ op: 'position', sql, id: String(id), sort: state?.sort ?? null, columnFilters: state?.columnFilters ?? [], search: state?.search ?? '' },
						signal
					)) as { position: number | null }
				).position
		};
	}
}

/** Los filtros fijos de un solo valor, como valores de las filas nuevas (SB-28). */
function fixedValues(filters: SheetOptions['fixedFilters']): Record<string, CellValue> | undefined {
	const entries = Object.entries(filters ?? {}).filter(
		(e): e is [string, string | number | boolean] => e[1] !== null && e[1] !== undefined && !Array.isArray(e[1])
	);
	return entries.length ? Object.fromEntries(entries) : undefined;
}
