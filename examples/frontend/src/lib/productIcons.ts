/**
 * Los íconos de la hoja de productos del ejemplo de Postgres: el servidor los
 * nombra en las opciones de «Estado» (`Option.icon`, SB-39) y aquí se dice
 * cuál es cuál. Lo importan la hoja (`/postgres`) y el formulario (`/form`).
 */
import { registerIcons } from '@spreadbase/client';
import CircleCheck from '@lucide/svelte/icons/circle-check';
import CirclePause from '@lucide/svelte/icons/circle-pause';
import PencilLine from '@lucide/svelte/icons/pencil-line';

registerIcons({ 'pencil-line': PencilLine, 'circle-check': CircleCheck, 'circle-pause': CirclePause });
