// ---------------------------------------------------------------------------
// supabaseClient.ts · Cliente COMPATIBLE con el subconjunto de supabase-js que usa la app, pero contra el gateway de Apps Script (gas/), no contra Supabase.
//
// Por qué así: los repositorios y servicios (permisos, precios, oportunidades, ofertas, traslados, historial, logs…) quedan IGUALES. Cada consulta
// `supabase.from(t).select().eq()…` se serializa y la ejecuta el gateway (gas/src/db.ts) con las mismas reglas que tenía RLS.
//
// Transporte: POST con cuerpo de texto (text/plain → sin preflight CORS, que Apps Script no responde). La sesión viaja en el cuerpo, no en cabeceras.
// Inicio de sesión: Google Identity Services (ventana de Google) → access token → el gateway lo valida y emite su propia sesión (7 días).
// ---------------------------------------------------------------------------

export const API_URL = ((import.meta.env.VITE_API_URL as string | undefined) ?? '').replace(/\/+$/, '');
const GOOGLE_CLIENT_ID = (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined) ?? '';

const SIN_API = 'Falta VITE_API_URL (URL /exec del gateway de Apps Script) en .env.local';

const TIMEOUT_MS = 60_000;
const CLAVE_SESION = 'degasa_gas_session_v1';

// ---- Tipos (la forma que la app esperaba de supabase-js) -----------------------------------------------------------------------

export interface User { id: string; email: string }
export interface Session { access_token: string; expires_at: number; user: User }
export interface ErrorApi { message: string; code: string; status: number; details: null; hint: null }
export interface Respuesta<T = any> { data: T; error: ErrorApi | null; status: number; count: null }
type Evento = 'INITIAL_SESSION' | 'SIGNED_IN' | 'SIGNED_OUT' | 'TOKEN_REFRESHED';

const err = (message: string, status = 0, code = 'FETCH_ERROR'): ErrorApi => ({ message, code, status, details: null, hint: null });

// ---- Sesión ------------------------------------------------------------------------------------------------------------------------

function leerSesion(): Session | null {
  try {
    const raw = localStorage.getItem(CLAVE_SESION);
    if (!raw) return null;
    const s = JSON.parse(raw) as Session;
    return s.expires_at * 1000 > Date.now() ? s : null;
  } catch { return null; }
}
function guardarSesion(s: Session | null): void {
  try {
    if (s) localStorage.setItem(CLAVE_SESION, JSON.stringify(s));
    else localStorage.removeItem(CLAVE_SESION);
  } catch { /* storage bloqueado */ }
}

const oyentes = new Set<(e: Evento, s: Session | null) => void>();
function emitir(e: Evento, s: Session | null): void {
  for (const f of oyentes) { try { f(e, s); } catch { /* un oyente roto no detiene a los demás */ } }
}

/** Token de la sesión local ('' si no hay). Lo usan las URLs del proxy de datos. */
export const tokenSesion = (): string => leerSesion()?.access_token ?? '';

// ---- Transporte --------------------------------------------------------------------------------------------------------------------

/** Llama al gateway. Nunca lanza: los fallos vuelven como `{ ok: false, status, error }` (status 0 = red / tiempo agotado). */
export async function llamarGateway(payload: Record<string, unknown>, ms = TIMEOUT_MS): Promise<Record<string, any>> {
  if (!API_URL) return { ok: false, status: 500, code: 'config', error: SIN_API };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const res = await fetch(API_URL, { method: 'POST', body: JSON.stringify(payload), signal: controller.signal, redirect: 'follow' });
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') return { ok: false, status: res.status || 502, code: 'XX000', error: 'El gateway no respondió JSON (¿publicaste una nueva versión del Apps Script?).' };
    // Sesión inválida / vencida confirmada por el servidor: se cierra la local y la app pide entrar de nuevo.
    if (data.ok === false && data.status === 401 && payload.accion !== 'login') avisarSesionRechazada();
    return data;
  } catch (e) {
    const abortado = e instanceof DOMException && e.name === 'AbortError';
    return { ok: false, status: 0, code: abortado ? 'TIMEOUT' : 'FETCH_ERROR', error: abortado ? 'El gateway tardó demasiado en responder.' : 'No se pudo contactar el gateway de Apps Script.' };
  } finally {
    clearTimeout(timer);
  }
}

