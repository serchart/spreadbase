/**
 * SB-44 contra una base real: la vista por persona (`view: (ctx) => sql`…``),
 * la etiqueta `sql`, `sheet.query` con sus tres lecturas, `sb.query` (SQL
 * libre de solo lectura) y las filas que salen del alcance al guardar.
 *
 * Datos: 12 leads, 6 de Cumbres (l01…l06, de Ana) y 6 de Morones (l07…l12,
 * de Luis). Ana solo ve Cumbres.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { SpreadBase, parseBatch, parseQueryRequest, sql, toQuery, types } from '@spreadbase/server';
import type { BatchInput, ListQuery, Row, Sheet, SheetHandlers } from '@spreadbase/server';
import { createPool } from '../support/postgres.ts';

const pool = createPool();
const IDEMPOTENCY = 'sb_test_view_idempotency';

afterAll(async () => {
	await pool.end();
});

beforeEach(async () => {
	await pool.query(`
		DROP VIEW IF EXISTS sb_test_leads_v;
		DROP TABLE IF EXISTS sb_test_leads, ${IDEMPOTENCY};
		CREATE SEQUENCE IF NOT EXISTS sb_test_view_seq;
		CREATE TABLE sb_test_leads (
			id         text PRIMARY KEY,
			name       text NOT NULL,
			branch     text NOT NULL,
			city       text,
			amount     numeric(12, 2) NOT NULL DEFAULT 0,
			since      date,
			deleted_at timestamptz
		);
		CREATE VIEW sb_test_leads_v AS SELECT id, name, branch, city, amount, since FROM sb_test_leads WHERE deleted_at IS NULL;
		INSERT INTO sb_test_leads (id, name, branch, city, amount, since) VALUES
			('l01', 'Ana López',     'cumbres', 'Monterrey',   100, '2024-01-01'),
			('l02', 'Bruno Díaz',    'cumbres', 'Monterrey',   250, '2024-01-02'),
			('l03', 'Carla Ruiz',    'cumbres', 'Saltillo',    250, '2024-01-03'),
			('l04', 'Óscar Peña',    'cumbres', 'Monterrey',   400, NULL),
			('l05', 'Elena Mora',    'cumbres', NULL,          500, '2024-01-05'),
			('l06', 'Fausto León',   'cumbres', 'Saltillo',    600, '2024-01-06'),
			('l07', 'Gina Vela',     'morones', 'Monterrey',   700, '2024-01-07'),
			('l08', 'Hugo Sáenz',    'morones', 'Monterrey',   800, '2024-01-08'),
			('l09', 'Iris Cano',     'morones', 'Torreón',     900, '2024-01-09'),
			('l10', 'Juan Ríos',     'morones', 'Torreón',    1000, '2024-01-10'),
			('l11', 'Karla Soto',    'morones', 'Monterrey',  1100, '2024-01-11'),
			('l12', 'Luis Téllez',   'morones', 'Monterrey',  1200, '2024-01-12');
	`);
});

const columns = {
	id: { type: types.TEXT, label: 'ID' },
	name: { type: types.TEXT, label: 'Nombre', required: true, searchable: true },
	branch: { type: types.TEXT, label: 'Sucursal', required: true },
	city: { type: types.TEXT, label: 'Ciudad' },
	amount: { type: types.NUMBER, label: 'Monto' },
	since: { type: types.DATE, label: 'Desde' }
};

const ana = () => ({ user: { id: 'ana', branches: ['cumbres'] } });
const luis = () => ({ user: { id: 'luis', branches: ['morones'] } });

let viewCalls = 0;
let seq = 100;
function sheet(opts: { handlers?: SheetHandlers; view?: (ctx: Record<string, unknown>) => unknown; deferredJoinFrom?: number; count?: 'exact' | 'auto' | 'estimate' } = {}): Sheet {
	const sb = new SpreadBase({ pool, idempotencyTable: IDEMPOTENCY, count: opts.count });
	return sb.createSheet({
		id: 'leads',
		allowInsert: true,
		allowDelete: true,
		columns,
		table: 'sb_test_leads',
		view: (opts.view as never) ?? ((ctx) => {
			viewCalls++;
			const user = ctx.user as { branches: string[] } | undefined;
			if (!user) throw new Error('sin usuario');
			return sql`select * from sb_test_leads_v c where c.branch = any(${user.branches})`;
		}),
		createId: () => `l${++seq}`,
		deferredJoinFrom: opts.deferredJoinFrom,
		handlers: opts.handlers
	});
}

const query = (q: Partial<ListQuery> = {}): ListQuery => ({ offset: 0, limit: 100, sort: null, fixedFilters: {}, search: '', ...q });
const batch = (b: Partial<BatchInput>): BatchInput => ({ creates: [], updates: [], deletes: [], ...b });
const edit = (row: Row, field: string, to: unknown) => ({
	id: String(row.id),
	rowVersion: row.rowVersion,
	changes: { [field]: { from: row[field] as never, to: to as never } }
});
const ids = (rows: Record<string, unknown>[]) => rows.map((r) => String(r.id));
const dbRow = async (id: string) => (await pool.query('SELECT * FROM sb_test_leads WHERE id = $1', [id])).rows[0];

describe('la etiqueta sql', () => {
	it('los valores van aparte y los fragmentos se componen con su numeración', () => {
		const inner = sql`b = ${2} and c = any(${['x', 'y']})`;
		const q = toQuery(sql`select * from t where a = ${1} and ${inner} and ${sql.ident('we"ird')} = ${'z'}`);
		expect(q.text).toBe('select * from t where a = $1 and b = $2 and c = any($3) and "we""ird" = $4');
		expect(q.values).toEqual([1, 2, ['x', 'y'], 'z']);
	});

	it('join y unsafe arman lo que QRY1 devuelve, con los valores aparte', () => {
		const q = toQuery(sql.join([sql.unsafe('amount > '), sql`${100}`, sql.unsafe(' and city = '), sql`${'Monterrey'}`], ''));
		expect(q).toEqual({ text: 'amount > $1 and city = $2', values: [100, 'Monterrey'] });
	});

	it('undefined es un error y un string normal no se acepta', async () => {
		expect(() => sql`a = ${undefined}`).toThrow(/undefined/);
		await expect(sheet().query('city = 1' as never, {}, ana())).rejects.toThrow(/sql`…`/);
		await expect(new SpreadBase({ pool }).query('select 1' as never)).rejects.toThrow(/sql`…`/);
	});
});

describe('vista por persona', () => {
	it('las seis lecturas solo ven el select de quien pregunta', async () => {
		const s = sheet();
		const page = await s.list(query(), ana());
		expect(page.total).toBe(6);
		expect(ids(page.rows)).toEqual(['l01', 'l02', 'l03', 'l04', 'l05', 'l06']);
		expect(page.rows[0]).toMatchObject({ name: 'Ana López', amount: 100, since: '2024-01-01' });
		expect(page.rows[0]!.rowVersion).toMatch(/^[0-9a-f]{32}$/);
		expect((await s.values('city', query(), ana())).values).toEqual([
			{ value: null, count: 1 },
			{ value: 'Monterrey', count: 3 },
			{ value: 'Saltillo', count: 2 }
		]);
		expect(await s.position('l03', query({ sort: { field: 'amount', dir: 'desc' } }), ana())).toEqual({ id: 'l03', position: 4, total: 6 });
		expect(await s.get('l02', ana())).toMatchObject({ id: 'l02' });
		await expect(s.get('l08', ana())).rejects.toMatchObject({ status: 404 });
		await expect(s.position('l08', query(), ana())).rejects.toMatchObject({ status: 404 });
		expect((await s.list(query(), luis())).total).toBe(6);
	});

	it('numera los parámetros de la vista, filtros fijos, por columna, búsqueda, orden y página juntos', async () => {
		const s = sheet({ deferredJoinFrom: 1 });
		const page = await s.list(
			query({
				fixedFilters: { city: ['Monterrey', 'Saltillo'] },
				columnFilters: [{ field: 'amount', op: 'gte', value: 200 }],
				search: 'o',
				sort: { field: 'amount', dir: 'desc' },
				offset: 1,
				limit: 2
			}),
			ana()
		);
		// Cumbres, ciudad Monterrey/Saltillo, monto ≥ 200, con «o» en id o nombre (sin acentos): l06 (600), l04 (400), l02 (250).
		expect(page.total).toBe(3);
		expect(ids(page.rows)).toEqual(['l04', 'l02']);
	});

	it('cuenta exacto o estimado con la vista', async () => {
		expect((await sheet({ count: 'estimate' }).list(query({ limit: 2 }), ana())).total).toBeGreaterThan(0);
		expect((await sheet({ count: 'exact' }).list(query({ limit: 2 }), ana())).total).toBe(6);
	});

	it('acepta su propio WITH y un ; final', async () => {
		const s = sheet({ view: () => sql`with c as (select * from sb_test_leads_v where branch = ${'morones'}) select * from c;` });
		expect((await s.list(query(), {})).total).toBe(6);
	});

	it('sin contexto la vista lanza: nunca la tabla entera', async () => {
		await expect(sheet().list(query())).rejects.toThrow(/sin usuario/);
	});

	it('se resuelve una vez por contexto, aunque el lote lea varias veces', async () => {
		const s = sheet();
		const [r1, r2] = (await s.list(query({ limit: 2 }), ana())).rows;
		viewCalls = 0;
		// Lote: candado, validación, lectura de cada fila y relectura tras escribir, con una sola vista.
		const { result } = await s.batch(batch({ updates: [edit(r1!, 'city', 'Apodaca'), edit(r2!, 'city', 'Apodaca')] }), { context: ana() });
		expect(result.updated).toHaveLength(2);
		expect(viewCalls).toBe(1);
	});

	it('una vista que no devuelve sql`…` o le falta una columna da un error claro', async () => {
		await expect(sheet({ view: () => 'select * from sb_test_leads_v' }).list(query(), {})).rejects.toThrow(/must return sql/);
		await expect(sheet({ view: () => sql`select id, name from sb_test_leads_v` }).list(query(), {})).rejects.toThrow(/every column/);
	});
});

describe('guardar con vista por persona', () => {
	it('update y delete fuera de la vista no tocan nada', async () => {
		const s = sheet();
		const theirs = (await sheet().list(query(), luis())).rows.find((r) => r.id === 'l08')!;
		const { result } = await s.batch(batch({ updates: [edit(theirs, 'name', 'Hackeado')], deletes: [{ id: 'l09', rowVersion: 'x' }] }), { context: ana() });
		expect(result.conflicts).toEqual([{ op: 'update', id: 'l08', reason: 'not_found', remote: null }]);
		expect((await dbRow('l08')).name).toBe('Hugo Sáenz');
		expect(await dbRow('l09')).toBeTruthy();
	});

	it('un cambio que saca la fila del alcance pide confirmación; confirmado, se guarda y sale', async () => {
		const s = sheet();
		const row = (await s.list(query(), ana())).rows[0]!;
		const input = batch({ updates: [edit(row, 'branch', 'morones')] });
		await expect(s.batch(input, { context: ana() })).rejects.toMatchObject({
			status: 409,
			code: 'leaves_scope',
			details: { left: [{ id: 'l01', op: 'update' }] }
		});
		expect((await dbRow('l01')).branch).toBe('cumbres'); // no se guardó nada
		const { result } = await s.batch({ ...input, confirm: { leavesScope: true } }, { context: ana() });
		expect(result.left).toEqual([{ id: 'l01' }]);
		expect(result.updated).toEqual([]);
		expect((await dbRow('l01')).branch).toBe('morones');
	});

	it('un alta fuera del alcance, con handlers, también pide confirmación y vuelve con su key', async () => {
		const handlers: SheetHandlers = {
			insertMany: async (items, { tx }) => {
				const out = [];
				for (const { values } of items) {
					const { rows } = await (tx!.db as typeof pool).query(
						'INSERT INTO sb_test_leads (id, name, branch) VALUES ($1, $2, $3) RETURNING id, name, branch',
						[`l${++seq}`, values.name, values.branch]
					);
					out.push(rows[0]);
				}
				return out;
			}
		};
		const s = sheet({ handlers });
		const input = batch({ creates: [{ key: 'k1', values: { name: 'Nueva', branch: 'morones' } }, { key: 'k2', values: { name: 'Mía', branch: 'cumbres' } }] });
		await expect(s.batch(input, { context: ana() })).rejects.toMatchObject({ code: 'leaves_scope', details: { left: [{ key: 'k1', op: 'create' }] } });
		const { result } = await s.batch({ ...input, confirm: { leavesScope: true } }, { context: ana() });
		expect(result.left).toHaveLength(1);
		expect(result.left![0]).toMatchObject({ key: 'k1' });
		expect(result.created.map((c) => c.key)).toEqual(['k2']);
	});

	it('parseBatch acepta la confirmación', () => {
		expect(parseBatch({ updates: [], confirm: { leavesScope: true } }).confirm).toEqual({ leavesScope: true });
		expect(parseBatch({ updates: [] }).confirm).toBeUndefined();
		expect(() => parseBatch({ confirm: 'sí' })).toThrow(/confirm/);
	});
});

describe('sheet.query: la hoja con una condición más', () => {
	it('la condición solo acota la vista, con filtros encima, y las filas son editables', async () => {
		const s = sheet();
		const page = await s.query(sql`city = ${'Monterrey'}`, { sort: { field: 'amount', dir: 'desc' } }, ana());
		expect(page.sheet).toBe('leads');
		expect(ids(page.rows)).toEqual(['l04', 'l02', 'l01']);
		expect(page.total).toBe(3);
		expect(page.rows[0]!.rowVersion).toMatch(/^[0-9a-f]{32}$/);
		// Un OR en la condición no escapa de la vista ni de los filtros de la UI.
		const wide = await s.query(sql.unsafe("city = 'Monterrey' or true"), { columnFilters: [{ field: 'amount', op: 'lt', value: 300 }] }, ana());
		expect(ids(wide.rows)).toEqual(['l01', 'l02', 'l03']);
		// Un comentario al final no corta el resto de la consulta.
		const commented = await s.query(sql.unsafe("city = 'Monterrey' -- comentario"), { limit: 1 }, ana());
		expect(commented.rows).toHaveLength(1);
		expect(commented.total).toBe(3);
	});

	it('columns solo elige qué se ve; el id siempre', async () => {
		const page = await sheet().query(sql`amount > ${0}`, { columns: ['name'] }, ana());
		expect(page.columns).toEqual([
			{ name: 'id', type: 'text' },
			{ name: 'name', type: 'text' }
		]);
		expect(page.rows[0]).toHaveProperty('city'); // el SQL no cambia: la huella necesita todas
	});

	it('valores y posición llevan la misma condición', async () => {
		const s = sheet();
		const where = sql`city = ${'Monterrey'}`;
		expect((await s.queryValues(where, 'city', {}, ana())).values).toEqual([{ value: 'Monterrey', count: 3 }]);
		expect(await s.queryPosition(where, 'l04', { sort: { field: 'amount', dir: 'desc' } }, ana())).toEqual({ id: 'l04', position: 0, total: 3 });
		expect(await s.queryPosition(where, 'l03', {}, ana())).toEqual({ id: 'l03', position: null, total: 3 });
		await expect(s.queryPosition(where, 'l08', {}, ana())).rejects.toMatchObject({ status: 404 });
	});

	it('la condición corre en solo lectura, con tope de tiempo, y su error de Postgres vuelve con su código', async () => {
		await expect(sheet().query(sql.unsafe('nope > 1'), {}, ana())).rejects.toMatchObject({ status: 400, code: 'query_failed', details: { pgCode: '42703' } });
		await expect(sheet().query(sql.unsafe("nextval('sb_test_view_seq') > 0"), {}, ana())).rejects.toMatchObject({ code: 'query_read_only' });
		const slow = new SpreadBase({ pool, queryTimeout: 100 }).createSheet({ id: 'leads', columns, table: 'sb_test_leads', view: () => sql`select * from sb_test_leads_v` });
		await expect(slow.query(sql.unsafe('pg_sleep(0.5) is not null'), {}, {})).rejects.toMatchObject({ code: 'query_timeout' });
	});

	it('la condición va sin WHERE', async () => {
		await expect(sheet().query(sql`where city = ${'x'}`, {}, ana())).rejects.toMatchObject({ status: 400 });
	});

	it('parseQueryRequest valida las tres lecturas', () => {
		expect(parseQueryRequest({ op: 'page', sql: 'a = 1', offset: 10, limit: 20, sort: { field: 'a', dir: 'desc' } })).toEqual({
			op: 'page',
			sql: 'a = 1',
			offset: 10,
			limit: 20,
			sort: { field: 'a', dir: 'desc' },
			columnFilters: [],
			search: ''
		});
		expect(parseQueryRequest({ op: 'values', sql: 'a = 1', field: 'city' })).toMatchObject({ op: 'values', field: 'city' });
		expect(parseQueryRequest({ op: 'position', sql: 'a = 1', id: 7 })).toMatchObject({ op: 'position', id: '7' });
		expect(() => parseQueryRequest({ op: 'drop', sql: 'x' })).toThrow(/op/);
		expect(() => parseQueryRequest({ op: 'page', sql: '' })).toThrow(/sql/);
	});
});

describe('sb.query: SQL libre de solo lectura', () => {
	const sb = () => new SpreadBase({ pool });
	const bySql = sql`select city, count(*) as leads, sum(amount) as total, min(since) as first, bool_or(amount > 1000) as big from sb_test_leads group by city`;

	it('tipos de los metadatos, formatos de la hoja y total en la misma pasada', async () => {
		const page = await sb().query(bySql, { sort: { field: 'leads', dir: 'desc' } });
		expect(page.columns).toEqual([
			{ name: 'city', type: 'text' },
			{ name: 'leads', type: 'number' },
			{ name: 'total', type: 'number' },
			{ name: 'first', type: 'date' },
			{ name: 'big', type: 'boolean' }
		]);
		expect(page.total).toBe(4);
		expect(page.rows[0]).toEqual({ city: 'Monterrey', leads: 7, total: 4550, first: '2024-01-01', big: true });
		expect(page.rows).not.toContainEqual(expect.objectContaining({ __sb_total: expect.anything() }));
	});

	it('pagina estable con empates y respeta el orden de la consulta', async () => {
		const s = sb();
		const stmt = sql`select id, branch, amount from sb_test_leads`;
		const seen: string[] = [];
		for (let offset = 0; offset < 12; offset += 5) {
			const page = await s.query(stmt, { sort: { field: 'branch', dir: 'asc' }, offset, limit: 5 });
			seen.push(...page.rows.map((r) => String(r.id)));
		}
		expect(new Set(seen).size).toBe(12);
		const ordered = await s.query(stmt, { order: sql.unsafe('amount desc'), limit: 3 });
		expect(ordered.rows.map((r) => r.amount)).toEqual([1200, 1100, 1000]);
	});

	it('filtros por columna, búsqueda, valores y una página más allá del final', async () => {
		const s = sb();
		const page = await s.query(bySql, { columnFilters: [{ field: 'leads', op: 'gte', value: 2 }], search: 'll' });
		expect(page.rows.map((r) => r.city)).toEqual(['Saltillo']);
		expect((await s.queryValues(bySql, 'city')).values.map((v) => v.value)).toEqual([null, 'Monterrey', 'Saltillo', 'Torreón']);
		expect(await s.query(bySql, { offset: 10, limit: 5 })).toMatchObject({ rows: [], total: 4 });
	});

	it('siempre de solo lectura, con tope de tiempo y de filas, y errores con su código de Postgres', async () => {
		const s = new SpreadBase({ pool, queryTimeout: 200, queryMaxLimit: 50 });
		await expect(s.query(sql`select * from sb_test_leads; delete from sb_test_leads`)).rejects.toMatchObject({ code: 'query_failed' });
		await expect(s.query(sql`with d as (delete from sb_test_leads returning id) select * from d`)).rejects.toMatchObject({ code: 'query_failed' });
		await expect(s.query(sql`select nextval('sb_test_view_seq') as n`)).rejects.toMatchObject({ code: 'query_read_only', details: { pgCode: '25006' } });
		expect(await pool.query('select count(*)::int as n from sb_test_leads').then((r) => r.rows[0].n)).toBe(12);
		await expect(s.query(sql`select pg_sleep(1) as z`)).rejects.toMatchObject({ code: 'query_timeout', status: 408 });
		await expect(s.query(sql`select * from sb_test_leads`, { limit: 51 })).rejects.toMatchObject({ status: 400 });
		await expect(s.query(sql`select nope from sb_test_leads`)).rejects.toMatchObject({ code: 'query_failed', details: { pgCode: '42703' } });
		await expect(s.query(sql`select 1 as a, 2 as a`)).rejects.toMatchObject({ status: 400 });
	});

	it('sin pool no hay sb.query', async () => {
		await expect(new SpreadBase().query(sql`select 1`)).rejects.toMatchObject({ code: 'query_not_supported' });
	});
});
