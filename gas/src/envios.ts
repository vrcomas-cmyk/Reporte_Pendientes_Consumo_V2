// ---------------------------------------------------------------------------
// envios.ts · Puente con el Apps Script de «Envíos» (antes la Edge Function `envios`). Mismas reglas (accesoEnvios.ts):
//   lista blanca de acciones, parámetros saneados, permiso del módulo según el rol (las excepciones del usuario ganan), configuración de Transmisión leída
//   en el servidor y el correo del usuario YA VALIDADO (el navegador no lo puede suplantar).
// Propiedad: ENVIOS_APPS_TOKEN (= PORTAL_TOKEN del Apps Script de Envíos). Conector: envios_apps_url.
// ---------------------------------------------------------------------------
import { configTransmision, moduloDeAccion, moduloPermitido, ordenarPermisos, parametrosDeAccion, type FilaPermiso } from './accesoEnvios';
import { errorDb } from './esquema';
import { leerTodo } from './db';
import type { FilaUsuario } from './auth';

export function atenderEnvios(body: Record<string, unknown>, u: FilaUsuario): unknown {
  const accion = body.accion;
  const modulo = moduloDeAccion(accion);
  if (!modulo) throw errorDb('PGRST100', 'Acción no soportada', 400);
  const params = parametrosDeAccion(accion, body);
  if (!params) throw errorDb('PGRST100', 'Parámetros inválidos', 400);

  const esAdmin = !!(u.rol && u.rol.is_admin);
  const tieneRol = !!u.role_id;
  let permisos: FilaPermiso[] = [];
  if (!esAdmin && tieneRol) {
    permisos = ordenarPermisos(leerTodo('degasa_permissions').filter((p) => p.scope === 'module' && p.module_key === modulo && (
      (p.subject_type === 'role' && String(p.subject_id) === String(u.role_id)) ||
      (p.subject_type === 'user' && String(p.subject_id).toLowerCase() === u.email)
    )) as unknown as FilaPermiso[]);
  }
  if (!moduloPermitido(esAdmin, tieneRol, permisos, modulo)) throw errorDb('42501', 'Sin acceso a este módulo', 403);

  const conector = (k: string) => leerTodo('degasa_connectors').find((c) => c.key === k)?.value ?? null;
  let paramsScript: Record<string, unknown> = params;
  if (accion === 'tx_indice' || accion === 'tx_historial') {
    const cfg = configTransmision(conector('envios_cfg_transmision'));
    if (!cfg) throw errorDb('PGRST100', 'Transmisión sin configurar: un administrador debe agregar los libros en Administración → Envíos.', 404);
    if (accion === 'tx_historial' && !cfg.histUrl) throw errorDb('PGRST100', 'Falta el libro histórico en Administración → Envíos.', 404);
    paramsScript = accion === 'tx_indice' ? { ...params, libros: cfg.libros } : { ...params, histUrl: cfg.histUrl };
  }

  const secreto = PropertiesService.getScriptProperties().getProperty('ENVIOS_APPS_TOKEN');
  if (!secreto) throw errorDb('XX000', 'Falta configurar la propiedad ENVIOS_APPS_TOKEN del gateway', 500);
  const base = String(conector('envios_apps_url') ?? '').trim();
  if (!base) throw errorDb('PGRST100', 'Conector envios_apps_url sin configurar', 404);

  const res = UrlFetchApp.fetch(base, {
    method: 'post',
    contentType: 'text/plain;charset=utf-8',
    // Operaciones está publicada solo para el dominio: el token OAuth del dueño del gateway (scope drive) le abre la puerta sin cambiar su acceso.
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    payload: JSON.stringify({ token: secreto, usuario: u.email, action: 'portal_' + String(accion), ...paramsScript }),
    muteHttpExceptions: true,
    followRedirects: true,
  });
  let data: Record<string, unknown> | null = null;
  const texto = res.getContentText();
  try { data = JSON.parse(texto); } catch { /* no JSON */ }
  if (!data && /<html/i.test(texto)) throw errorDb('XX000', 'Operaciones respondió una página en vez de datos: revisa que tenga doPost publicado (nueva versión) y que la cuenta del gateway sea del dominio.', 502);
  if (!data) throw errorDb('XX000', 'Respuesta inesperada del origen de datos', 502);
  if (data.exito !== true) throw errorDb('XX000', String(data.mensaje ?? 'El origen de datos devolvió un error').slice(0, 300), 502);
  return data;
}
