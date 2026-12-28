/**
 * Contratos del DataGrid tipo hoja de cálculo.
 *
 * El componente es agnóstico del backend: recibe un `GridConfig` con la
 * definición de columnas y un `DataSource`. Nada se escribe en el servidor
 * hasta que el usuario pulsa "Guardar".
 */

import type { Component } from 'svelte';
import type { AvatarSpec, ColumnFilter, FileRef, ValuesResult } from '@spreadbase/core';

export type { AvatarSpec, ColumnFilter, ValuesResult };

/** Orden de la hoja: una columna y su sentido (SB-33). */
export interface SortSpec {
	field: string;
	dir: 'asc' | 'desc';
}

/** El valor de una celda; los archivos (`file`, `folder`, SB-38) son `FileRef` o lista de `FileRef`. */
export type CellValue = string | number | boolean | null | FileRef | FileRef[] | string[];

export interface Option {
	value: string;
	label: string;
	/**
	 * Nombre de un ícono del registro (`registerIcons`): se pinta antes de la
	 * etiqueta, en la celda y en la lista del editor (SB-39).
	 */
	icon?: string;
	/** Datos extra que quiera arrastrar la fuente (no se persisten). */
	meta?: Record<string, unknown>;
}

/** Fila de trabajo. `__key` es identidad interna y no viaja al backend. */
export interface GridRow {
	__key: string;
	[field: string]: unknown;
}

export interface ColumnDef {
	field: string;
	label: string;
	/** Nombre del tipo de celda registrado en el `cellTypeRegistry`. */
	type: string;
	width?: number;
	readOnly?: boolean;
	required?: boolean;
	align?: 'left' | 'center' | 'right';
	/** Valor por defecto al crear una fila nueva. */
	defaultValue?: CellValue | (() => CellValue);

	// --- text y password ---
	minLength?: number;
	maxLength?: number;
	pattern?: RegExp;
	patternMessage?: string;

	// --- number ---
	min?: number;
	max?: number;
	precision?: number;
	prefix?: string;
	suffix?: string;
	thousands?: boolean;

	// --- select (lista fija) ---
	options?: Option[];

	// --- image ---
	/** `round` la pinta como avatar. */
	shape?: 'round' | 'square';

	// --- image y file: subir archivos (SB-30) ---
	upload?: UploadDef;

	// --- lookup (registro de otro recurso, en mini tabla; SB-21) ---
	lookup?: LookupDef;

	// --- text y lookup ---
	/** Miniatura antes del texto: foto, iniciales o ícono (SB-29). */
	avatar?: AvatarSpec;

	// --- remote-select (fuente externa) ---
	search?: (query: string) => Promise<Option[]>;
	/** Etiquetas conocidas de antemano, para pintar valores ya guardados. */
	preloadLabels?: [string, string][];
	/** Mínimo de caracteres antes de disparar la búsqueda. */
	minSearchLength?: number;

	/**
	 * Al cambiar esta celda, llena otras de la misma fila (SB-46): `{ campo: valor }`,
	 * o `null` para no tocar nada. Escribir, pegar o `setValues` lo disparan;
	 * deshacer no, porque todo es **una sola acción** del historial. Lo llenado no
	 * llena a su vez.
	 */
	fills?: (value: CellValue, row: GridRow, before: CellValue) => Record<string, CellValue> | null;

	/** Validador adicional propio de la columna. Devuelve mensaje o null. */
	validate?: (value: CellValue, row: GridRow, column: ColumnDef) => string | null;

	/**
	 * Fuera de la vista: la columna no se pinta, pero su valor sigue en la fila.
	 * Para lo que ya dice el contexto (el cliente, en la Ficha de ese cliente).
	 */
	hidden?: boolean;

	/**
	 * Se ordena y filtra desde su encabezado (SB-33). Lo pone `Sheet` en las
	 * columnas del servidor que lo admiten; una columna solo del cliente no se
	 * filtra (el servidor no la conoce). `false` lo apaga en una columna.
	 */
	filterable?: boolean;