/** El servidor rechazó la sesión: se borra la local y se avisa (la app vuelve a la pantalla de inicio de sesión). */
export function avisarSesionRechazada(): void {
  if (!leerSesion()) return;
  guardarSesion(null);
  emitir('SIGNED_OUT', null);
}

const comoError = (d: Record<string, any>): ErrorApi => err(String(d.error ?? 'Error desconocido'), Number(d.status ?? 500), String(d.code ?? 'XX000'));

// ---- Constructor de consultas (subconjunto de PostgREST) ----------------------------------------------------------------------

type Op = 'select' | 'insert' | 'upsert' | 'update' | 'delete';

class Consulta<T = any[]> implements PromiseLike<Respuesta<T>> {
  private q: Record<string, any>;
  constructor(tabla: string) { this.q = { tabla, op: 'select' as Op, filtros: [], or: [], orden: [] }; }

  select(columnas = '*', _opts?: unknown): this {
    if (this.q.op === 'select') this.q.columnas = columnas;
    else this.q.retorno = columnas; // `.insert(...).select('id')`
    return this;
  }
  insert(valores: unknown, _opts?: unknown): this { this.q.op = 'insert'; this.q.valores = valores; return this; }
  upsert(valores: unknown, opts: { onConflict?: string; ignoreDuplicates?: boolean } = {}): this {
    this.q.op = 'upsert'; this.q.valores = valores; this.q.onConflict = opts.onConflict; this.q.ignoreDuplicates = !!opts.ignoreDuplicates; return this;
  }
  update(valores: unknown): this { this.q.op = 'update'; this.q.valores = valores; return this; }
  delete(): this { this.q.op = 'delete'; return this; }

  private f(col: string, op: string, val: unknown): this { this.q.filtros.push({ col, op, val }); return this; }
  eq(c: string, v: unknown) { return this.f(c, 'eq', v); }
  neq(c: string, v: unknown) { return this.f(c, 'neq', v); }
  gt(c: string, v: unknown) { return this.f(c, 'gt', v); }
  gte(c: string, v: unknown) { return this.f(c, 'gte', v); }
  lt(c: string, v: unknown) { return this.f(c, 'lt', v); }
  lte(c: string, v: unknown) { return this.f(c, 'lte', v); }
  like(c: string, v: string) { return this.f(c, 'like', v); }
  ilike(c: string, v: string) { return this.f(c, 'ilike', v); }
  is(c: string, v: unknown) { return this.f(c, 'is', v); }
  in(c: string, v: readonly unknown[]) { return this.f(c, 'in', [...v]); }
  contains(c: string, v: unknown) { return this.f(c, 'contains', v); }
  match(obj: Record<string, unknown>) { for (const [k, v] of Object.entries(obj)) this.f(k, 'eq', v); return this; }
  or(expr: string) { this.q.or.push(expr); return this; }
  order(col: string, opts: { ascending?: boolean; nullsFirst?: boolean } = {}) { this.q.orden.push({ col, asc: opts.ascending !== false, nullsFirst: opts.nullsFirst }); return this; }
  limit(n: number) { this.q.limite = n; return this; }
  range(desde: number, hasta: number) { this.q.desde = desde; this.q.hasta = hasta; return this; }
  single() { this.q.unico = 'single'; return this as unknown as Consulta<any>; }
  maybeSingle() { this.q.unico = 'maybe'; return this as unknown as Consulta<any>; }
  abortSignal(_s: AbortSignal) { return this; }
  returns<U>() { return this as unknown as Consulta<U>; }

