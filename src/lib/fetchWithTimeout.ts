/** Fallo de red contra el proxy de datos (la petición ni siquiera llegó): se reintenta. */
class ErrorRedProxy extends Error {}

/** Esperas entre reintentos de una lectura al proxy de datos cuando Supabase está saturado (502/503/504 o corte de red). Dos reintentos como máximo. */
const ESPERAS_PROXY_MS: readonly number[] = [500, 1500];
const ESTADOS_REINTENTABLES = new Set([502, 503, 504]);

/** Para quien YA reintenta por su cuenta (`withRetries` en la carga de libros): sin reintentos internos, para que no se multipliquen (3 × 3 = hasta 9 llamadas por bloque). */
export const SIN_REINTENTOS_PROXY: readonly number[] = [];

const esperar = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const esAbort = (e: unknown) => e instanceof DOMException && e.name === 'AbortError';

/** Un intento: fetch() con timeout propio, con la sesión del usuario si la URL es del proxy. */
async function intentar(url: string, init: RequestInit, ms: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    // Las llamadas al proxy de datos (gateway de Apps Script) llevan la sesión del usuario EN LA URL (Apps Script no responde el preflight de una cabecera propia).
    const { esUrlProxy, cabecerasProxy, firmarUrlProxy } = await import('@/services/datosProxy');
    const proxy = esUrlProxy(url);
    const headers = proxy ? { ...(init.headers as Record<string, string> | undefined), ...(await cabecerasProxy()) } : init.headers;
    try {
      return await fetch(proxy ? firmarUrlProxy(url) : url, { ...init, ...(headers ? { headers } : {}), signal: controller.signal });
    } catch (e) {
      // Un fallo de red contra el proxy casi siempre es que el gateway no está publicado (o pide iniciar sesión de Google: falta «Cualquier usuario» en el acceso).
      if (proxy && e instanceof TypeError) {
        throw new ErrorRedProxy('No se pudo contactar el gateway de Apps Script. Revisa que esté implementado como aplicación web con acceso «Cualquier usuario» y que VITE_API_URL apunte a su URL /exec. Ver docs/copia-apps-script.md.');
      }
      throw e;
    }
  } finally {
    clearTimeout(timer);
  }
}

/** fetch() con timeout: aborta el request tras `ms` milisegundos para que un
 * endpoint colgado (Apps Script, API de reportes, R2...) no deje la UI
 * esperando para siempre. El aborto lanza un AbortError DOMException, que el
 * llamador debe tratar como un fallo de red normal.
 *
 * Las LECTURAS (GET) al proxy de datos se reintentan hasta 2 veces con espera creciente + algo de azar cuando Supabase responde 502/503/504 (la función
 * `datos` contesta 503 si Auth no está disponible) o la red falla / se agota el tiempo: una caída breve no debe tumbar una carga de decenas de bloques.
 * Un 401 renueva la sesión una vez y reintenta; no se reintenta 403/4xx: son un «no» real. `esperasMs` solo cambia en las pruebas. */
export async function fetchWithTimeout(url: string, init: RequestInit = {}, ms = 15_000, esperasMs: readonly number[] = ESPERAS_PROXY_MS): Promise<Response> {
  const { esUrlProxy } = await import('@/services/datosProxy');
  const reintentable = esUrlProxy(url) && (init.method ?? 'GET').toUpperCase() === 'GET';
  const espera = reintentable ? esperasMs : [];
  let sesionRevisada = false;
  for (let i = 0; ; i++) {
    const quedan = i < espera.length;
    try {
      const res = await intentar(url, init, ms);
      // 401 del proxy: casi siempre el token de acceso venció (o la sesión se perdió). Se renueva UNA vez (compartida entre todas las peticiones en vuelo) y se reintenta con
      // el token nuevo; si el servidor confirma que la sesión ya no vale, se cierra la sesión local y la app pide entrar de nuevo, sin que el usuario borre el caché.
      if (res.status === 401 && reintentable && !sesionRevisada) {
        sesionRevisada = true;
        const { repararSesion } = await import('@/lib/sesion'); // import dinámico: sesion → supabaseClient (evita el ciclo con datosProxy)
        if ((await repararSesion()) === 'ok') { i--; continue; }
      }
      if (quedan && ESTADOS_REINTENTABLES.has(res.status)) {
        await esperar(espera[i] + Math.random() * 300);
        continue;
      }
      return res;
    } catch (e) {
      if (!quedan || !(e instanceof ErrorRedProxy || esAbort(e))) throw e;
      await esperar(espera[i] + Math.random() * 300);
    }
  }
}