	// --- action ---
	/** Botón por fila de las columnas `type: 'action'`. */
	action?: ColumnAction;
}

/** Lo que devuelve el servidor al subir un archivo (SB-30). */
export interface UploadResult {
	url: string;
	/** Nombre limpio con el que se guardó. */
	name: string;
	/** Tipo real, revisado por el contenido. */
	type: string;
	size: number;
}

/**
 * Subir archivos a una columna `image` o `file` (SB-30). Con servidor, `Sheet`
 * la arma sola desde el esquema; sin servidor, `send` es de la app.
 */
export interface UploadDef {
	/** Tamaño máximo en bytes: se revisa antes de enviar. */
	maxSize?: number;
	/** Tipos aceptados (`image/png`, `application/pdf`…): filtran el selector de archivos. */
	accept?: string[];
	/** Envía el archivo y devuelve dónde quedó. */
	send: (file: File) => Promise<UploadResult>;
}

/** Una columna de la mini tabla de un `lookup`: solo se muestra, con el formato de su tipo. */
export type LookupColumnDef = Pick<
	ColumnDef,
	'label' | 'type' | 'width' | 'align' | 'precision' | 'prefix' | 'suffix' | 'thousands' | 'shape' | 'options'
>;

/**
 * Columna `lookup` en el cliente (SB-21). La celda guarda `row[value]` y
 * muestra `row[display]`. Con servidor, `Sheet` la arma sola a partir del
 * esquema; sin servidor, se escribe aquí con sus propias funciones.
 */
export interface LookupDef {
	value: string;
	display: string;
	/** Columnas de la mini tabla. Con una sola, no se pinta encabezado. */
	columns: Record<string, LookupColumnDef>;
	minLength?: number;
	/** Filas por tramo del popover. Default 50. */
	pageSize?: number;
	/** Un tramo del recurso. */
	search: (
		q: string,
		page: { offset: number; limit: number },
		signal: AbortSignal
	) => Promise<{ rows: Record<string, unknown>[]; total: number }>;
	/** Texto pegado → filas que coinciden. Sin ella, lo no resuelto queda marcado. */
	resolve?: (texts: string[]) => Promise<Record<string, Record<string, unknown>[]>>;
	/** Estado del cliente: texto pegado (normalizado) → cuántos registros coinciden, si más de uno. */
	ambiguous?: Map<string, number>;
	/**
	 * Texto pegado (normalizado) → id, cuando el servidor lo resolvió a un solo
	 * registro por otro campo que no es el nombre (`resolveBy`, SB-34).
	 */
	resolved?: Map<string, string>;
}

/**
 * Botón de una columna de acción: uno por fila, con icono y texto.
 *
 * La columna no guarda datos: no se valida, no se copia al portapapeles y
 * nunca queda sucia. Su `field` solo la identifica.
 */
export interface ColumnAction {
	/**
	 * Texto del botón. Siempre va en `aria-label` y `title`, se muestre o no.
	 * Fijo («Ficha») o sacado de la fila (`(row) => \`#${row.folio}\``, SB-39):
	 * la función recibe la fila de la hoja (sus columnas, también las ocultas).
	 */
	label: string | ((row: GridRow) => string);
	/** Icono de `@lucide/svelte` (el componente, no su nombre). */
	icon?: Component;
	/** Mostrar el texto junto al icono. Default: `true`. Con `false`, solo icono. */
	showLabel?: boolean;
	/** Qué hacer al pulsarlo. Recibe la fila actual y su posición, 0-based. */
	onclick: (row: GridRow, rowIndex: number) => void;
	/**
	 * Cómo se ve el botón. Default: discreto, un botón fantasma centrado.
	 * - `primary`: con el color de acento, como la acción principal de la página.
	 * - `cell`: como una celda de texto que se abre al pulsarla (un resumen que
	 *   lleva a su diálogo): alineado a la izquierda, ocupa la celda, el texto se
	 *   recorta con «…» y el `icon` va al final, tenue hasta pasar el ratón. Sin
	 *   borde de botón; al pasar el ratón, el fondo de hover de la hoja.
	 *
	 * ```ts
	 * { label: (row) => summaryOf(row), variant: 'cell', placeholder: 'Sin configurar', icon: ChevronRight, onclick }
	 * ```
	 */
	variant?: 'default' | 'primary' | 'cell';
	/**
	 * Texto atenuado cuando el de la fila sale vacío (`label: (row) => ''`),
	 * con cualquier `variant` y `showLabel`. También es el nombre accesible del
	 * botón en esa fila. Sin él, la celda muestra solo el ícono.
	 */
	placeholder?: string;
}

