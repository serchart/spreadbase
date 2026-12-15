import type { BatchResult, CellValue, DistinctValue, ListQuery, Page, Row, SheetDefinition } from '@spreadbase/core';
import type { Sql } from './sql.ts';

type MaybePromise<T> = T | Promise<T>;

/**
 * Who reads and how much of the sheet (SB-44). `ctx` is the request context
 * (the user…): a source with a per-person view (`view: (ctx) => sql`…``)
 * reads only what that view allows. `where` is the extra condition of
 * `sheet.query`, outside the view: it only narrows. Sources without SQL
 * (memory, Mongo) do not take a `where`.
 */
export interface ReadScope {
	ctx?: Record<string, unknown>;
	where?: Sql;
}

/**
 * A row that was written but is no longer visible through the view of who
 * wrote it (SB-44): an insert outside the scope, an update that takes it out.
 */
export interface LeftRow {
	left: true;
	id: string;
}

export const isLeft = (value: unknown): value is LeftRow =>
	typeof value === 'object' && value !== null && (value as LeftRow).left === true && 'id' in value;

/**
 * De dónde lee y dónde escribe una hoja (SB-2). SpreadBase no es dueño de la
 * conexión: habla con esta interfaz. Hay una en memoria (`memorySource`), una
 * para Postgres (`postgresSource`) y una para Mongo (`mongoSource`).
 *
 * Cada fila lleva `rowVersion`, un testigo opaco que cambia cuando cambia la
 * fila (SB-4). La tabla del usuario no necesita nada especial: la fuente decide
 * cómo calcularlo (contador, huella del contenido, columna existente).
 */
export interface SheetSource {
	/** La llama la hoja una vez, al construirse: la fuente conoce las columnas. */
	attach?(definition: SheetDefinition): void;

	/** Orden y filtros del servidor. El orden **siempre** termina en el id. */
	list(query: ListQuery, scope?: ReadScope): MaybePromise<Page>;
	/** Posición 0-based de la fila en la misma consulta; `null` si la excluye. */
	position(id: string, query: ListQuery, scope?: ReadScope): MaybePromise<{ position: number | null; total: number }>;
	/** Una fila, si la vista de quien pregunta la incluye (el `where` no aplica aquí). */
	get(id: string, scope?: ReadScope): MaybePromise<Row | undefined>;
	/**
	 * Valores distintos de una columna con su cuenta, dentro de la consulta
	 * (SB-33), ordenados, hasta `limit`. Para la lista con casillas del filtro.
	 * Opcional: sin ella, el filtro solo ofrece condiciones.
	 */
	values?(field: string, query: ListQuery, limit: number, scope?: ReadScope): MaybePromise<DistinctValue[]>;

	/** Crea. Devuelve la fila con su `rowVersion`, o `LeftRow` si la vista de quien guarda ya no la ve. */
	insert(values: Record<string, CellValue>, scope?: ReadScope): MaybePromise<Row | LeftRow>;
	/** Escribe campos. Devuelve la fila resultante con su nuevo `rowVersion`, o `LeftRow` (ver `insert`). */
	update(id: string, values: Record<string, CellValue>, scope?: ReadScope): MaybePromise<Row | LeftRow>;
	remove(id: string): MaybePromise<void>;

	/**
	 * Corre `fn` en una transacción (SB-19). `tx` es la misma fuente atada a esa
	 * conexión. Si la fuente no la tiene, el motor aplica los lotes de uno en uno.
	 */
	transaction?<T>(fn: (tx: SheetTx) => Promise<T>): Promise<T>;
}

/** La fuente dentro de una transacción. */
export interface SheetTx extends SheetSource {
	/** Bloquea estas filas hasta el final de la transacción. Se llama con los ids ordenados. */
	lock(ids: string[]): Promise<void>;
	/** La conexión de la transacción: los handlers escriben con ella. */
	db: unknown;
	/** Guarda la idempotencia en la misma transacción que el lote (SB-18). */
	idempotency?: IdempotencyStore;
}

/** Llave de idempotencia → respuesta del lote que la usó. */
export interface IdempotencyStore {
	get(key: string): MaybePromise<{ bodyHash: string; result: BatchResult } | undefined>;
	put(key: string, bodyHash: string, result: BatchResult): MaybePromise<void>;
}
