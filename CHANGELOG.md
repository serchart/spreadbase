# Changelog

## 0.2.3

### Added

- **Reordering rows (SB-45):** `allowReorder` for sheets with a local source. Drag from the grip
  next to the row number, use ⌥↑/↓ or the row menu; a move is one undo step.
- **One cell fills others (SB-46):** `ColumnDef.fills: (value, row, before) => ({ field: value }) | null`.
  The cells it returns are written in the same history action.
- **Own items in the row menu, and going to a cell (SB-47):** `GridConfig.rowMenu` and
  `commands.revealRow(key, { field, edit })`.
- **`Field` with a note (SB-48):** `note`, faint text to the right of the label.

### Fixed

- Dragging a row number no longer moves rows only on screen in sheets that do not allow reordering.
- Tall and low letters («Á», «g») are no longer clipped in cells.
- Going to a cell scrolls only the sheet, not the whole page.

## 0.2.2

### Added

- **Action column as a cell:** `action.variant: 'cell'` draws the action like a text cell (left
  aligned, full width, truncated with «…», icon at the end) instead of a centered button.
- **`action.placeholder`:** muted text shown when the row's label is empty.

## 0.2.1

### Fixed

- **`Field` looks like the cell when closed:** a `select` shows the chosen option's icon
  (`Option.icon`) before its label, and a `multiselect` shows the same chips with icons as the
  cell, instead of plain text.

## 0.2.0

### Breaking

- **`SpreadBase` is now the database; sheets come out of it.** `const sb = new SpreadBase({ pool })`
  (Postgres), `new SpreadBase({ mongo: { client, db } })` or `new SpreadBase()` (memory), and
  `sb.createSheet({ ...definition, table, view, handlers })` (or `{ source }`). The sheet type is
  `Sheet`.
- **Renames, without transition:** `ListQuery.filters` → `fixedFilters` (the fixed filters of
  SB-28; client option `fixedFilters`), `ListQuery.where` → `columnFilters` (the header filters of
  SB-33; `?columnFilters=`, `parseColumnFilters`, `PageRequest.columnFilters`,
  `controller.columnFilters`).
- Sources receive the request context (`ReadScope`) in their read methods; `insert`/`update`
  may return `LeftRow`.

### Added

- **The `sql` tagged template**, the one way to write SQL in the library: values interpolated
  and sent apart, fragments compose, `sql.ident`, `sql.unsafe`, `sql.join`, `toQuery`.
- **Per-person view**: `view: (ctx) => sql`…`` reads every page, count, filter values,
  position and row through that person's `select`, with no parser and no overhead.
- **`sheet.query(where, options, ctx)`**, `queryValues`, `queryPosition`: the sheet with one
  more condition, still editable.
- **`sb.query(statement, options)`** and `sb.queryValues`: free read-only SQL with paging,
  stable order (`order`), column filters, search and total in one pass; always `BEGIN READ ONLY`
  with a timeout and a row cap; `QueryError` with the Postgres code.
- **Rows leaving your view when saving**: `409 leaves_scope`, confirmed with
  `confirm: { leavesScope: true }`; the client asks «Dejarás de ver N filas».
- **Client**: a search box in every server sheet; `Sheet` options `query: { fetch, sql }`,
  `sheet.setQuery(sql | null)`, `QueryPanel`, and read-only results with `new Sheet({ query })`.
- `parseQueryRequest` for the host's query endpoint.
- `new Sheet(url, { search })`: the sheet opens already searching that text (the person's search in the tab wins).
- Write handlers may return what `ctx.tx.insert`/`ctx.tx.update` returned as is, `LeftRow` included.
- Multiple-choice columns (SB-41, 0.1.5) work with all of the above: the per-person view,
  `sheet.query` and its checkbox list, `fixedFilters`/`columnFilters`, in memory, Postgres and Mongo.

## 0.1.5

### Added

- **Multiple-choice column, `types.MULTISELECT`** (SB-41). The value is a list of `options`
  values, without duplicates and in the order of `options`; empty is `null` (`[]` reads as
  empty). The cell shows one chip per option (with its icon) and «+N» when they do not fit; the
  editor is a checkbox list with search and keyboard. Copy and paste as «BYD, Honda» (the import
  assistant and `importFormat` parse it the same way). Filtering by values means «contains any
  of», and the header's values list counts the rows that contain each option. Works with
  `memorySource`, `postgresSource` (JSON in `jsonb` or `text`) and `mongoSource` (array). New
  core helpers: `parseMultiSelect`, `formatMultiSelect`, `multiValuesOf`.
- Example «Agencias» in `/catalog`.

## 0.1.4

### Fixed

- **Leaving a cell commits what was typed**, like Enter (as in Google Sheets): clicking another
  cell, outside the sheet or on a toolbar button no longer loses the value. Escape still
  cancels. It applies to every editor that holds typed text (native text and number, text with
  avatar, text panel, password, typed date); picking from a list or calendar commits once, as
  before.

### Changed

- **«Guardar» (Save) reflects real changes live.** It turns on only when something differs from
  the reference value (the last saved one), counting what is typed in the open cell: typing a
  different value turns it on, typing the previous value back turns it off while still editing.
  One click commits the open cell and saves it in the same batch, once. After saving it turns
  off and the saved value becomes the new reference. A new row counts as a change by itself.
- **`FileRef` is now `{ url, name, type, size }`** (was `{ url, nombre, tipo, tamano }`).
  New values —uploads in `file` and `folder` cells, values pasted into them, files attached by
  the import assistant— are always written in the new shape.
- **The guides in `docs/` are in English** (same decision IDs, tables and examples).

### Added

- **Folder cells show their primary file**: the first file of the list, as its thumbnail if it
  is an image or the icon of its type otherwise (PDF, spreadsheet…), plus the file count and
  all names on hover. The folder panel has a «Hacer principal» (make primary) action that
  moves a file to first place, for any file type.
- **`avatar.image` can point to a `folder` column**: the thumbnail is its primary file if it is
  an image, otherwise the first image in the folder, otherwise the usual fallback. Works in the
  same row and in a `lookup` (the server sends the image URL in `Page.images`). New core
  helpers: `thumbnailOf`, `isImageFile`.
- A text cell's thumbnail repaints when the field it comes from changes.
- `normalizeFileRef(ref)` and `normalizeFileValue(value)` (core): a file (or a cell value with
  files) in the new shape.
- Example `/catalog` (models with a photo folder; units that pick a model through a lookup).
- Design proposal **SB-40, formula columns in JS** (`docs/01-diseno.md` §4.6). **Proposal only:
  not implemented.**

### Deprecated

- **The Spanish `FileRef` shape `{ url, nombre, tipo, tamano }`** (`LegacyFileRef`). It is still
  read everywhere, so values stored with 0.1.3 or earlier keep working: cells show them,
  folder thumbnails use them, `isFileRef`, `toFileRef` and `fileRefsOf` accept them, validation
  passes them and comparisons treat both shapes of the same file as equal (no false conflicts).
  It is removed in the next major version. To migrate stored data, read each value with
  `toFileRef` / `fileRefsOf` (they return the new shape) and write it back.
