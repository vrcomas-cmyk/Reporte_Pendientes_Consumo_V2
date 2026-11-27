// ---------------------------------------------------------------------------
// enviosService.ts · Cliente de `envios` en el gateway de Apps Script (gas/src/envios.ts): Transmisión, ajustes de caducidad…
// El navegador manda SOLO su sesión: la URL y el token del Apps Script de Envíos viven en el servidor (docs/apps-script-envios.md).
// ---------------------------------------------------------------------------
import { llamarGateway, tokenSesion } from '@/lib/supabaseClient';

const TIMEOUT_MS = 120_000;
const ESPERAS_REINTENTO_MS: readonly number[] = [1000, 3000];
const esperar = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Error de `envios`, con lo que la pantalla necesita para decidir qué mostrar (sin permiso ≠ falla del servicio). */
export class EnviosError extends Error {
  readonly status: number;
  /** 401/403: la sesión expiró o el rol no tiene permiso del módulo. No se reintenta. */
  readonly sinPermiso: boolean;
  constructor(mensaje: string, status: number) {
    super(mensaje);
    this.name = 'EnviosError';
    this.status = status;
    this.sinPermiso = status === 401 || status === 403;
  }
}

/** Mensaje claro para un estado (el servidor ya manda un texto, pero un corte de red no). */
function mensajeDe(status: number, cuerpo: string | null): string {
  if (status === 401) return 'Tu sesión expiró: vuelve a iniciar sesión.';
  if (status === 403) return cuerpo || 'No tienes acceso a esta función.';
  if (status === 404 && cuerpo) return cuerpo;
  if (status === 503) return 'El servidor está saturado o no responde en este momento. Intenta de nuevo en unos minutos.';
  if (status === 0) return cuerpo || 'No se pudo contactar el servicio de Envíos.';
  return cuerpo || `El servicio de Envíos no respondió bien (${status}).`;
}

/** Llama una acción de `envios` y devuelve su respuesta (`datos`). Lanza `EnviosError` si no se pudo. */
export async function llamarEnvios<T>(accion: string, params: Record<string, unknown> = {}): Promise<T> {
  if (!tokenSesion()) throw new EnviosError(mensajeDe(401, null), 401);
  // Gateway ocupado (503) o corte de red: hasta 2 reintentos. Todas las acciones son idempotentes (lecturas, upsert y borrado por clave).
  // Un tiempo agotado (120 s) NO se reintenta, y un 4xx tampoco: es un «no» real.
  for (let i = 0; ; i++) {
    const d = await llamarGateway({ accion: 'fn', nombre: 'envios', token: tokenSesion(), body: { accion, ...params } }, TIMEOUT_MS);
    if (d.ok) return d.data as T;
    const status = Number(d.status ?? 500);
    const reintentable = (status === 503 || (status === 0 && d.code !== 'TIMEOUT')) && i < ESPERAS_REINTENTO_MS.length;
    if (reintentable) { await esperar(ESPERAS_REINTENTO_MS[i]); continue; }
    throw new EnviosError(mensajeDe(status, d.error ? String(d.error) : null), status);
  }
}
