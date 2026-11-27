// ---------------------------------------------------------------------------
// datosProxy.ts · El navegador no llama a los Apps Script de datos: pide al GATEWAY (gas/src/datos.ts) `<exec>/datos/<conector>?...`, que valida la
// sesión, lee el origen (los libros de Seg. de pedidos y facturación los lee él mismo) y recorta la respuesta según el rol (docs/acceso-por-roles.md).
//
// Diferencia con Supabase: Apps Script no responde el preflight CORS, así que la sesión viaja en la URL (`token=`) y no en una cabecera.
// ---------------------------------------------------------------------------
import { API_URL, tokenSesion } from '@/lib/supabaseClient';

/** ¿Los datos pasan por el proxy? En la copia con Apps Script, siempre. */
export const datosProxyActivo = (): boolean => true;

export const DATOS_PROXY_BASE = `${API_URL}/datos`;

/** URL del proxy para un conector (misma forma que la del Apps Script: se le agregan los parámetros con `?`). */
export const urlProxy = (conector: string): string => `${DATOS_PROXY_BASE}/${conector}`;

export const esUrlProxy = (url: string): boolean => url.startsWith(`${DATOS_PROXY_BASE}/`);

/** La sesión no va en cabeceras (ver arriba): no hay cabeceras extra. Se conserva por compatibilidad con los llamadores. */
export async function cabecerasProxy(): Promise<Record<string, string>> {
  return {};
}

/** URL real para el navegador: `<exec>/datos/<conector>?a=1` → `<exec>?ruta=datos/<conector>&a=1&token=…`.
 * Apps Script NO manda cabeceras CORS cuando la URL lleva una ruta extra después de /exec (el navegador la bloquea: «Failed to fetch»),
 * así que la ruta viaja como parámetro. Dentro de la app se conserva la forma con ruta: así los llamadores siguen agregando `?…` igual que antes.
 * Lanza si no hay sesión. */
export function firmarUrlProxy(url: string): string {
  const token = tokenSesion();
  if (!token) throw new Error('Tu sesión expiró: vuelve a iniciar sesión para cargar los datos.');
  const [ruta, query = ''] = url.slice(API_URL.length + 1).split(/\?(.*)/s);
  const params = new URLSearchParams(query);
  params.set('ruta', ruta);
  params.set('token', token);
  return `${API_URL}?${params.toString()}`;
}