/** Un error de validación, con su ubicación exacta en la grilla. */
export interface GridIssue {
	/** Llave interna `rowKey::field`. */
	id: string;
	/** Clave de la fila. Con fuente remota es la única forma de llegar a una fila no cargada. */
	rowKey: string;
	/** Índice de columna, 0-based. */
	x: number;
	/** Índice de fila en la hoja cargada, 0-based; `-1` si la fila está fuera de la ventana. */
	y: number;
	/** Número de fila visible, 1-based: la posición global, cargada o no. */
	row: number;
	field: string;
	label: string;
	message: string;
}

/**
 * Tipo de cambio pendiente de una fila.
 *
 * `unchanged` existe porque una fila puede figurar en el registro **sin tener
 * cambios**: una fila del servidor intacta pero con un valor que no valida. El
 * tipo de cambio y los errores son ejes independientes; mezclarlos en un solo
 * estado obligaría a inventar combinaciones como «creada-con-error».
 */
export type RowChangeState = 'created' | 'updated' | 'deleted' | 'unchanged';

/** Pestaña del panel de cambios. */
export type ChangesFilter = 'all' | 'created' | 'updated' | 'deleted' | 'errors' | 'conflicts';

/**
 * Por qué una fila quedó en conflicto al guardar (§11.14):
 *
 * - `field_conflict`: tú y otro usuario cambiaron los mismos campos.
 * - `version_mismatch`: la fila cambió y la colección es estricta, o
 *   eliminaste una fila que otro editó (G-16).
 * - `not_found`: otro usuario la eliminó.
 */
export type ConflictReason = 'field_conflict' | 'version_mismatch' | 'not_found';

/** Un campo en conflicto, ya formateado: Original · Tuyo · Remoto (G-17). */
export interface ConflictField {
	field: string;
	label: string;
	originalText: string;
	yoursText: string;
	remoteText: string;
	/** Lo que el usuario ya eligió para este campo, si eligió. */
	choice?: 'mine' | 'remote';
}

/**
 * Fila guardada que se combinó con cambios de otro usuario en otros campos
 * (G-15, política `merge`). Informativo: ya está guardada, no hay que decidir.
 */
export interface MergeNotice {
	rowKey: string;
	id: unknown;
	/** Posición global, 0-based, o `null` si es desconocida. */
	position: number | null;
	/** Los campos que cambió el otro usuario, con el valor que quedó. */
	fields: { field: string; label: string; valueText: string }[];
}

export interface RowConflictView {
	op: 'update' | 'delete';
	reason: ConflictReason;
	/** Solo en `field_conflict`. */
	fields: ConflictField[];
}

/** Una celda dentro del registro de cambios, ya formateada para mostrarse. */
export interface CellChange {
	field: string;
	label: string;
	/** Texto del valor confirmado. Vacío en filas nuevas: no hay valor previo. */
	previousText: string;
	/** Texto del valor actual. Vacío en filas eliminadas. */
	currentText: string;
	/** `error` prevalece sobre `changed`: una celda tocada e inválida es un error. */
	state: 'changed' | 'error';
	message?: string;
}

