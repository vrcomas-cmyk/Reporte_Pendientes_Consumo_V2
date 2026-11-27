# Copia de pruebas sin Supabase: gateway en Apps Script

Esta copia de la app corre **sin Supabase**. Todo el backend es un solo proyecto de Apps Script (el *gateway*, en `gas/`). El frontend vive en GitHub y se despliega en Vercel. Producción (el repo original) no se toca.

```
Navegador (Vercel) ──POST text/plain──► Gateway Apps Script (/exec)
                   ──GET /datos/<conector>?…&token=─►  ├─ auth.ts       Google → sesión propia (HMAC, 7 días)
                                                        ├─ db.ts         tablas degasa_* en un Google Sheet "DB" (reglas = RLS)
                                                        ├─ datos.ts      proxy por rol (accesoDatos.ts, el mismo de antes)
                                                        ├─ libros.ts     Seg. pedidos / disponibilidad / facturación (en proceso, sin UrlFetch)
                                                        ├─ snapshots.ts  libros que cambian, procesados 1 vez por cambio (gzip en Drive)
                                                        ├─ catalogo.ts   catálogo "Sync" e incremento de costos (en proceso)
                                                        ├─ envios.ts     puente a Operaciones (Transmisión, caducidad, DRP)
                                                        └─ r2.ts         URLs prefirmadas de Cloudflare R2 (SigV4 propio)
```

## Qué cambió en el código

| Antes (Supabase) | Ahora |
|---|---|
| `supabase-js` (`src/lib/supabaseClient.ts`) | Cliente **compatible** con el mismo subconjunto de API. Repositorios y servicios no cambian. |
| Supabase Auth (OAuth con redirección) | Ventana de Google (Google Identity Services). El gateway valida el token con Google y emite su propia sesión. |
| Postgres + RLS | Un Google Sheet con una pestaña por tabla. Las reglas RLS, NOT NULL, únicas, identidades y checks están en `gas/src/db.ts` y `gas/src/esquema.ts`. |
| RPC `degasa_precio_propuestas` | `rpcPropuestas` (el costo solo se entrega a quien puede verlo). |
| Edge Function `datos` | `gas/src/datos.ts`, con el **mismo** `accesoDatos.ts`, ahora en `gas/src/`. Sus pruebas siguen en `src/core/accesoDatos.test.ts`. |
| Edge Function `envios` | `gas/src/envios.ts` (usa el mismo `accesoEnvios.ts`). |
| Edge Function `r2-presign` | `gas/src/r2.ts`. |
| Libros vía UrlFetch a otro Apps Script | Se leen dentro del gateway, con la Sheets API, solo las columnas usadas y sin abrir el libro en cada bloque. |
| Cada usuario baja y procesa decenas de bloques | **Snapshots**: el libro se procesa una vez por cambio y cada usuario lo baja en una sola petición. Si el snapshot no corresponde a la versión actual del libro, la app lee por bloques; así nunca usa datos viejos. |

## Puesta en marcha (una vez)

1. **Credencial de Google.** En Google Cloud → APIs y servicios → Credenciales, crea un *ID de cliente OAuth* de tipo **Aplicación web**. En *Orígenes de JavaScript autorizados* agrega el dominio de Vercel y `http://localhost:5173`. Copia el Client ID.
2. **Proyecto de Apps Script.** Crea un proyecto nuevo e independiente con la cuenta que tiene acceso a los libros de Drive.
   - Con clasp: copia `gas/clasp.example.json` a `.clasp.json` en la raíz del repo, pon el `scriptId` y luego corre `npm run build:gas` y `npx @google/clasp push`.
   - Sin clasp: corre `npm run build:gas` y pega `gas/dist/Code.js` y `gas/dist/appsscript.json` en el editor. Para ver `appsscript.json`, activa en Configuración la opción «Mostrar el archivo de manifiesto».
3. **Propiedades del script** (Configuración del proyecto → Propiedades del script):

   | Propiedad | Valor |
   |---|---|
   | `GOOGLE_CLIENT_ID` | El Client ID del paso 1. |
   | `ENVIOS_APPS_TOKEN` | Un secreto nuevo (≥ 24 caracteres, p. ej. `Logger.log(Utilities.getUuid())`). El **mismo** valor va en la propiedad `PORTAL_TOKEN` de **Operaciones**. |
   | `CATALOGO_SHEET_ID`, `INCREMENTO_SHEET_ID` | Opcionales: solo si cambian los libros del catálogo o del incremento. |
   | `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` | Solo si usarás el historial con archivos. `R2_MAX_UPLOAD_BYTES` y `SNAPSHOT_UPLOAD_SECRET` son opcionales. |

4. **Ejecuta `configurar()`** en el editor y acepta los permisos. Esta función:
   - crea el Sheet "DB" con sus pestañas;
   - genera `SESSION_SECRET` e `IMPORT_SECRET`;
   - te agrega como administrador;
   - borra las propiedades viejas `fac_info2_*`;
   - instala el trigger de snapshots, que corre cada minuto.

   El registro de ejecución muestra el `IMPORT_SECRET`.
