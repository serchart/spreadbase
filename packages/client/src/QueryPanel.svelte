<!--
@component
Panel lateral «Consulta» (SB-44): un editor SQL de verdad (CodeMirror:
números de línea, color de sintaxis, autocompletado de columnas).

En una hoja, la primera línea es fija y atenuada —`SELECT * FROM products
WHERE`— y lo que se escribe debajo es la condición: se entiende sola, sin
instrucciones. En un resultado de solo lectura se escribe la consulta entera.
«Aplicar» (Ctrl/⌘ + Enter) llama a `sheet.setQuery`; «Limpiar» quita la
condición. Si el anfitrión rechaza el SQL, su mensaje (el de Postgres) queda
aquí y la hoja no cambia.
-->
<script lang="ts">
	import { onDestroy } from 'svelte';
	import Play from '@lucide/svelte/icons/play';
	import Eraser from '@lucide/svelte/icons/eraser';
	import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
	import SidePanel from './SidePanel.svelte';
	import type { Sheet } from './Sheet.svelte';
	import type { SqlEditor } from './sqlEditor';

	interface Props {
		sheet: Sheet;
		onclose: () => void;
	}

	let { sheet, onclose }: Props = $props();

	let host = $state<HTMLElement>();
	let editor: SqlEditor | null = null;
	let loading = $state(true);
	// svelte-ignore state_referenced_locally
	let text = $state(sheet.query ?? '');

	const dirty = $derived(text.trim() !== (sheet.query ?? ''));
	const prefix = $derived(sheet.isResult ? undefined : `SELECT * FROM ${sheet.queryTable} WHERE`);
	const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

	async function apply() {
		if (sheet.queryLoading) return;
		const value = (editor?.value ?? text).trim();
		if (!value) return clear();
		await sheet.setQuery(value);
	}

	async function clear() {
		if (sheet.isResult) return;
		if (!sheet.query) {
			editor?.setValue('');
			return;
		}
		if (await sheet.setQuery(null)) editor?.setValue('');
	}

	// El editor se carga al abrir el panel: una hoja sin consultas no descarga CodeMirror.
	$effect(() => {
		if (!host || editor) return;
		const target = host;
		void import('./sqlEditor').then(({ createSqlEditor }) => {
			if (editor || !target.isConnected) return;
			editor = createSqlEditor(target, {
				value: text,
				prefix,
				table: sheet.queryTable,
				columns: sheet.queryColumns,
				label: sheet.isResult ? 'SQL de la consulta' : `Condición de ${sheet.queryTable}`,
				onApply: () => void apply(),
				onChange: (value) => (text = value)
			});
			loading = false;
			editor.focus();
		});
	});

	// Lo aplicado cambió desde fuera (`setQuery` de la página, la tarjeta del Buddy): el editor lo sigue.
	// svelte-ignore state_referenced_locally
	let applied = $state(sheet.query);
	$effect(() => {
		if (sheet.query !== applied) {
			applied = sheet.query;
			if (editor && editor.value.trim() !== (sheet.query ?? '')) editor.setValue(sheet.query ?? '');
		}
	});

	onDestroy(() => editor?.destroy());
</script>

<SidePanel title="Consulta" subtitle={sheet.isResult ? 'Resultado de solo lectura' : sheet.query ? 'Condición aplicada' : 'Filtra la hoja con SQL'} {onclose}>
	<div class="flex h-full min-h-0 flex-col gap-3 p-3">
		<div class="relative flex min-h-48 flex-1 flex-col overflow-hidden rounded-box border border-base-300 bg-base-100 focus-within:border-primary/60">
			<div bind:this={host} class="min-h-0 flex-1 overflow-auto" data-testid="sql-editor"></div>
			{#if loading}
				<div class="absolute inset-0 flex flex-col gap-2 p-4" aria-hidden="true">
					<div class="skeleton h-3 w-3/4"></div>
					<div class="skeleton h-3 w-1/2"></div>
				</div>
			{/if}
		</div>

		{#if sheet.queryError}
			<div role="alert" class="alert alert-error alert-soft items-start py-2 text-xs">
				<TriangleAlert size={16} class="mt-0.5 shrink-0" aria-hidden="true" />
				<span class="font-mono break-words whitespace-pre-wrap">{sheet.queryError}</span>
			</div>
		{/if}

		<div class="flex flex-wrap items-center gap-2">
			<button type="button" class="btn btn-primary btn-sm" disabled={sheet.queryLoading || (!dirty && !!sheet.query) || (!text.trim() && !sheet.query)} onclick={apply}>
				{#if sheet.queryLoading}
					<span class="loading loading-spinner loading-xs" aria-hidden="true"></span>
				{:else}
					<Play size={14} aria-hidden="true" />
				{/if}
				Aplicar
				<kbd class="kbd kbd-xs border-0 bg-primary-content/15 text-primary-content">{mac ? '⌘' : 'Ctrl'} ↵</kbd>
			</button>
			{#if !sheet.isResult}
				<button type="button" class="btn btn-ghost btn-sm" disabled={sheet.queryLoading || (!sheet.query && !text.trim())} onclick={clear}>
					<Eraser size={14} aria-hidden="true" />
					Limpiar
				</button>
			{/if}
			{#if sheet.query && !dirty && !sheet.isResult}
				<span class="ml-auto inline-flex items-center gap-1.5 text-xs text-base-content/60">
					<span class="status status-primary" aria-hidden="true"></span>
					Aplicada
				</span>
			{/if}
		</div>
	</div>
</SidePanel>
