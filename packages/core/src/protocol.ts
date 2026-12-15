/**
 * Protocolo HTTP entre `@spreadbase/client` y `@spreadbase/server` (SB-5).
 * Origen: `open-collect-crm/docs/07-anexo-datagrid-engine.md` §11.13–§11.14.
 */
import type { CellValue } from './values.ts';
import type { RemoteChangePolicy } from './schema.ts';
import type { ColumnFilter } from './filters.ts';

export type { RemoteChangePolicy };

/**
 * Testigo de versión de una fila. **Opaco**: el cliente solo lo guarda y lo
 * devuelve; solo importa si es igual o distinto. Lo pone la fuente: un contador
 * en memoria, una huella del contenido en Postgres (SB-4).
 */
export type Version = string | number;

/** Una fila tal como la devuelve el servidor: sus campos más el testigo de versión. */
export type Row = Record<string, unknown> & { rowVersion: Version };

/** `?offset&limit&sort=campo:asc|desc&search=&columnFilters=[…]&<campo>=a,b` */
export interface ListQuery {
	offset: number;
	limit: number;
	sort: { field: string; dir: 'asc' | 'desc' } | null;
	/** Por campo: valores admitidos (filtros fijos, SB-28). En la URL, `?<campo>=a,b`. */
	fixedFilters: Record<string, string[]>;
	search: string;
	/** Filtros por columna de la persona (SB-33): valores o condición, uno por columna, con Y. */
	columnFilters?: ColumnFilter[];
}

export interface Page<R = Row> {
	rows: R[];
	/** Filas totales de la consulta, no solo las devueltas. */
	total: number;
	offset: number;
	limit: number;
	/** Versión global de la fuente. Si cambia entre dos páginas, los datos cambiaron en medio. */
	version: number;
	/**
	 * Por columna `lookup`: el nombre (`display`) de cada id del tramo, para que
	 * la celda no muestre ids (SB-21).
	 */
	labels?: Record<string, Record<string, string>>;
	/** Por columna `lookup` con `avatar.image`: id → URL de su imagen (SB-29). */
	images?: Record<string, Record<string, string>>;
	/** Por columna `lookup` con `avatar.iconField`: id → nombre de su ícono (SB-39). */
	icons?: Record<string, Record<string, string>>;
}

/** `GET /lookup/:field?q&offset&limit` */
export interface LookupQuery {
	q: string;
	offset: number;
	limit: number;
}

/** Un tramo del recurso de un `lookup`. */
export interface LookupResult {
	rows: Record<string, unknown>[];
	total: number;
	offset: number;
	limit: number;
}

/** `POST /lookup/:field/resolve` → por texto pegado, las filas que coinciden. */
export interface ResolveResult {
	matches: Record<string, Record<string, unknown>[]>;
}

export interface Position {
	id: string;
	/** 0-based; `null` si la consulta excluye la fila. */
	position: number | null;
	total: number;
}

// -- lote de guardado -------------------------------------------------------

export interface CreateInput {
	/** Clave temporal del cliente. Vuelve en la respuesta junto al id real. */
	key: string;
	values: Record<string, CellValue>;
}

/** Un campo cambiado: el valor que el cliente leyó (`from`) y el que quiere (`to`). */
export interface FieldChange {
	from: CellValue;
	to: CellValue;
}

export interface UpdateInput {
	id: string;
	/** Versión que el cliente leyó. Si coincide, nadie más tocó la fila. */
	rowVersion: Version;
	/** Solo los campos que cambian. */
	changes: Record<string, FieldChange>;
	/**
	 * Lo que el cliente leyó en las columnas escribibles que **no** cambia.
	 * Si el valor actual de una ya es otro, la cambió otro usuario (SB-16).
	 */
	base?: Record<string, CellValue>;
}

export interface DeleteInput {
	id: string;
	rowVersion: Version;
}

export interface BatchInput {
	creates: CreateInput[];
	updates: UpdateInput[];
	deletes: DeleteInput[];
	/**
	 * Lo que la persona ya confirmó (SB-44). `leavesScope`: guardar aunque
	 * alguna fila deje de verse con la vista de quien guarda; sin él, el lote
	 * se deshace y responde `409 leaves_scope` con esas filas.
	 */
	confirm?: { leavesScope?: boolean };
}

/** Un campo que cambiaron el cliente y otro usuario, a valores distintos. */
export interface FieldConflict {
	field: string;
	from: CellValue;
	yours: CellValue;
	remote: unknown;
}

/**
 * Una operación que no se aplicó.
 * - `field_conflict`: uno o más campos los cambiaron ambos.
 * - `version_mismatch`: la fila cambió y la política es `strict`, o es una baja
 *   sobre una fila que otro editó (G-16).
 * - `not_found`: otro usuario la eliminó.
 */
export interface Conflict {
	op: 'update' | 'delete';
	id: string;
	reason: 'field_conflict' | 'version_mismatch' | 'not_found';
	fields?: FieldConflict[];
	/** La fila vigente, para resolver sin otra petición; `null` si ya no existe. */
	remote: Row | null;
}

/** Fila aplicada que traía cambios ajenos en otros campos (política `merge`). */
export interface Notice {
	id: string;
	fields: string[];
}

export interface BatchResult {
	created: { key: string; row: Row }[];
	updated: Row[];
	deleted: string[];
	notices: Notice[];
	conflicts: Conflict[];
	/**
	 * Filas guardadas que quien guardó ya no ve con su vista (SB-44): salen de
	 * su hoja. `key` en las altas. Solo con `confirm.leavesScope`.
	 */
	left?: { id: string; key?: string }[];
}

/** Detalle de `409 leaves_scope` (SB-44): las filas que dejarían de verse. */
export interface LeavesScopeDetails {
	left: { id: string; key?: string; op: 'create' | 'update' }[];
}

/** Tipo de una columna del resultado de una consulta (SB-44). */
export type QueryColumnType = 'text' | 'number' | 'date' | 'datetime' | 'boolean';

/** Una columna del resultado de una consulta, con su tipo de SpreadBase. */
export interface QueryColumn {
	name: string;
	type: QueryColumnType;
}

/**
 * Página de una consulta (SB-44). `sheet`: la hoja de la que son las filas si
 * el resultado es editable (`sheet.query`); sin él, solo lectura (`sb.query`).
 */
export interface QueryPage {
	rows: Record<string, unknown>[];
	columns: QueryColumn[];
	total: number;
	offset: number;
	limit: number;
	sheet?: string;
	labels?: Record<string, Record<string, string>>;
	images?: Record<string, Record<string, string>>;
	icons?: Record<string, Record<string, string>>;
}

/**
 * Lo que la hoja en modo resultado pide al anfitrión (SB-44): las tres
 * lecturas llevan la misma consulta. `sql` es el texto del panel; el anfitrión
 * lo revisa antes de ejecutarlo.
 */
export type QueryRequest =
	| ({ op: 'page'; sql: string; offset: number; limit: number } & QueryReadState)
	| ({ op: 'values'; sql: string; field: string } & QueryReadState)
	| ({ op: 'position'; sql: string; id: string } & QueryReadState);

/** Orden, filtros por columna y búsqueda de una lectura en modo resultado. */
export interface QueryReadState {
	sort?: { field: string; dir: 'asc' | 'desc' } | null;
	columnFilters?: ColumnFilter[];
	search?: string;
}

/** Lo que emite el servidor por cada fila aplicada (SB-8). */
export interface ChangeEvent {
	sheet: string;
	op: 'create' | 'update' | 'delete';
	id: string;
	fields: string[];
	rowVersion: Version | null;
}
