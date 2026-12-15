/**
 * Editor SQL del panel de consulta (SB-44), sobre CodeMirror 6.
 *
 * Por qué CodeMirror 6: es modular (solo se carga lo que se usa: ~130 KB
 * comprimidos con SQL, y `QueryPanel` lo importa al abrir el panel, así que
 * una hoja sin consultas no paga nada), trae números de línea, color de
 * sintaxis por gramática real (Lezer), autocompletado de columnas, historial
 * y atajos, y se pinta con las variables del tema de daisyUI (claro y oscuro
 * sin hojas aparte). Monaco pesa varios MB y pide workers; un `textarea` con
 * resaltado encima no da autocompletado ni deshacer fiable.
 *
 * Con `prefix`, la primera línea (`SELECT * FROM products WHERE`) es fija:
 * se ve atenuada, no se puede editar ni borrar, y el cursor arranca debajo.
 * Lo que se escribe es la condición de una consulta real a esa tabla.
 */
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { HighlightStyle, bracketMatching, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { PostgreSQL, sql } from '@codemirror/lang-sql';
import { EditorSelection, EditorState, RangeSetBuilder, type Extension } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, type DecorationSet } from '@codemirror/view';
import { tags } from '@lezer/highlight';

export interface SqlEditorOptions {
	/** Texto inicial (la condición, o la consulta completa sin `prefix`). */
	value: string;
	/** Primera línea fija, no editable: `SELECT * FROM products WHERE`. */
	prefix?: string;
	/** Tabla y columnas para autocompletar. */
	table?: string;
	columns?: string[];
	/** Ctrl/⌘ + Enter. */
	onApply: () => void;
	onChange?: (value: string) => void;
	/** Nombre accesible del área editable. */
	label?: string;
}

export interface SqlEditor {
	readonly value: string;
	setValue(value: string): void;
	focus(): void;
	destroy(): void;
}

/**
 * Colores del tema de daisyUI, mezclados con el color del texto: legibles con
 * cualquier tema (un primario amarillo sobre blanco no se lee) y cambian con
 * claro y oscuro sin hojas aparte.
 */
const ink = (color: string, amount = 72) => `color-mix(in oklab, var(${color}) ${amount}%, var(--color-base-content))`;
const highlight = HighlightStyle.define([
	{ tag: [tags.keyword, tags.operatorKeyword, tags.modifier], color: ink('--color-info'), fontWeight: '600' },
	{ tag: [tags.string, tags.special(tags.string)], color: ink('--color-success') },
	{ tag: [tags.number, tags.bool, tags.null], color: ink('--color-warning', 65) },
	{ tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'color-mix(in oklab, var(--color-base-content) 45%, transparent)', fontStyle: 'italic' },
	{ tag: [tags.typeName, tags.standard(tags.name)], color: ink('--color-secondary') },
	{ tag: [tags.function(tags.variableName), tags.function(tags.name)], color: ink('--color-accent') },
	{ tag: [tags.operator, tags.punctuation, tags.bracket], color: 'color-mix(in oklab, var(--color-base-content) 70%, transparent)' },
	{ tag: [tags.special(tags.name), tags.quote], color: ink('--color-accent') }
]);

const theme = EditorView.theme({
	'&': {
		fontSize: '12.5px',
		backgroundColor: 'var(--color-base-100)',
		color: 'var(--color-base-content)',
		height: '100%'
	},
	'&.cm-focused': { outline: 'none' },
	'.cm-scroller': { fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)', lineHeight: '1.6' },
	'.cm-content': { padding: '8px 0', caretColor: 'var(--color-primary)' },
	'.cm-gutters': {
		backgroundColor: 'var(--color-base-200)',
		color: 'color-mix(in oklab, var(--color-base-content) 45%, transparent)',
		border: 'none',
		borderRight: '1px solid var(--color-base-300)'
	},
	'.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 12px', minWidth: '28px' },
	'.cm-activeLine': { backgroundColor: 'color-mix(in oklab, var(--color-primary) 6%, transparent)' },
	'.cm-activeLineGutter': { backgroundColor: 'color-mix(in oklab, var(--color-primary) 12%, transparent)', color: 'var(--color-base-content)' },
	'.cm-cursor': { borderLeftColor: 'var(--color-primary)', borderLeftWidth: '2px' },
	'&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
		backgroundColor: 'color-mix(in oklab, var(--color-primary) 22%, transparent) !important'
	},
	'.cm-matchingBracket': { backgroundColor: 'color-mix(in oklab, var(--color-accent) 25%, transparent)', outline: 'none' },
	'.cm-sb-fixed': { opacity: '0.55' },
	'.cm-tooltip': {
		backgroundColor: 'var(--color-base-100)',
		color: 'var(--color-base-content)',
		border: '1px solid var(--color-base-300)',
		borderRadius: 'var(--radius-field, 0.5rem)',
		boxShadow: '0 8px 24px rgb(0 0 0 / 0.12)'
	},
	'.cm-tooltip-autocomplete > ul > li[aria-selected]': {
		backgroundColor: 'color-mix(in oklab, var(--color-primary) 18%, transparent)',
		color: 'var(--color-base-content)'
	},
	'.cm-completionIcon': { opacity: '0.6' }
});

