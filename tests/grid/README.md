# tests/grid — la hoja en el navegador

Escenarios de usuario sobre la hoja de casos de los ejemplos (`/cases`), en Chrome real
(Playwright). Cada escenario comprueba **lo que se ve** (texto y clases de las
celdas, contadores, diálogos) y, cuando importa el resultado final, **lo que
quedó en el servidor** (API).

Fuentes de los escenarios: las verificaciones manuales de
`open-collect-crm/docs/07-anexo-datagrid-engine.md` (§11.9, §11.10, §11.12,
§11.15), la propuesta de pruebas de navegador de OpenCollect y las decisiones
G-1…G-17.

## Reglas

- **Dos usuarios = dos contextos de navegador** («Chrome A» y «Chrome B»),
  cada uno con su IndexedDB. Los escenarios de concurrencia los juegan los dos
  en el navegador, no con `dev/mutate`: se prueba lo que haría una persona.
- Cada prueba empieza con `reset()`: 50 000 casos deterministas.
- Filas de referencia: `case_000001`… (la fila *n* es `case_00000n`). Campos
  editables: Cliente, RFC, Etapa, Atiende, Promesa, Fecha promesa, Últ.
  contacto.
- Un error de página hace fallar la prueba. Se guarda la consola de cada
  usuario siempre y una captura si falla.
- Los que dependen de la política se saltan si el servidor no la tiene
  (`/api/cases/schema` → `policy`).

Estado: ✅ existe · ⬜ falta · 🟡 cubierto en parte.

---

## 1. Básicas (`basico.test.ts`)

| # | Escenario | Pasos | Se comprueba | Estado |
|---|---|---|---|---|
| **B-1** | Cargar | Abrir `/` | Columnas del esquema del servidor; pie «Filas 1–60 de 50,000»; la fila *n* muestra `case_00000n` | ✅ |
| **B-2** | Editar varias filas y guardar | Cambiar Cliente de filas 1, 2 y 3, Etapa de la 2 | 4 celdas marcadas; botón Cambios `~3`; modal «Actualizadas 3»; API: las 3 con los valores nuevos y `rowVersion` 2 | ✅ |
| **B-3** | Insertar | Agregar fila, llenar Cliente, RFC y Etapa, guardar | Fila arriba en verde con «+»; `+1`; tras guardar, «✓» y id real `case_050001`; API la devuelve | ✅ |
| **B-4** | Eliminar | Eliminar fila 8, intentar editarla, guardar | Tachada y atenuada; no cambia al editarla (G-7); `−1`; tras guardar desaparece; API 404 | ✅ |
| **B-5** | Validación | Vaciar Cliente de la fila 4; guardar | Celda inválida; panel «Con error» la lista; el guardado no llega al servidor (API sin cambios) | ✅ |
| **B-6** | Deshacer y rehacer | Editar, agregar y eliminar; ⌘Z ×3 y ⇧⌘Z ×3; lo mismo con los botones | Cada paso revierte y repone exacto; contadores coherentes | ✅ |
| **B-7** | Cancelar | Editar, agregar, eliminar; «Cancelar» en la barra; recargar | Todo vuelve al original; tras recargar no hay aviso de recuperación | ✅ |
| **B-8** | Sin servidor | Abrir `/local`, editar, ⌘Z, guardar | Carga su definición; edición y deshacer; guardado local sin errores | ✅ |
| **B-9** | Salir con clic en otra celda (`salir.test.ts`) | Teclear sin Enter en Cliente (avatar) y RFC de una fila nueva, y en Cliente y Promesa de una existente; clic en otra celda | Lo escrito queda, sin rojo en la nueva; marcadas en la existente | ✅ |
| **B-10** | Salir con clic fuera de la hoja | Teclear sin Enter; clic en el título de la página | Lo escrito queda; `Cambios 1` | ✅ |
| **B-11** | Guardar con la celda en edición | Con un cambio previo, teclear sin Enter y pulsar Guardar | «Actualizadas 2»; API con los dos valores | ✅ |
| **B-12** | Escape descarta | Teclear, Esc, clic en otra celda | Valor original; Guardar inactivo | ✅ |
| **B-13** | Editores con panel | Fecha tecleada + clic en otra celda; un día del calendario; una opción de Etapa; ⌘Z ×3 | La fecha tecleada queda; elegir en la lista confirma una sola vez (tres pasos de deshacer) | ✅ |
| **B-14** | «Guardar» en vivo, fila existente | Teclear distinto → encendido; regresar al previo → apagado (editor abierto); distinto otra vez; un clic en Guardar | «Actualizadas 1»; apagado tras guardar; lo guardado es la referencia (volver a él no enciende) | ✅ |
| **B-15** | «Guardar» en vivo, otros editores | RFC (nativo), Promesa (número) y Fecha promesa (tecleada): cambiar y regresar | Encendido y apagado en vivo; el número se compara por valor | ✅ |
| **B-16** | «Guardar» en vivo, fila nueva | Agregar fila; llenar; con RFC abierta y cambiada, un clic en Guardar; luego editar la fila creada | Crear ya enciende; se guarda con lo escrito; después, regresar al valor guardado apaga | ✅ |