/** Una fila del registro de cambios, con sus celdas relevantes. */
export interface RowChange {
	key: string;
	id: unknown;
	/**
	 * Índice en la hoja cargada, 0-based. `null` en eliminadas y, con fuente
	 * remota, en filas que quedaron fuera de la ventana.
	 */
	rowIndex: number | null;
	/**
	 * Posición global, 0-based: la que tendría en el dataset completo. Igual a
	 * `rowIndex` con fuente local. `null` solo en eliminadas.
	 */
	position: number | null;
	state: RowChangeState;
	okCells: number;
	errorCells: number;
	cells: CellChange[];
	/** La fila quedó en conflicto al guardar y espera que el usuario decida. */
	conflict?: RowConflictView;
}

/** Contadores por fila. Una fila creada nunca cuenta como editada. */
export interface RowSummary {
	created: number;
	updated: number;
	deleted: number;
	/** Filas con al menos una celda inválida, sea cual sea su tipo de cambio. */
	withErrors: number;
	/** Filas en conflicto sin resolver. No se reenvían hasta resolverlas. */
	conflicts: number;
	/** Filas distintas con algo pendiente. **No** es la suma de los anteriores. */
	total: number;
}

export interface ChangeSetUpdate {
	key: string;
	id: unknown;
	/** Solo los campos que cambiaron respecto al baseline. */
	changes: Record<string, CellValue>;
	row: GridRow;
}

export interface ChangeSet {
	creates: GridRow[];
	updates: ChangeSetUpdate[];
	deletes: { key: string; id: unknown; row: GridRow }[];
	/** Con `allowReorder`, si se movió alguna fila: todas, en su orden final (SB-45). */
	order?: GridRow[];
}

/**
 * Resultado de un intento de guardado. Unión discriminada para que la UI
 * no tenga que adivinar qué pasó a partir de un booleano y un string.
 */
export type SaveResult =
	/** Hay celdas inválidas: no se llegó a llamar al backend. */
	| { status: 'invalid'; issues: GridIssue[] }
	/**
	 * El backend rechazó la operación o hubo un fallo de red. `problems`: los
	 * valores que el servidor rechazó, por fila y campo (ya marcados en su celda).
	 */
	| { status: 'error'; message: string; problems?: { rowKey: string; field: string | null; message: string }[] }
	/**
	 * Guardar haría que la persona dejara de ver `rows` filas (SB-44): no se
	 * guardó nada. `save({ confirmLeavesScope: true })` guarda de todos modos.
	 */
	| { status: 'confirm'; reason: 'leaves_scope'; message: string; rows: number }
	/**
	 * Guardado hecho, con el desglose de lo aplicado. Con fuente remota puede
	 * ser parcial (G-11): `conflicts` filas quedaron pendientes de resolver y
	 * `notices` se aplicaron conservando cambios de otros usuarios.
	 */
	| {
			status: 'ok';
			summary: { creates: number; updates: number; deletes: number; conflicts?: number; notices?: number };
	  }
	/** No había nada pendiente que guardar. */
	| { status: 'noop' };

/** Fuente con el dataset completo en memoria: `load()` trae todas las filas. */
export interface LocalDataSource {
	load: () => Promise<Record<string, unknown>[]>;
	/** Recibe el changeset completo. Debe lanzar excepción si falla. */
	save?: (changeSet: ChangeSet) => Promise<void>;
}

// -- lote de guardado remoto (§11.13, §11.14) -------------------------------

type Values = Record<string, unknown>;

