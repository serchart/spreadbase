/**
 * SB-44: rendimiento antes y después, con EXPLAIN ANALYZE sobre una hoja de
 * casos de 50 000 filas en Postgres (`DATABASE_URL`). No es una prueba: se
 * corre a mano y sus cifras van al documento.
 *
 *   npx tsx tests/perf/sb44-explain.ts [ruta del postgresSource de antes]
 *
 * Captura el SQL que arma cada lectura (página, página honda, conteo, valores,
 * posición) con la fuente de antes (vista por nombre) y la de ahora (vista por
 * nombre, vista por persona, y vista por persona + condición de
 * `sheet.query`), y corre cada consulta con EXPLAIN ANALYZE 7 veces (mediana).
 */
import pg from 'pg';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { types, sql, SpreadBase } from '@spreadbase/server';
import type { ListQuery, SheetSource } from '@spreadbase/server';

const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (!process.env.DATABASE_URL && existsSync(envFile)) process.loadEnvFile(envFile);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });

const ROWS = 50_000;
const STAGES = ['preventive', 'early', 'late', 'extrajudicial', 'judicial'];

async function seed() {
	await pool.query(`
		DROP VIEW IF EXISTS sb_perf_cases_v;
		DROP TABLE IF EXISTS sb_perf_cases;
		CREATE TABLE sb_perf_cases (
			id text PRIMARY KEY,
			customer_name text NOT NULL,
			stage_code text NOT NULL,
			handler_id text NOT NULL,
			dpd integer NOT NULL,
			overdue_amount numeric(14, 2) NOT NULL,
			deleted_at timestamptz
		);
		INSERT INTO sb_perf_cases (id, customer_name, stage_code, handler_id, dpd, overdue_amount)
		SELECT 'case_' || lpad(i::text, 6, '0'),
		       'Cliente ' || i,
		       (ARRAY['preventive','early','late','extrajudicial','judicial'])[1 + i % 5],
		       'usr_' || lpad((i % 10)::text, 2, '0'),
		       i % 365,
		       (i * 37 % 100000) / 3.0
		FROM generate_series(1, ${ROWS}) i;
		CREATE INDEX ON sb_perf_cases (handler_id);
		CREATE INDEX ON sb_perf_cases (dpd);
		CREATE VIEW sb_perf_cases_v AS SELECT id, customer_name, stage_code, handler_id, dpd, overdue_amount FROM sb_perf_cases WHERE deleted_at IS NULL;
		ANALYZE sb_perf_cases;
	`);
}

const columns = {
	id: { type: types.TEXT, label: 'ID' },
	customer_name: { type: types.TEXT, label: 'Cliente', searchable: true },
	stage_code: { type: types.SELECT, label: 'Etapa', options: STAGES.map((v) => ({ value: v, label: v })) },
	handler_id: { type: types.TEXT, label: 'Gestor' },
	dpd: { type: types.NUMBER, label: 'Días' },
	overdue_amount: { type: types.NUMBER, label: 'Vencido' }
};

/** Un pool que anota cada consulta en vez de quedarse solo con el resultado. */
function capturing() {
	const log: { text: string; params: unknown[] }[] = [];
	const wrap = <T extends { query: (t: string, p?: unknown[]) => Promise<unknown> }>(db: T) =>
		new Proxy(db, {
			get(target, key) {
				if (key === 'query') return (text: string, params?: unknown[]) => (log.push({ text, params: params ?? [] }), target.query(text, params));
				const v = Reflect.get(target, key);
				return typeof v === 'function' ? v.bind(target) : v;
			}
		});
	return { pool: wrap(pool) as unknown as pg.Pool, log };
}

// `filters` y `where`: los nombres de antes, para la fuente de antes.
const q = (o: Partial<ListQuery> = {}): ListQuery => ({ offset: 0, limit: 60, sort: { field: 'dpd', dir: 'desc' }, fixedFilters: {}, filters: {}, where: [], search: '', ...o }) as ListQuery;

type Read = { name: string; run: (s: SheetSource, scope: object) => Promise<unknown> };
const READS: Read[] = [
	{ name: 'página', run: (s, scope) => s.list(q(), scope) },
	{ name: 'página honda (30 000)', run: (s, scope) => s.list(q({ offset: 30_000 }), scope) },
	{ name: 'valores (Etapa)', run: (s, scope) => s.values!('stage_code', q({ sort: null }), 1001, scope) },
	{ name: 'position', run: (s, scope) => s.position('case_004321', q(), scope) },
	{ name: 'get(id)', run: (s, scope) => s.get('case_004321', scope) }
];