  private async ejecutar(): Promise<Respuesta<T>> {
    const d = await llamarGateway({ accion: 'db', token: tokenSesion(), consulta: this.q });
    if (d.ok) return { data: (d.data ?? null) as T, error: null, status: 200, count: null };
    return { data: null as T, error: comoError(d), status: Number(d.status ?? 500), count: null };
  }
  then<A = Respuesta<T>, B = never>(ok?: ((v: Respuesta<T>) => A | PromiseLike<A>) | null, mal?: ((e: unknown) => B | PromiseLike<B>) | null): PromiseLike<A | B> {
    return this.ejecutar().then(ok, mal);
  }
}

class LlamadaRpc implements PromiseLike<Respuesta<any[]>> {
  private limite: number | undefined;
  private fn: string;
  constructor(fn: string) { this.fn = fn; }
  limit(n: number) { this.limite = n; return this; }
  then<A = Respuesta<any[]>, B = never>(ok?: ((v: Respuesta<any[]>) => A | PromiseLike<A>) | null, mal?: ((e: unknown) => B | PromiseLike<B>) | null): PromiseLike<A | B> {
    return llamarGateway({ accion: 'rpc', token: tokenSesion(), fn: this.fn, limite: this.limite })
      .then((d): Respuesta<any[]> => (d.ok ? { data: d.data, error: null, status: 200, count: null } : { data: null as unknown as any[], error: comoError(d), status: Number(d.status ?? 500), count: null }))
      .then(ok, mal);
  }
}

// ---- Google Identity Services ------------------------------------------------------------------------------------------------

let gisCargado: Promise<void> | null = null;
function cargarGis(): Promise<void> {
  gisCargado ??= new Promise<void>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { gisCargado = null; reject(new Error('No se pudo cargar el inicio de sesión de Google.')); };
    document.head.appendChild(s);
  });
  return gisCargado;
}

interface GisTokenResponse { access_token?: string; error?: string; error_description?: string }
interface GisCliente { requestAccessToken(o?: Record<string, unknown>): void }
declare global {
  interface Window { google?: { accounts: { oauth2: { initTokenClient(cfg: Record<string, unknown>): GisCliente } } } }
}

/** Ventana de Google → access token → sesión del gateway. Un correo no invitado vuelve con `?error=access_denied` (la app muestra «no autorizado»). */
async function iniciarConGoogle(): Promise<{ data: unknown; error: ErrorApi | null }> {
  if (!GOOGLE_CLIENT_ID) return { data: null, error: err('Falta VITE_GOOGLE_CLIENT_ID.', 500, 'config') };
  await cargarGis();
  const respuesta = await new Promise<GisTokenResponse>((resolve) => {
    let terminado = false;
    let espera: ReturnType<typeof setTimeout> | undefined;
    const terminar = (r: GisTokenResponse) => {
      if (terminado) return;
      terminado = true;
      clearTimeout(espera);
      window.removeEventListener('focus', alVolver);
      resolve(r);
    };
    // «popup_closed» NO es confiable: la ventana de Google usa Cross-Origin-Opener-Policy y su script no puede leer `window.closed`
    // (el aviso «COOP would block the window.closed call»), así que a veces lo reporta aunque la ventana siga abierta y el token llegue después.
    // Por eso no se da por cancelado al instante: se sigue esperando el token y solo se cancela si el usuario vuelve a la app y no llega en unos segundos.
    function alVolver() {
      clearTimeout(espera);
      espera = setTimeout(() => terminar({ error: 'popup_closed', error_description: 'Se cerró la ventana de Google antes de terminar. Vuelve a intentarlo.' }), 5_000);
    }
    const cliente = window.google!.accounts.oauth2.initTokenClient({
      client_id: GOOGLE_CLIENT_ID,
      scope: 'openid email profile',
      callback: (r: GisTokenResponse) => terminar(r),
      error_callback: (e: { type?: string; message?: string }) => {
        console.info('[login] Google:', e.type ?? 'error', e.message ?? '');
        if (e.type === 'popup_closed') {
          window.addEventListener('focus', alVolver);
          espera = setTimeout(() => terminar({ error: 'popup_closed', error_description: 'No llegó la respuesta de Google. Vuelve a intentarlo.' }), 120_000);
          return;
        }
        const texto = e.type === 'popup_failed_to_open'
          ? 'El navegador bloqueó la ventana de Google: permite las ventanas emergentes para este sitio y vuelve a intentarlo.'
          : e.message ?? e.type ?? 'No se pudo iniciar sesión con Google.';
        terminar({ error: e.type ?? 'popup', error_description: texto });
      },
    });
    cliente.requestAccessToken({ prompt: 'select_account' });
  });
  if (!respuesta.access_token) return { data: null, error: err(respuesta.error_description ?? respuesta.error ?? 'Inicio de sesión cancelado.', 401, 'invalid_grant') };
  const d = await llamarGateway({ accion: 'login', googleToken: respuesta.access_token });
  if (!d.ok) {
    if (d.status === 403) {
      const q = new URLSearchParams({ error: 'access_denied', error_description: String(d.error ?? '') });
      window.location.assign(`${window.location.pathname}?${q.toString()}`);
    }
    return { data: null, error: comoError(d) };
  }
  const s: Session = { access_token: String(d.token), expires_at: Math.floor(Number(d.expira) / 1000), user: { id: String(d.email), email: String(d.email) } };
  guardarSesion(s);
  emitir('SIGNED_IN', s);
  return { data: { session: s }, error: null };
}