## 2. Ventana sobre 50 000 filas (`ventana.test.ts`)

| # | Escenario | Pasos | Se comprueba | Estado |
|---|---|---|---|---|
| **V-1** | Desplazarse lejos | Bajar ~1 000 filas y volver | Número de fila ↔ id sin incoherencias; nunca más de 180 filas en el DOM; sin saltos de la fila bajo el cursor | ✅ |
| **V-2** | Editar, salir y volver desplazándose | Editar fila 5, bajar hasta la ~1 400, subir | La fila 5 vuelve con su valor y marcada; el panel la listó todo el tiempo | ✅ |
| **V-3** | Deshacer fuera de la vista (G-1) | Editar fila 5, bajar lejos, ⌘Z, ⇧⌘Z | Deshace y rehace sin mover el scroll; contador 0 → 1 | ✅ |
| **V-4** | Ir a la fila | Editar filas 5 y 2 344; desde arriba, «Ir» en el panel a la 2 344 y de vuelta a la 5 | Llega a la fila exacta con un clic, marcada y seleccionada | ✅ |
| **V-5** | Agregar lejos del inicio | Bajar a la ~3 000, «Agregar fila» | Lleva al inicio; la nueva queda arriba (G-2) | ✅ |

## 3. Borrador local (`borrador.test.ts`)

| # | Escenario | Pasos | Se comprueba | Estado |
|---|---|---|---|---|
| **D-1** | Recuperar tras recargar | Editar fila 5, eliminar la 8, agregar una con nombre; recargar | Todo igual (`+1 ~1 −1`) y aviso de recuperación | ✅ |
| **D-2** | Deshacer tras recargar | Tras D-1, ⌘Z ×2 y ⇧⌘Z ×2 | Quita el nombre y la fila nueva; los repone | ✅ |
| **D-3** | El borrador sobrevive a cerrar | Editar; cerrar la pestaña; abrir otra en el mismo contexto | Cambio presente (G-9) | ✅ |
| **D-4** | Guardar limpia el borrador | Editar, guardar, recargar | Sin aviso ni pendientes | ✅ |

## 4. Concurrencia entre dos usuarios (`concurrencia.test.ts`)

La pieza central. Salvo que se diga, **B guarda primero** y A guarda después.