5. **Implementa** la aplicación web en Implementar → Nueva implementación → Aplicación web, con *Ejecutar como*: **Yo** y *Quién tiene acceso*: **Cualquier usuario**. Copia la URL `/exec`.
   > Cada cambio en el código exige **una nueva versión** de la implementación. Si no la creas, `/exec` sigue sirviendo el código anterior.
6. **Importa los datos** de Supabase (solo lectura en Supabase):
   ```
   SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… GATEWAY_URL=<url /exec> IMPORT_SECRET=… npm run importar:supabase -- --sin-logs
   ```
7. **Vercel.** Crea un proyecto nuevo desde el repo nuevo con las variables `VITE_API_URL` (la URL `/exec`) y `VITE_GOOGLE_CLIENT_ID`.

## Cómo comprobar que funciona

- `npx vitest run`: pruebas de la app y del gateway. `gas/test/gateway.test.ts` simula Apps Script y prueba la sesión, las reglas RLS, las restricciones y la caché.
- Abre `<url /exec>` en el navegador. Debe responder `{"ok":true,"servicio":"gateway",…}`.
- Entra con una cuenta admin y luego con una de un rol restringido. Compara qué columnas y filas ve cada una contra producción, en Seg. pedidos, facturación e inventario.
- Pega datos en *Seg pedidos*. En unos 2 minutos el registro de ejecución de `revisarSnapshots` muestra «Snapshots regenerados: pedidos». Al sincronizar, la app baja el libro en **una** petición: en la pestaña Red aparece `action=snapshot` en lugar de decenas de `action=hoja`.

## Limitaciones conocidas (es una copia de pruebas)

- **Cuotas de Apps Script.** Hay como máximo unas 30 ejecuciones simultáneas, 6 min por ejecución y una cuota diaria de UrlFetch. Con más de 50 usuarios a la vez, mide antes de dar nada por bueno.
- **Sheet como base de datos.** Las escrituras tardan de 1 a 3 s y se hacen bajo un candado global (una a la vez). No hay transacciones entre tablas. Las tablas chicas se sirven desde CacheService; los logs no se cachean.
- **Sesión en la URL del proxy** (`token=`). Apps Script no responde el preflight CORS de una cabecera propia. La sesión es propia del gateway (no es el token de Google), está firmada y vence a los 7 días.
- **Sin CORS restringido.** Apps Script siempre responde `Access-Control-Allow-Origin: *`. La protección es la sesión.
- **API de reportes Python** (`VITE_REPORT_API_URL`). Validaba el JWT de Supabase y no reconoce la sesión del gateway, así que «Generar reporte» no funciona en esta copia hasta que esa API acepte la nueva sesión.
- **`snapshot-upload` de R2.** El secreto viaja en el cuerpo (`secreto`) y no en la cabecera `x-snapshot-secret`. Hay que ajustar el Apps Script nocturno que sube snapshots si se usa en la copia.
- **Operaciones** (Transmisión y caducidad): el gateway le llama por POST con el token OAuth de su dueño, porque Operaciones está publicada solo para el dominio. La cuenta dueña del gateway debe ser del dominio de Operaciones. El conector `envios_apps_url` guarda la URL `/exec` de Operaciones.
- **DRP.** El portal usa el flujo de Operaciones (`portal_drp_enviar` → `drpEnviar`, sin cambios): renglones en la hoja de requerimientos configurada en Operaciones (REQ VLAD), folio, correo y registro «Solicitudes DRP». Para: contactos del Directorio DRP de los centros de origen; CC: los de destino, los CC fijos de «Config DRP» y quien lo pidió. Requiere que el centro de origen tenga contactos en el directorio. El envío automático está apagado por omisión (manda correos reales); actívalo con `VITE_DRP_AUTO_SEND=true`. «Reenviar» de la misma solicitud no duplica folio ni correo.

## Sobre las recomendaciones de rendimiento revisadas

| Recomendación | Decisión |
|---|---|
| Sheets API en lugar de `SpreadsheetApp` | **Sí**, para leer datos. Los benchmarks públicos miden cerca de 35 % menos tiempo, no «~300 ms fijos». Para contar filas y leer encabezados se sigue abriendo el libro, pero **una vez por versión**, y el resultado queda guardado. |
| Fechas sin `Utilities.formatDate` por fila | **Sí**: número de serie con `SERIAL_NUMBER` y caché por día. |
| Rangos discontinuos con `batchGet` | **Sí**: solo los tramos de columnas usadas. |
| Descartar filas en cero antes de normalizar | **Sí**, pero solo cuando cantidad, importe **y** presupuesto son 0. Las filas de solo presupuesto se usan. |
| JSON preprocesado en Drive | **Sí**, pero para los libros **que cambian**. Los cerrados ya viven en la caché del navegador (IndexedDB). |
| Muestrear solo 500 filas para el formato de fecha | **No**. Los libros vienen ordenados por fecha y las primeras filas (días 1 a 12) no distinguen dd/mm de mm/dd. Se lee la columna completa con la API, una vez por versión. |
| `nombreLibro` vacío / claves `fac_info2_*` acumuladas | Ambos **corregidos**: el nombre va en la caché de validación y queda una sola propiedad por libro. `configurar()` limpia las claves viejas. |