/** Lo que cambió, agrupado por operación. El servidor decide el orden. */
export interface BatchRequest {
	/** `key`: clave temporal del cliente; vuelve en la respuesta junto al id real. */
	creates: { key: string; values: Values }[];
	/**
	 * Solo los campos cambiados, de → a. `rowVersion`: el testigo que el cliente
	 * leyó (opaco). `base`: lo leído en las escribibles que no cambió.
	 */
	updates: {
		id: unknown;
		rowVersion: unknown;
		changes: Record<string, { from: unknown; to: unknown }>;
		base: Record<string, unknown>;
	}[];
	deletes: { id: unknown; rowVersion: unknown }[];
	/** Lo que la persona ya confirmó (SB-44): guardar aunque deje de ver alguna fila. */
	confirm?: { leavesScope?: boolean };
}

export interface BatchConflict {
	op: 'update' | 'delete';
	id: unknown;
	reason: ConflictReason;
	/** Solo en `field_conflict`: lo que leíste, lo que quieres y lo que hay. */
	fields?: { field: string; from: unknown; yours: unknown; remote: unknown }[];
	/** La fila vigente en el servidor, para resolver sin otra petición. `null` si ya no existe. */
	remote: Values | null;
}

/** Resultado por fila: lo aplicado y lo que entró en conflicto, en la misma respuesta (G-11). */
export interface BatchResponse {
	created: { key: string; row: Values }[];
	updated: Values[];
	deleted: unknown[];
	/** Filas aplicadas que traían cambios ajenos en otros campos, conservados (G-15). */
	notices: { id: unknown; fields: string[] }[];
	conflicts: BatchConflict[];
	/** Filas guardadas que quien guardó ya no ve (SB-44): salen de la hoja. `key` en las altas. */
	left?: { id: unknown; key?: string }[];
}

/** Tramo pedido a una fuente remota. `offset` es la posición global de la primera fila. */
export interface PageRequest {
	offset: number;
	limit: number;
	/** Orden de la persona (SB-33). Sin él, el de la hoja en el servidor. */
	sort?: SortSpec | null;
	/** Filtros por columna de la persona (SB-33). */
	columnFilters?: ColumnFilter[];
	/** Búsqueda de la barra (SB-44). */
	search?: string;
}

/** La consulta vigente de la hoja, sin paginación: orden y filtros. */
export type QueryState = Pick<PageRequest, 'sort' | 'columnFilters' | 'search'>;

export interface PageResult {
	rows: Record<string, unknown>[];
	/** Filas totales de la consulta en el servidor, no solo las devueltas. */
	total: number;
	/** Por columna `lookup`: id → nombre, de las filas del tramo. */
	labels?: Record<string, Record<string, string>>;
	/** Por columna `lookup` con `avatar.image`: id → URL de su imagen (SB-29). */
	images?: Record<string, Record<string, string>>;
	/** Por columna `lookup` con `avatar.iconField`: id → nombre de su ícono (SB-39). */
	icons?: Record<string, Record<string, string>>;
}

/**
 * Fuente remota: el servidor tiene las filas y el grid solo retiene una
 * **ventana** de ellas. Ver `07-anexo-datagrid-engine.md` §11.
 *
 * Ordenar y filtrar son del servidor; la función recibe el tramo y debe
 * respetar un orden estable entre llamadas (con desempate por la PK), o al
 * paginar habría filas repetidas y perdidas.
 */
