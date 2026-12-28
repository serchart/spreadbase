/**
 * Prueba en otra app la librería tal como se publicaría, sin pasar por npm.
 *
 *   node scripts/local.mjs ../AggyPlatform/aggy_studio [otra app…]
 *   node scripts/local.mjs --restore ../AggyPlatform/aggy_studio
 *
 * Construye los paquetes (`packages/<p>/dist`, lo mismo que sube
 * `packages:publish`) y los copia en `node_modules/@spreadbase/<p>` de cada app,
 * solo los que ya usa. No toca su `package.json` ni su lock: al publicar basta
 * con subir la versión ahí, y su código no cambia.
 *
 * No es un enlace a propósito: con un enlace la app resolvería el `svelte` de
 * este repo y habría dos copias. `--restore` vuelve a lo publicado en npm.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const args = process.argv.slice(2);
const restore = args.includes('--restore');
const apps = args.filter((a) => !a.startsWith('--')).map((a) => resolve(a));
if (!apps.length) throw new Error('Di en qué app: node scripts/local.mjs <carpeta de la app>');
for (const app of apps) if (!existsSync(join(app, 'node_modules/@spreadbase'))) throw new Error(`${app} no usa SpreadBase (o le falta npm install)`);

if (!restore) execFileSync('node', [join(ROOT, 'scripts/release.mjs'), 'build'], { stdio: ['ignore', 'ignore', 'inherit'] });

for (const app of apps) {
	const scope = join(app, 'node_modules/@spreadbase');
	const used = readdirSync(scope).filter((p) => existsSync(join(ROOT, 'packages', p)));
	for (const p of used) {
		const target = join(scope, p);
		if (lstatSync(target).isSymbolicLink()) throw new Error(`${target} es un enlace: no lo reemplazo`);
		// Sus dependencias anidadas, si las tiene, se quedan: no son parte del paquete.
		for (const entry of readdirSync(target)) if (entry !== 'node_modules') rmSync(join(target, entry), { recursive: true });
		if (!restore) cpSync(join(ROOT, 'packages', p, 'dist'), target, { recursive: true });
	}
	// Vite guarda las dependencias ya compiladas: sin esto serviría las anteriores.
	rmSync(join(app, 'node_modules/.vite'), { recursive: true, force: true });
	if (restore) {
		for (const p of used) rmSync(join(scope, p), { recursive: true, force: true });
		execFileSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: app, stdio: 'inherit' });
	}
	const version = JSON.parse(readFileSync(join(scope, used[0], 'package.json'), 'utf8')).version;
	console.log(`✓ ${app}: ${used.join(', ')} ${restore ? `de npm (${version})` : `de este repo (sobre ${version})`}. Reinicia su servidor.`);
}
