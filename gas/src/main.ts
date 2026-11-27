// ---------------------------------------------------------------------------
// main.ts · Gateway del portal en Apps Script (reemplaza a Supabase en la copia de pruebas).
//
//   POST <exec>   cuerpo text/plain JSON { accion, token?, ... }   (text/plain: sin preflight CORS)
//     login   { googleToken }                      → { token, expira, email }
//     sesion  { token }                            → { email }
//     db      { token, consulta }                  → { data }          (consultas del cliente compatible: select/insert/upsert/update/delete)
//     rpc     { token, fn, limite? }               → { data }          (degasa_precio_propuestas)
//     fn      { token?, nombre, body }             → { data }          (r2-presign | envios)
//     importar{ secreto | token(admin), tabla, filas } → { filas }     (carga inicial desde Supabase)
//   GET  <exec>/datos/<conector>?...&token=<sesión> → la misma respuesta del Apps Script de origen, recortada por rol
//
// Siempre responde 200 (Apps Script no permite otro estado): el resultado lleva `ok` y, si falla, `status` / `code` / `error`.
// ---------------------------------------------------------------------------
import { autenticar, contextoDe, login, usuarioInvitado } from './auth';
import { ejecutar, idDb, leerTodo, limpiarMemoria, prepararPestanas, reemplazarTabla, rpcPropuestas, type Consulta } from './db';
import { atenderDatos } from './datos';
import { atenderEnvios } from './envios';
import { errorDb, nombresDeTablas } from './esquema';
import { limpiarPropiedadesViejas } from './libros';
import { atenderR2 } from './r2';
import { instalarTriggerSnapshots, regenerarSnapshotsCambiados } from './snapshots';

const VERSION = 'gateway-1';

const INTERNO = '(interno: lo sirve el gateway)';
/** [clave, etiqueta, valor inicial]. Las tres fuentes de datos ya las sirve el gateway: su valor es solo informativo. */
const CONECTORES_BASE: [string, string, string | null][] = [
  ['appscript_catalog_url', 'Catálogo (Ejecutivos/Materiales/Inventario)', INTERNO],
  ['pedidos_sheets_url', 'Seg. de pedidos y facturación', INTERNO],
  ['incremento_costos_url', 'Incremento de costos', INTERNO],
  ['envios_apps_url', 'Apps Script · Operaciones (Transmisión, DRP, caducidad) — URL /exec', null],
  ['fac_carpeta_id', 'Drive · Carpeta de Facturación (ID o URL)', null],
  ['filtros_grupos_excluidos', 'Filtros · Grupos de cliente excluidos por defecto', '["18"]'],
  ['filtros_traslado_destinatarios', 'Correos para solicitudes de traslado (JSON)', null],
  ['nombres_centros', 'Nombres · Centros', null],
  ['nombres_almacenes', 'Nombres · Almacenes', null],
];

function salida(payload: unknown): any {
  return ContentService.createTextOutput(JSON.stringify(payload)).setMimeType(ContentService.MimeType.JSON);
}

function comoError(e: unknown): Record<string, unknown> {
  const x = e as { message?: string; code?: string; status?: number };
  // Sin stack: no se expone detalle interno.
  return { ok: false, status: x && x.status ? x.status : 500, code: (x && x.code) || 'XX000', error: String((x && x.message) || e) };
}

export function doGet(e: any): any {
  limpiarMemoria();
  try {
    const params: Record<string, string> = { ...((e && e.parameter) || {}) };
    // La app manda la ruta como parámetro (`ruta=datos/<conector>`): con una ruta tras /exec, Apps Script no responde CORS. Se acepta también pathInfo.
    const ruta = String(params.ruta || (e && e.pathInfo) || '');
    delete params.ruta;
    const m = ruta.match(/^datos\/([a-z_]+)$/);
    if (!m) return salida({ ok: true, servicio: 'gateway', version: VERSION });
    const u = autenticar(params.token);
    delete params.token;
    return salida(atenderDatos(m[1], params, u));
  } catch (err) {
    return salida(comoError(err));
  }
}