| # | Escenario | A | B | Se comprueba | Estado |
|---|---|---|---|---|---|
| **C-1** | Mismo campo, valores distintos → **Mío** | Cliente de fila 1 = «A SA» | Cliente de fila 1 = «B SA», guarda | A: modal «Guardado con conflictos»; panel «Conflictos» con Original · Tuyo «A SA» · Remoto «B SA»; borde naranja en la celda; badge naranja. A elige **Mío** y guarda → API «A SA» | ✅ |
| **C-2** | Igual que C-1 → **Remoto** | ídem | ídem | A elige **Remoto** → la celda queda «B SA», sin pendientes; no se envía nada | ✅ |
| **C-3** | Campos distintos, política `merge` (G-15) | Cliente de fila 1 | RFC de fila 1, guarda | A: guardado sin conflicto; el modal avisa «Fila 1 · RFC: …» con **Ir**; al cerrar, la celda RFC se resalta; API con los dos cambios | ✅ |
| **C-4** | Campos distintos, política `strict` | ídem C-3 | ídem | A: conflicto `version_mismatch` en la fila. Solo con `CASES_POLICY=strict` | ✅ |
| **C-5** | Mismo campo, **mismo valor** | Cliente de fila 1 = «X» | Cliente de fila 1 = «X», guarda | **No es conflicto** (SB-17): se aplica sin preguntar, igual al guardar que al recargar. Con `strict`, la fila se rechaza igual que ante cualquier cambio ajeno | ✅ |
| **C-6** | Eliminar lo que otro editó (G-16) | Elimina fila 7 | Edita Cliente de fila 7, guarda | A: conflicto «Otro usuario editó esta fila mientras la eliminabas». **Eliminar de todos modos** → API 404. Variante **Cancelar eliminación** → la fila vuelve con el valor de B | ✅ |
| **C-7** | Editar lo que otro eliminó | Edita Cliente de fila 20 | Elimina fila 20, guarda | A: conflicto `not_found`. **Recrear como nueva** → vuelve arriba con «+» y sus valores; guardar → id nuevo. Variante **Descartar mis cambios** → la fila desaparece | ✅ |
| **C-8** | Los dos eliminan la misma | Elimina fila 9 | Elimina fila 9, guarda | A: se reporta como eliminada, sin conflicto | ✅ |
| **C-9** | Conflicto detectado **al recargar** | Edita Cliente de filas 10 y 12 | Cambia Cliente de la 10 y Atiende de la 12, guarda | A recarga: la 10 en conflicto **antes de guardar**; la 12 adopta el Atiende de B y conserva el cambio de A pendiente | ✅ |
| **C-10** | Conflicto al **volver a la ventana** | Edita Cliente de fila 5, baja lejos | Cambia Cliente de la 5, guarda | A sube: la fila 5 llega marcada en conflicto | ✅ |
| **C-11** | Lote mixto, éxito parcial (G-11, G-13) | Edita Cliente de 3, 4 y 5; elimina la 7 | Cambia Atiende de la 3, Cliente de la 4, edita la 7; guarda | A: «2 aplicadas, 1 aviso»; la 4 y la 7 en conflicto; el scroll no se movió; API: la 3 tiene el Cliente de A y el Atiende de B, la 5 el de A | ✅ |
| **C-12** | Una fila en conflicto no se reenvía | Tras C-1 sin resolver, edita la fila 2 y guarda | — | Solo viaja la fila 2 (log del lote); la 1 sigue en conflicto y de solo lectura | ✅ |

## 5. Red y errores (`red.test.ts`)

| # | Escenario | Cómo | Se comprueba | Estado |
|---|---|---|---|---|
| **R-1** | Doble clic en Guardar | Agregar fila; doble clic en Guardar | Una sola fila creada en el servidor | ✅ |
| **R-2** | Corte de red al guardar (G-12) | Interceptar `POST /batch`: dejar que llegue al servidor y cortar la respuesta; reintentar | El reintento reutiliza la `Idempotency-Key`; el servidor lo aplica una vez | ✅ |
| **R-3** | Servidor caído al abrir | Interceptar `GET /schema` con error | Mensaje «No se pudo abrir la hoja» y **Reintentar**, que funciona al quitar la intercepción | ✅ |

## 6. Columna lookup (`lookup.test.ts`, SB-21)

Sobre la página `/postgres` («Responsable» elige entre 2 000 usuarios). Necesita
el ejemplo de Postgres encendido; si no responde, se omite. Cada prueba deja
los productos como estaban.

| # | Escenario | Pasos | Se comprueba | Estado |
|---|---|---|---|---|
| **L-1** | Carga | Abrir `/postgres` | La celda muestra el nombre, no el id; foto, precio, estado, fecha y fecha-hora con su formato; ninguna celda del servidor marcada | ✅ |
| **L-2** | Mini tabla por tramos | Abrir el ▾; bajar al fondo | Encabezado «Nombre · Correo · ID» con avatar redondo; 50 filas y «50 de 2,000»; al fondo, 100; el encabezado no se desplaza; Esc cierra | ✅ |
| **L-3** | Buscar y elegir | Escribir «oscar vargas», ↓, Enter, guardar | La celda muestra el elegido, editada; la API guarda su id | ✅ |
| **L-4** | Pegar texto de fuera | Pegar 5 líneas: homónimo, nombre único, inexistente, un id, el único repetido | **Una** petición de `resolve` con los 4 textos únicos; el único y el id se resuelven; el homónimo «Ambiguo: N coincidencias» y abre el buscador filtrado; el inexistente en rojo; deshacer quita el pegado entero | ✅ |
| **L-5** | Copiar y pegar dentro de la hoja | Copiar un responsable con homónimos y pegarlo en otra fila; guardar | Cero peticiones; sin ambigüedad; la API guarda el mismo id | ✅ |