async function explain(text: string, params: unknown[]): Promise<number> {
	const times: number[] = [];
	for (let i = 0; i < 7; i++) {
		const { rows } = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, params);
		const plan = (rows[0]!['QUERY PLAN'] as { 'Execution Time': number; 'Planning Time': number }[])[0]!;
		times.push(plan['Execution Time'] + plan['Planning Time']);
	}
	times.sort((a, b) => a - b);
	return times[3]!;
}

async function measure(label: string, make: (p: pg.Pool) => SheetSource, scope: object = {}) {
	const out: Record<string, string> = {};
	for (const read of READS) {
		const { pool: p, log } = capturing();
		const source = make(p);
		source.attach?.({ id: 'cases', columns } as never);
		await read.run(source, scope);
		const reads = log.filter((l) => !/^(EXPLAIN|BEGIN|COMMIT|SET|CREATE)/.test(l.text));
		let total = 0;
		for (const r of reads) total += await explain(r.text, r.params);
		out[read.name] = `${total.toFixed(2)} ms (${reads.length})`;
	}
	console.log(`\n${label}`);
	console.table(out);
}

const oldPath = process.argv[2] ?? '/Users/sergioivanlopezretana/Proyects/SpreadBase/packages/server/src/postgresSource.ts';
const { postgresSource: before } = (await import(pathToFileURL(oldPath).href)) as { postgresSource: (o: object) => SheetSource };
const { postgresSource: after } = await import('../../packages/server/src/postgresSource.ts');

await seed();
const ana = { ctx: { user: { handlers: ['usr_01', 'usr_02'] } } };
const view = (ctx: Record<string, unknown>) => sql`select * from sb_perf_cases_v c where c.handler_id = any(${(ctx.user as { handlers: string[] }).handlers})`;

await measure('ANTES · vista por nombre', (p) => before({ pool: p, table: 'sb_perf_cases', view: 'sb_perf_cases_v' }));
await measure('AHORA · vista por nombre', (p) => after({ pool: p, table: 'sb_perf_cases', view: 'sb_perf_cases_v' }));
await measure('AHORA · vista por persona (2 de 10 gestores)', (p) => after({ pool: p, table: 'sb_perf_cases', view }), ana);
await measure("AHORA · vista por persona + condición de sheet.query (stage_code = 'judicial')", (p) => after({ pool: p, table: 'sb_perf_cases', view }), {
	...ana,
	where: sql`stage_code = ${'judicial'}`
});
// Referencia: lo mismo escrito a mano como vista de Postgres con el filtro dentro.
await pool.query(`CREATE OR REPLACE VIEW sb_perf_cases_ana AS SELECT * FROM sb_perf_cases_v WHERE handler_id = ANY(ARRAY['usr_01','usr_02'])`);
await measure('REFERENCIA · antes, con una vista fija equivalente a la de Ana', (p) => before({ pool: p, table: 'sb_perf_cases', view: 'sb_perf_cases_ana' }));

// sb.query: un group by sobre las 50 000 filas, página + total en una pasada.
const sb = new SpreadBase({ pool });
const t0 = performance.now();
const page = await sb.query(sql`select stage_code, handler_id, count(*) as casos, sum(overdue_amount) as vencido from sb_perf_cases group by 1, 2`, { limit: 20 });
console.log(`\nsb.query group by (50 000 → ${page.total} grupos), página + total en una pasada: ${(performance.now() - t0).toFixed(1)} ms (incluye metadatos la primera vez)`);
const t1 = performance.now();
await sb.query(sql`select stage_code, handler_id, count(*) as casos, sum(overdue_amount) as vencido from sb_perf_cases group by 1, 2`, { limit: 20, offset: 20 });
console.log(`sb.query, página siguiente (metadatos en caché): ${(performance.now() - t1).toFixed(1)} ms`);

await pool.query('DROP VIEW IF EXISTS sb_perf_cases_ana; DROP VIEW IF EXISTS sb_perf_cases_v; DROP TABLE IF EXISTS sb_perf_cases;');
await pool.end();