export interface RemoteDataSource {
	/**
	 * Un tramo. Los `labels`, `images` e `icons` que traiga (los nombres y la
	 * miniatura de los registros de sus `lookup`) entran a la caché del grid
	 * antes de pintar, venga la fuente de `Sheet(url)` o escrita a mano (SB-39).
	 */
	loadPage: (request: PageRequest, signal: AbortSignal) => Promise<PageResult>;
	/**
	 * Guarda un lote (§11.13). `idempotencyKey` identifica el intento: un
	 * reintento del mismo lote la reutiliza para que el servidor no lo aplique
	 * dos veces (G-12). Debe lanzar si falla la red o el servidor.
	 */
	saveBatch?: (batch: BatchRequest, idempotencyKey: string) => Promise<BatchResponse>;
	/**
	 * Posición global actual de una fila, 0-based, o `null` si la consulta ya
	 * no la incluye. La usa «Ir a la fila» del panel de cambios para llegar a
	 * una fila fuera de la ventana (decisión G-1). Sin ella se usa la última
	 * posición conocida, que puede haber cambiado si otros editaron.
	 */
	locate?: (id: unknown, signal: AbortSignal, query?: QueryState) => Promise<number | null>;
	/**
	 * La fuente respeta `sort`, `columnFilters` y `search` de `PageRequest` (SB-33): el grid
	 * ofrece ordenar y filtrar desde el encabezado. `Sheet` la marca.
	 */
	queryable?: boolean;
	/** Valores distintos de una columna dentro de la consulta: la lista con casillas del filtro. */
	values?: (field: string, query: QueryState, signal?: AbortSignal) => Promise<ValuesResult>;
	/**
	 * Estrategia de desplazamiento (decisión G-5). `'window'`: ventana
	 * deslizante que pide páginas al acercarse a un borde y descarta las del
	 * extremo contrario. `'virtual'` —barra de scroll del total— está prevista.
	 */
	strategy?: 'window';
	/** Filas por petición. Default 60. */
	pageSize?: number;
	/**
	 * Máximo de filas retenidas en la ventana. Default 180. Cada desplazamiento
	 * reconstruye la ventana en la hoja con un coste proporcional a este valor
	 * (~0,2 ms por fila con 13 columnas): subirlo produce tirones al desplazarse.
	 */
	windowSize?: number;
}

export type DataSource = LocalDataSource | RemoteDataSource;

export const isRemoteSource = (source: DataSource): source is RemoteDataSource =>
	'loadPage' in source;

/** Una opción propia del menú de la fila (SB-47). */
export interface GridRowMenuItem {
	label: string;
	/** Texto del atajo, a la derecha. Solo se muestra. */
	shortcut?: string;
	onclick: () => void;
}

export interface GridConfig {
	/** Identificador estable: se usa como llave de persistencia local. */
	id: string;
	columns: ColumnDef[];
	dataSource: DataSource;
	/** Campo que actúa como PK del registro. Default: `id`. */
	idField?: string;
	allowInsert?: boolean;
	allowDelete?: boolean;
	/**
	 * El orden de las filas es parte de los datos y la persona lo cambia (SB-45):
	 * arrastrando el agarre junto al número de fila, con Alt+↑/↓ o desde el menú
	 * de la fila. Mover cuenta como cambio pendiente y entra al historial; al
	 * guardar, `ChangeSet.order` trae las filas en su orden final.
	 *
	 * Solo con fuente local: con una remota el orden lo da la consulta. Default: `false`.
	 */
	allowReorder?: boolean;
	/** Opciones propias en el menú de la fila (clic derecho), después de las de copiar y pegar (SB-47). */
	rowMenu?: (row: GridRow, index: number) => GridRowMenuItem[];
	/**
	 * Dónde guardar los cambios pendientes. Default: `session`.
	 *
	 * Con fuente local, `session`/`local` eligen el Storage del navegador. Con
	 * fuente remota, cualquier valor distinto de `none` guarda el borrador en
	 * IndexedDB (§11.11): dura hasta guardar o descartar.
	 */
	persist?: 'session' | 'local' | 'none';
	/**
	 * Registra en la consola lo que viaja al guardar —lote, respuesta, avisos,
	 * conflictos— y cada reconciliación al recargar. Para depurar; apagado por defecto.
	 */
	debug?: boolean;
	height?: string;
	/**
	 * Cuántas de las primeras columnas quedan fijas al desplazar en
	 * horizontal. El número de fila siempre está fijo, aparte de esta cuenta.
	 * Default: 0.
	 */
	frozenColumns?: number;
	/**
	 * Valores que llevan todas las filas nuevas, aunque su columna no esté en
	 * la vista: con filtros fijos (SB-28), las altas nacen dentro de esa parte
	 * (un contacto nuevo en la Ficha de un cliente es de ese cliente).
	 */
	fixedValues?: Record<string, CellValue>;
	/**
	 * Orden inicial (SB-33), en lugar del de la hoja en el servidor. La persona
	 * lo cambia desde el encabezado; su elección se recuerda en la pestaña.
	 */
	sort?: SortSpec;
	/** Búsqueda inicial de la caja de la barra (SB-44). La que la persona dejó en la pestaña manda. */
	search?: string;
}