## 7. Contraseña y casilla (`tipos.test.ts`, SB-22)

Sobre `/postgres?sheet=users`. Necesita el ejemplo de Postgres encendido; si no
responde, se omite. Deja los usuarios como estaban (contraseña de la semilla:
`demo-12345`).

| # | Escenario | Se comprueba | Estado |
|---|---|---|---|
| **T-1** | Carga | Contraseña como `••••••••`; casilla según el valor; ninguna celda marcada; ni rastro del hash en la página | ✅ |
| **T-2** | Cambiar la contraseña | El editor empieza vacío con «Déjala vacía para no cambiarla»; confirmar vacío no cambia nada; una nueva queda editada y **no aparece en IndexedDB**; al guardar, la marca cambia. Cubre además el listener de «clic fuera» que quedaba vivo tras un cierre rápido y vaciaba la celda al siguiente clic | ✅ |
| **T-3** | Contraseña corta | Celda inválida «Mínimo 10 caracteres»; no se envía | ✅ |
| **T-4** | Casilla | Un clic la alterna; deshacer y rehacer; se guarda | ✅ |
| **T-5** | Copiar una contraseña | El portapapeles queda vacío | ✅ |

## 8. Miniaturas (`avatar.test.ts`, SB-29)

Iniciales en «Cliente» de `/cases`; la foto del responsable en `/postgres` (se
omite si el ejemplo de Postgres no responde).

| # | Escenario | Se comprueba | Estado |
|---|---|---|---|
| **AV-1** | Iniciales | «Constructora Peninsular SAPI de CV» → «CP», cuadrada, con tono; el texto de la celda es solo el valor | ✅ |
| **AV-2** | Color estable | El mismo nombre en otra fila da el mismo tono | ✅ |
| **AV-3** | Editar | Dentro de la celda, como texto nativo; la miniatura se actualiza; Esc descarta; se guarda | ✅ |
| **AV-4** | Copiar | El portapapeles lleva el texto, sin iniciales | ✅ |
| **AV-5** | Foto en lookup | «Responsable» con la foto de la persona, redonda | ✅ |
| **AV-6** | Elegir otra | La celda toma la foto de la elegida | ✅ |
| **AV-7** | Foto rota | Enlace roto → sus iniciales, sin imagen rota | ✅ |

### 8.1 Íconos tomados de los datos (`iconos.test.ts`, SB-39)

Sobre el ejemplo `/stages` (memoria): Casos con «Etapa» (`lookup` con
`avatar.iconField`), «Prioridad» (`select` con `icon` por opción) y «Estado»
(valor = etiqueta); la vista «Etapas» y la misma hoja con una fuente remota
escrita a mano (`?view=directa`). Cada prueba empieza con `POST /api/stages/reset`.

| # | Escenario | Se comprueba | Estado |
|---|---|---|---|
| **IC-1** | Ícono en la celda | Cada «Etapa» con el ícono de su etapa (`data-icon`, un SVG), cuadrado; el texto es solo el nombre | ✅ |
| **IC-2** | Respaldo | Ícono vacío o desconocido → las iniciales, sin SVG | ✅ |
| **IC-3** | Mini tabla | El buscador abre vacío, «6 de 6», cada fila con su ícono y la actual resaltada | ✅ |
| **IC-4** | Elegir otra | La celda toma el ícono de la elegida y queda sucia | ✅ |
| **IC-5** | Tema oscuro | El SVG usa `currentColor`; en «Medianoche» el color es más claro que en «Jardín» | ✅ |
| **IC-6** | Texto, misma fila | En Etapas, el nombre lleva el ícono de su campo | ✅ |
| **IC-7** | Ícono por opción | Celda y lista de «Prioridad» con el ícono; el código a la derecha; elegir cambia el ícono | ✅ |
| **IC-8** | Sin valor repetido | «Estado» (valor = etiqueta): la lista no pinta el valor | ✅ |
| **IC-9** | Fuente directa | Con `RemoteDataSource` a mano: nombre e ícono del lookup; el buscador abre con la lista completa | ✅ |
| **IC-10** | Acción con texto de la fila | El botón dice «#1001» con su ícono y abre el detalle | ✅ |
| **IC-11** | La acción sigue a la fila | Editar el folio cambia el texto del botón | ✅ |