export function doPost(e: any): any {
  limpiarMemoria();
  try {
    let body: Record<string, any>;
    try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch { throw errorDb('PGRST100', 'Solicitud inválida', 400); }
    switch (body.accion) {
      case 'login': return salida({ ok: true, ...login(body.googleToken) });
      case 'sesion': return salida({ ok: true, email: autenticar(body.token).email });
      case 'db': {
        const u = autenticar(body.token);
        return salida({ ok: true, ...ejecutar(body.consulta as Consulta, contextoDe(u)) });
      }
      case 'rpc': {
        const u = autenticar(body.token);
        if (body.fn !== 'degasa_precio_propuestas') throw errorDb('PGRST202', 'Función no encontrada: ' + body.fn, 404);
        return salida({ ok: true, data: rpcPropuestas(contextoDe(u), typeof body.limite === 'number' ? body.limite : undefined) });
      }
      case 'fn': {
        if (body.nombre === 'r2-presign') {
          const email = body.body && body.body.mode === 'snapshot-upload' ? null : autenticar(body.token).email;
          return salida({ ok: true, data: atenderR2(body.body || {}, email) });
        }
        if (body.nombre === 'envios') return salida({ ok: true, data: atenderEnvios(body.body || {}, autenticar(body.token)) });
        throw errorDb('PGRST202', 'Función no encontrada: ' + body.nombre, 404);
      }
      case 'importar': {
        const secreto = PropertiesService.getScriptProperties().getProperty('IMPORT_SECRET');
        const porSecreto = !!secreto && body.secreto === secreto;
        if (!porSecreto && !contextoDe(autenticar(body.token)).esAdmin) throw errorDb('42501', 'Solo un administrador puede importar', 403);
        return salida({ ok: true, filas: reemplazarTabla(String(body.tabla), Array.isArray(body.filas) ? body.filas : []) });
      }
      default: throw errorDb('PGRST100', 'Acción no soportada: ' + body.accion, 400);
    }
  } catch (err) {
    return salida(comoError(err));
  }
}

/** Trigger de tiempo (cada minuto): regenera los snapshots de los libros que cambiaron. */
export function revisarSnapshots(): void {
  limpiarMemoria();
  regenerarSnapshotsCambiados();
}

/**
 * Ejecutar UNA vez desde el editor (Ejecutar → configurar). Es seguro repetirlo:
 *  · crea el Sheet "DB" (si falta) y sus pestañas con encabezados,
 *  · genera SESSION_SECRET e IMPORT_SECRET si faltan,
 *  · si no hay invitados, te agrega a ti como administrador (para poder entrar antes de importar),
 *  · borra las propiedades viejas `fac_info2_*` y deja instalado el trigger de snapshots.
 */
export function configurar(): void {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('DB_SPREADSHEET_ID')) {
    const ss = SpreadsheetApp.create('Portal DB (copia de pruebas)');
    props.setProperty('DB_SPREADSHEET_ID', ss.getId());
  }
  if (!props.getProperty('SESSION_SECRET')) props.setProperty('SESSION_SECRET', Utilities.getUuid() + Utilities.getUuid());
  if (!props.getProperty('IMPORT_SECRET')) props.setProperty('IMPORT_SECRET', Utilities.getUuid());
  const creadas = prepararPestanas();
  limpiarMemoria();
  if (!leerTodo('degasa_allowed_users', true).length) {
    const yo = String(Session.getEffectiveUser().getEmail()).toLowerCase();
    const idRol = Utilities.getUuid();
    reemplazarTabla('degasa_roles', [{ id: idRol, name: 'Administrador', is_admin: true, created_at: new Date().toISOString(), restringir_zona: false, ver_costo: true, ver_precio_otras_zonas: true, ver_regla_cc_1032: true }]);
    reemplazarTabla('degasa_allowed_users', [{ email: yo, added_at: new Date().toISOString(), role_id: idRol, note: 'Creado por configurar()' }]);
    console.log('Te agregué como administrador: ' + yo);
  }
  // Conectores: se crean las claves que falten (como hacían las migraciones de Supabase), sin tocar las que ya existen o se importaron.
  const conectores = leerTodo('degasa_connectors', true);
  const faltan = CONECTORES_BASE.filter(([k]) => !conectores.some((c) => c.key === k));
  if (faltan.length) {
    const ahora = new Date().toISOString();
    reemplazarTabla('degasa_connectors', conectores.concat(faltan.map(([key, label, value]) => ({ key, label, value, updated_at: ahora, updated_by: 'configurar()' }))));
    console.log('Conectores agregados: ' + faltan.map(([k]) => k).join(', '));
  }
  const viejas = limpiarPropiedadesViejas();
  instalarTriggerSnapshots();
  console.log('DB: https://docs.google.com/spreadsheets/d/' + idDb());
  console.log('Pestañas creadas: ' + (creadas.join(', ') || 'ninguna (ya existían)'));
  console.log('Propiedades fac_info2_* borradas: ' + viejas);
  console.log('IMPORT_SECRET (para scripts/importar-desde-supabase.mjs): ' + props.getProperty('IMPORT_SECRET'));
  if (!props.getProperty('GOOGLE_CLIENT_ID')) console.warn('FALTA la propiedad GOOGLE_CLIENT_ID (ver docs/copia-apps-script.md).');
  console.log('Tablas: ' + nombresDeTablas().length + ' · invitado actual: ' + JSON.stringify(usuarioInvitado(String(Session.getEffectiveUser().getEmail()).toLowerCase(), true)?.email ?? null));
}
