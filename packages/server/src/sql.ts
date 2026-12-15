/**
 * The one way to write SQL in SpreadBase (SB-44): a tagged template.
 *
 *   sql`select * from leads_v c where c.branch_id = any(${ctx.user.branches})`
 *
 * The values never touch the text: the library receives the pieces and the
 * values apart and numbers the `$n` itself when it composes the final query
 * (the per-person view, the condition of `sheet.query`, the UI filters and the
 * page, all in one statement). A plain string is rejected: injection is
 * impossible by construction.
 */

const SQL = Symbol.for('spreadbase.sql');

/** A piece of SQL with its values apart. Opaque: build it with `sql`…``. */
export interface Sql {
	readonly [SQL]: true;
	/** Text pieces; `values[i]` goes between `strings[i]` and `strings[i + 1]`. */
	readonly strings: readonly string[];
	readonly values: readonly unknown[];
}

function make(strings: string[], values: unknown[]): Sql {
	return Object.freeze({ [SQL]: true as const, strings: Object.freeze(strings), values: Object.freeze(values) });
}

export function isSql(value: unknown): value is Sql {
	return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[SQL] === true;
}

/**
 * `sql`…``: values go as parameters (text, number, boolean, `null`, `Date`,
 * arrays for `= any(${ids})`); another `sql`…`` inside is inlined with its
 * values. `undefined` is an error: it is almost always a bug.
 */
function tag(strings: TemplateStringsArray, ...values: unknown[]): Sql {
	const outStrings: string[] = [strings[0]!];
	const outValues: unknown[] = [];
	values.forEach((value, i) => {
		const next = strings[i + 1]!;
		if (value === undefined) {
			throw new TypeError(`sql\`…\`: the value #${i + 1} is undefined (after «${strings[i]!.slice(-40)}»)`);
		}
		if (isSql(value)) {
			// Inline the fragment: its first piece glues to the current one, its last to the next.
			outStrings[outStrings.length - 1] += value.strings[0]!;
			for (let j = 0; j < value.values.length; j++) {
				outValues.push(value.values[j]);
				outStrings.push(value.strings[j + 1]!);
			}
			outStrings[outStrings.length - 1] += next;
			return;
		}
		outValues.push(value);
		outStrings.push(next);
	});
	return make(outStrings, outValues);
}

/** `"name"`, with quotes escaped; `schema.table` → `"schema"."table"`. */
export function quoteIdent(name: string): string {
	return name
		.split('.')
		.map((part) => `"${part.replace(/"/g, '""')}"`)
		.join('.');
}

export interface SqlTag {
	(strings: TemplateStringsArray, ...values: unknown[]): Sql;
	/** An identifier chosen at runtime: `sql.ident('price')` → `"price"`. A value is never an identifier. */
	ident(name: string): Sql;
	/**
	 * Text inserted as is. Only for SQL the host already checked (Aggy: what
	 * QRY1 returns after checking and rewriting). The name says it on purpose.
	 */
	unsafe(text: string): Sql;
	/** Fragments joined by a separator: `sql.join(parts, sql`, `)`. */
	join(parts: readonly Sql[], separator?: Sql | string): Sql;
}

export const sql: SqlTag = Object.assign(tag, {
	ident: (name: string) => make([quoteIdent(name)], []),
	unsafe: (text: string) => {
		if (typeof text !== 'string') throw new TypeError('sql.unsafe: expects a string');
		return make([text], []);
	},
	join: (parts: readonly Sql[], separator: Sql | string = ', ') => {
		const sep = typeof separator === 'string' ? make([separator], []) : separator;
		if (parts.length === 0) return make([''], []);
		const strings: string[] = [''];
		const values: unknown[] = [];
		parts.forEach((part, i) => {
			const pieces = i === 0 ? [part] : [sep, part];
			for (const p of pieces) {
				strings[strings.length - 1] += p.strings[0]!;
				for (let j = 0; j < p.values.length; j++) {
					values.push(p.values[j]);
					strings.push(p.strings[j + 1]!);
				}
			}
		});
		return make(strings, values);
	}
});

/**
 * The parameters of one statement. Every piece of a read (view, condition,
 * filters, page) adds its values here and gets its `$n`: numbering is the
 * library's job, never the developer's.
 */
export class Params {
	readonly values: unknown[] = [];

	/** A value → its placeholder. */
	add(value: unknown): string {
		this.values.push(value);
		return `$${this.values.length}`;
	}

	/** A fragment → its text, with its values numbered after the ones already here. */
	text(fragment: Sql): string {
		let out = fragment.strings[0]!;
		for (let i = 0; i < fragment.values.length; i++) out += this.add(fragment.values[i]) + fragment.strings[i + 1]!;
		return out;
	}
}

/** A developer's fragment ready to be wrapped: a trailing `;` removed (inside a `WITH` it would break). */
export function trimStatement(fragment: Sql): Sql {
	const last = fragment.strings.length - 1;
	const trimmed = fragment.strings[last]!.replace(/[\s;]+$/, '');
	if (trimmed === fragment.strings[last]) return fragment;
	return make([...fragment.strings.slice(0, last), trimmed], [...fragment.values]);
}

/** Its text with `$1, $2…`, for messages and tests. */
export function toQuery(fragment: Sql): { text: string; values: unknown[] } {
	const p = new Params();
	return { text: p.text(fragment), values: p.values };
}