## 9. Archivos e imágenes subidos (`archivos.test.ts`, SB-30)

«Contrato» (`file`) en `/cases`; «Foto» (`image`) en `/postgres`, que se omite
si el ejemplo de Postgres no responde. La ruta, en `protocol/api.upload.test.ts`
(UP-1…UP-7).

| # | Escenario | Se comprueba | Estado |
|---|---|---|---|
| **AR-1** | Subir | La celda muestra el nombre limpio, queda editada; al guardar, la API tiene la URL | ✅ |
| **AR-2** | Abrir | ↗ abre el archivo en otra pestaña | ✅ |
| **AR-3** | Tipo no permitido | Por el navegador: no se envía; por el contenido (HTML que dice ser PDF): el servidor lo rechaza y el panel avisa; la celda no cambia | ✅ |
| **AR-4** | Pegar URL; copiar | El nombre sale de la URL; copiar da la URL | ✅ |
| **AR-5** | Imagen con subida | La miniatura es la foto subida y se guarda | ✅ |

## 10. Ficha de un registro (`ficha.test.ts`, SB-32)

`/ficha?id=…`: un contacto de la hoja básica. Cada prueba usa su contacto y
valores de esa corrida (la hoja vive en memoria entre corridas).

| # | Escenario | Se comprueba | Estado |
|---|---|---|---|
| **FR-1** | Carga | Los campos son las columnas editables, con lo guardado; «Guardar» espera un cambio | ✅ |
| **FR-2** | Guardar | Texto y lista; solo lo cambiado; «Guardado» | ✅ |
| **FR-3** | Reglas | Un correo inválido se marca y no se envía | ✅ |
| **FR-4** | Conflicto | Otro cambió el mismo campo: aviso; «Guardar lo mío» lo pisa | ✅ |
| **FR-5** | Combinar | Otro cambió otro campo: se guarda sin conflicto y el formulario muestra lo vigente | ✅ |
| **FR-6** | Solo consulta (SB-42) | Hoja sin columnas editables (`contacts-viewer`): todas las visibles, deshabilitadas; sin «Guardar»; el editor no abre | ✅ |
| **FR-7** | `readOnly: true` | Sobre la hoja editable: lo mismo, y no sale ningún lote | ✅ |
| **FR-8** | `showReadOnly` | Sin la opción, igual que antes (solo editables); con ella, también las de solo lectura (`contacts-seller`), que no van en `changes` ni en `base` | ✅ |
| **FR-9** | Aspecto deshabilitado | Texto, número, lista, fecha, fecha-hora, `lookup`, imagen, archivo, selección múltiple y carpeta de solo lectura: mismo fondo y cursor `not-allowed`; claro y oscuro (capturas) | ✅ |

## 11. Ordenar y filtrar desde el encabezado (`filtros.test.ts`, SB-33)

Sobre `/cases` (50 000 filas). Los totales esperados se piden a la API con el
mismo `where`.

| # | Escenario | Se comprueba | Estado |
|---|---|---|---|
| **FC-1** | Por valores | La lista trae las etapas por nombre, con cuentas que suman el total; dejar «Judicial» filtra la hoja; embudo en el encabezado y «1» en Filtros | ✅ |
| **FC-2** | Por condición | DPD «mayor que» 150 y Cliente «contiene» GRUAS (sin acentos); los dos a la vez | ✅ |
| **FC-3** | Ordenar | «De mayor a menor» en Vencido: la hoja en ese orden, la primera fila es la de la API | ✅ |
| **FC-4** | Panel y memoria | «Entre 10 y 20»; recargar la página lo conserva; el panel lo dice en palabras y lo quita | ✅ |
| **FC-5** | Con cambios pendientes | Un cambio sin guardar sobrevive a un filtro que no deja filas y a quitarlo | ✅ |
| **FC-6** | Teclear en el menú | Con una celda activa, lo tecleado en el buscador y en la condición va al menú (no a la hoja); Enter aplica, Esc cierra; «Cambios 0» | ✅ |