// ---------------------------------------------------------------------------
// Toolbar
// ---------------------------------------------------------------------------

/**
 * Acciones que puede ofrecer la barra de herramientas.
 *
 * Es una unión cerrada y no una lista de objetos con callbacks porque la barra
 * no debe poder invocar nada que el contenedor no pueda invocar también: cada
 * nombre corresponde uno a uno con un comando de `GridController.commands`. Si
 * un botón pudiera hacer algo fuera de ese conjunto, la barra externa y la
 * interna dejarían de ser intercambiables.
 */
export type GridToolbarAction =
	| 'undo'
	| 'redo'
	| 'copy'
	| 'copyRows'
	| 'paste'
	| 'addRow'
	| 'deleteRow'
	| 'reload'
	| 'discard'
	| 'save';

/**
 * Botón propio de la barra (SB-24): va en la sección de **acciones**, junto a
 * Guardar, con su etiqueta visible. Para lo que la página hace con la hoja
 * («Nuevo canal», «Importar»…), no para editar celdas.
 */
export interface GridToolbarButton {
	label: string;
	icon?: Component;
	onclick: () => void;
	/**
	 * `outline` (default), `primary` o `ghost`. `primary` es para la acción
	 * dominante de la vista; si ya lo es Guardar, lo habitual es `outline`.
	 */
	variant?: 'outline' | 'primary' | 'ghost';
	disabled?: boolean;
	/** Texto de ayuda (`title`). Default: la etiqueta. */
	hint?: string;
}

export interface GridToolbarConfig {
	/** `false` oculta la barra por completo. */
	enabled?: boolean;
	/**
	 * Botones propios, en la sección de acciones, después de Guardar (SB-24).
	 * La barra queda: [edición, solo icono] [acciones, con texto] [paneles].
	 */
	actions?: GridToolbarButton[];
	/**
	 * Acciones de la hoja agrupadas. Cada grupo se dibuja junto y separado del
	 * siguiente por un divisor, como en Sheets u Office. `save` no se dibuja con
	 * su grupo: va siempre en la sección de acciones, con texto.
	 *
	 * Se pide una matriz y no una lista plana porque el agrupamiento **es**
	 * información: «copiar, copiar filas, pegar» se leen como una familia, y
	 * aplanarlos obligaría al ojo a redescubrir la relación cada vez.
	 */
	groups?: GridToolbarAction[][];
	/** Muestra los contadores de estado (filas, editadas, errores). Default: `true`. */
	status?: boolean;
	/**
	 * Sustituye los contadores de celdas editadas, nuevas y eliminadas por el
	 * botón «Cambios», que cuenta **filas** y abre el panel de cambios pendientes.
	 * Requiere `status`. Default: `true`.
	 */
	changes?: boolean;
	/** La caja de búsqueda (SB-44), en las hojas que ordenan y filtran en el servidor. Default: `true`. */
	search?: boolean;
	/**
	 * El botón «Consulta» de los paneles (SB-44). Lo pone `<SpreadBase>` cuando
	 * la hoja acepta consultas; `active`: hay una condición aplicada (se marca
	 * aunque el panel esté cerrado).
	 */
	query?: { active: boolean };
}

/**
 * Contexto que reciben los validadores.
 *
 * `fromServer` existe para no producir falsos positivos en las columnas de
 * fuente externa: un id que llegó en la carga es válido por definición, aunque
 * el cliente todavía no conozca su etiqueta. Solo lo que el usuario introduce
 * tiene que poder resolverse contra el catálogo conocido.
 */