// ---- API pública ---------------------------------------------------------------------------------------------------------------

export const supabase = {
  from: <T = any[]>(tabla: string) => new Consulta<T>(tabla),
  rpc: (fn: string, _args?: Record<string, unknown>) => new LlamadaRpc(fn),
  functions: {
    async invoke<T = any>(nombre: string, opts: { body?: unknown } = {}): Promise<{ data: T | null; error: ErrorApi | null }> {
      const d = await llamarGateway({ accion: 'fn', token: tokenSesion(), nombre, body: opts.body ?? {} }, 150_000);
      return d.ok ? { data: d.data as T, error: null } : { data: null, error: comoError(d) };
    },
  },
  auth: {
    async getSession(): Promise<{ data: { session: Session | null }; error: null }> {
      return { data: { session: leerSesion() }, error: null };
    },
    async getUser(): Promise<{ data: { user: User | null }; error: ErrorApi | null }> {
      const s = leerSesion();
      if (!s) return { data: { user: null }, error: err('Auth session missing!', 401, 'session_not_found') };
      const d = await llamarGateway({ accion: 'sesion', token: s.access_token });
      return d.ok ? { data: { user: s.user }, error: null } : { data: { user: null }, error: comoError(d) };
    },
    onAuthStateChange(cb: (e: Evento, s: Session | null) => void) {
      oyentes.add(cb);
      setTimeout(() => cb('INITIAL_SESSION', leerSesion()), 0);
      return { data: { subscription: { unsubscribe: () => { oyentes.delete(cb); } } } };
    },
    signInWithOAuth(_opts?: unknown) { return iniciarConGoogle(); },
    async signOut(_opts?: { scope?: string }): Promise<{ error: null }> {
      guardarSesion(null);
      emitir('SIGNED_OUT', null);
      return { error: null };
    },
    /** La sesión del gateway no se «renueva»: se comprueba. Vigente → ok; rechazada por el servidor → error 401 (la app pide entrar de nuevo). */
    async refreshSession(): Promise<{ data: { session: Session | null }; error: ErrorApi | null }> {
      const s = leerSesion();
      if (!s) return { data: { session: null }, error: err('Auth session missing!', 401, 'session_not_found') };
      const d = await llamarGateway({ accion: 'sesion', token: s.access_token });
      if (d.ok) return { data: { session: s }, error: null };
      return { data: { session: null }, error: comoError(d) };
    },
  },
};