---

## 12. Importar (`importar.test.ts`, SB-34)

Sobre `/imports`: el formato «Contactos» escribe en la hoja del ejemplo básico.

| # | Escenario | Se comprueba | Estado |
|---|---|---|---|
| **IMP-1** | Elegir un Excel | Encabezado en la fila 3, alias («Email», «Estatus»), columna de más ignorada; fecha, número y catálogo interpretados; «Estado» no se pide (viene en el archivo) | ✅ |
| **IMP-2** | Revisar, corregir, aplicar | Sin «Estado» se elige a la izquierda; el correo repetido lo marca el servidor en su celda; corregirla quita la marca; revisar otra vez y aplicar; la API tiene los contactos | ✅ |
| **IMP-3** | Pegar y soltar | Pegar filas en la vista previa vacía; soltar un CSV encima lo lee | ✅ |
| **IMP-4** | Otro formato | Un archivo sin los encabezados: «No se encontró la tabla» | ✅ |

---

## 13. Carpeta con principal (`carpeta.test.ts`, SB-38 y SB-29)

Sobre `/catalog`: «Fotos» (`folder`) y «Modelo y año» con `avatar.image: 'fotos'`; en «Unidades», un `lookup` al modelo con la misma miniatura.

| # | Escenario | Se comprueba | Estado |
|---|---|---|---|
| **CP-1** | El principal en la celda | Miniatura si el primero es imagen; ícono de su tipo (PDF, Excel) si no; «N archivos» siempre; los nombres en el tooltip; vacía «—» | ✅ |
| **CP-2** | Miniatura del modelo (misma fila) | El principal si es imagen; si no, la primera imagen; si no hay, el respaldo | ✅ |
| **CP-3** | «Hacer principal» | Lo pasa al primer lugar con la marca «Principal»; la celda y el avatar del modelo lo siguen; se guarda en ese orden | ✅ |
| **CP-4** | Principal que no es imagen | Un PDF como principal: su ícono; el avatar cae a la primera imagen | ✅ |
| **CP-5** | En un `lookup` | El servidor manda en `images` la URL del principal; al cambiarlo, las unidades lo siguen | ✅ |

---

## Estado

Los 32 escenarios están automatizados, más los 5 de la columna lookup, los 5 de contraseña y casilla los 7 de miniaturas y los 5 de archivos:

| Archivo | Escenarios |
|---|---|
| `recorrido.test.ts` | Recorrido completo con servidor y carga sin servidor |
| `basico.test.ts` | B-1 a B-8 |
| `ventana.test.ts` | V-1 a V-5 |
| `borrador.test.ts` | D-1 a D-4 |
| `concurrencia.test.ts` | C-1 a C-12 |
| `red.test.ts` | R-1 a R-3 |
| `lookup.test.ts` | L-1 a L-5 (ejemplo Postgres) |
| `tipos.test.ts` | T-1 a T-5 (ejemplo Postgres, usuarios) |
| `filtros.test.ts` | FC-1 a FC-6 (SB-33) |
| `importar.test.ts` | IMP-1 a IMP-4 (SB-34; y `protocol/importar.test.ts`, IMP-A1 a IMP-A8) |
| `avatar.test.ts` | AV-1 a AV-7 (casos y ejemplo Postgres) |
| `iconos.test.ts` | IC-1 a IC-11 (SB-39, ejemplo de etapas) |
| `archivos.test.ts` | AR-1 a AR-5 (casos y ejemplo Postgres) |
| `ficha.test.ts` | FR-1 a FR-9 (ejemplo básico; FR-9 también vitrina, casos y catálogo) |

Dependen de la política del servidor: C-3 y C-11 solo corren con `merge`, C-4
solo con `strict`, y C-5 comprueba lo que toca en cada una. Para cubrir todo,
correr la suite con las dos (ver `tests/README.md`).

## Correr solo este módulo

```bash
npm test -- grid
```