export interface ValidationContext {
	labelCache: Map<string, string>;
	fromServer: boolean;
}

export interface CellTypeContext {
	/** Cache compartido de etiquetas para valores de fuentes externas. */
	labelCache: Map<string, string>;
	/** Pide un repintado de estados (dirty / inválido). */
	requestRepaint: () => void;
	/**
	 * La fila en la posición `y` de la hoja, para pintar con otros campos de la
	 * misma fila (la foto de un `avatar`, SB-29). Fuera de la hoja no hay.
	 */
	rowAt?: (y: number) => GridRow | undefined;
}

export interface CellTypeDef {
	name: string;
	align?: 'left' | 'center' | 'right';
	/** Normaliza lo que escribe el usuario al valor canónico almacenado. */
	parse: (raw: unknown, column: ColumnDef) => CellValue;
	/** Valor canónico → texto mostrado en la celda. */
	format: (value: CellValue, column: ColumnDef, ctx: CellTypeContext) => string;
	/** Valida el valor canónico. Devuelve mensaje de error o null. */
	validate: (
		value: CellValue,
		column: ColumnDef,
		row: GridRow,
		ctx: ValidationContext
	) => string | null;
	/** Comparación para detectar celdas sucias. */
	equals?: (a: CellValue, b: CellValue) => boolean;
	/**
	 * Si es true, tras editar se reescribe el valor canónico en la hoja.
	 * Evita que lo mostrado (texto crudo) difiera de lo almacenado.
	 */
	normalizeInSheet?: boolean;
	/**
	 * Valor canónico → texto para el portapapeles.
	 * Por defecto se usa `format()`, para que lo copiado sea lo que se ve.
	 */
	toClipboard?: (value: CellValue, column: ColumnDef, ctx: CellTypeContext) => string;
	/**
	 * Texto del portapapeles → valor canónico.
	 * Por defecto se usa `parse()`. Los tipos con catálogo lo sobrescriben para
	 * poder resolver una etiqueta pegada de vuelta a su identificador.
	 */
	fromClipboard?: (raw: string, column: ColumnDef, ctx: CellTypeContext) => CellValue;
	/** Construye la definición de columna nativa de jspreadsheet. */
	toColumn: (column: ColumnDef, ctx: CellTypeContext) => Record<string, unknown>;
}

/**
 * Tema del DataGrid: cada clave es una variable CSS `--dg-*` (camelCase →
 * kebab-case: `headerActiveBg` → `--dg-header-active-bg`). Acepta cualquier
 * valor CSS, incluidos `var(...)` y `color-mix(...)`.
 *
 * Las claves omitidas conservan el valor global: el adaptador del proyecto
 * (`datagrid-daisy.css`) o, sin él, los valores por defecto de `datagrid.css`.
 */
export interface DataGridTheme {
	fontFamily?: string;
	fontSize?: string;
	headerFontSize?: string;
	headerFontWeight?: string;
	popoverFontSize?: string;

	bg?: string;
	fg?: string;
	fgMuted?: string;
	gridLine?: string;

	headerBg?: string;
	headerFg?: string;
	headerActiveBg?: string;
	headerActiveFg?: string;
	frozenEdge?: string;

	selectionBg?: string;
	selectionBorder?: string;
	copyBorder?: string;

	dirtyBg?: string;
	dirtyAccent?: string;
	newBg?: string;
	newAccent?: string;
	invalidBg?: string;
	invalidAccent?: string;
	warningBg?: string;
	warningAccent?: string;

	popoverBg?: string;
	popoverFg?: string;
	popoverBorder?: string;
	popoverShadow?: string;
	hoverBg?: string;
	inputBorder?: string;
	accent?: string;
	accentFg?: string;
	radius?: string;
}