/**
 * La primera línea fija: atenuada y sin edición. La selección nunca entra en
 * ella (un clic, una flecha o ⌘A se quedan en la condición), así que escribir
 * siempre escribe la condición; y por si algo llegara, sus cambios se suprimen.
 */
function fixedPrefix(length: number): Extension {
	const start = length + 1;
	const line = Decoration.line({ class: 'cm-sb-fixed' });
	const plugin = ViewPlugin.fromClass(
		class {
			decorations: DecorationSet;
			constructor() {
				const builder = new RangeSetBuilder<Decoration>();
				builder.add(0, 0, line);
				this.decorations = builder.finish();
			}
		},
		{ decorations: (v) => v.decorations }
	);
	const clamp = (pos: number) => Math.max(start, pos);
	return [
		plugin,
		EditorState.changeFilter.of(() => [0, start]),
		EditorState.transactionFilter.of((tr) => {
			if (!tr.selection) return tr;
			const ranges = tr.selection.ranges.map((r) => EditorSelection.range(clamp(r.anchor), clamp(r.head)));
			if (ranges.every((r, i) => r.anchor === tr.selection!.ranges[i]!.anchor && r.head === tr.selection!.ranges[i]!.head)) return tr;
			return [tr, { selection: EditorSelection.create(ranges, tr.selection.mainIndex), sequential: true }];
		})
	];
}

export function createSqlEditor(parent: HTMLElement, options: SqlEditorOptions): SqlEditor {
	const head = options.prefix ? `${options.prefix}\n` : '';
	const start = head.length;
	const onApply = () => {
		options.onApply();
		return true;
	};
	const extensions: Extension[] = [
		lineNumbers(),
		highlightActiveLineGutter(),
		highlightActiveLine(),
		drawSelection(),
		history(),
		indentOnInput(),
		bracketMatching(),
		closeBrackets(),
		EditorView.lineWrapping,
		sql({
			dialect: PostgreSQL,
			upperCaseKeywords: false,
			schema: options.table && options.columns ? { [options.table]: options.columns } : undefined,
			defaultTable: options.table
		}),
		autocompletion({ icons: true }),
		syntaxHighlighting(highlight),
		theme,
		keymap.of([{ key: 'Mod-Enter', run: onApply, preventDefault: true }, ...closeBracketsKeymap, ...completionKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
		EditorView.contentAttributes.of({ 'aria-label': options.label ?? 'SQL de la consulta', 'data-sb-sql': '' }),
		EditorView.updateListener.of((update) => {
			if (update.docChanged) options.onChange?.(update.state.doc.sliceString(start));
		})
	];
	if (options.prefix) extensions.push(fixedPrefix(start - 1));

	const doc = head + options.value;
	const view = new EditorView({
		parent,
		state: EditorState.create({ doc, extensions, selection: EditorSelection.cursor(doc.length) })
	});

	return {
		get value() {
			return view.state.doc.sliceString(start);
		},
		setValue(value: string) {
			// La línea fija no se toca: se cambia solo lo de abajo.
			view.dispatch({ changes: { from: start, to: view.state.doc.length, insert: value }, selection: EditorSelection.cursor(start + value.length) });
		},
		focus() {
			view.focus();
		},
		destroy() {
			view.destroy();
		}
	};
}
