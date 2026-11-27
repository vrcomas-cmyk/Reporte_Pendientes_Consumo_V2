// ---------------------------------------------------------------------------
// auth.ts · Inicio de sesión con Google SIN Supabase Auth.
//
//  1. El navegador abre la ventana de Google (Google Identity Services, scope `openid email profile`) y recibe un access token.
//  2. `login`: el gateway valida ese token con Google (tokeninfo): que sea para NUESTRO Client ID (aud/azp), que el correo esté verificado y que esté
//     en `degasa_allowed_users`. Si todo cuadra emite una sesión propia: `base64url(json).firma` con HMAC-SHA256 y la propiedad SESSION_SECRET.
//  3. Cada petición trae esa sesión; se valida la firma y la vigencia sin red, y la invitación se revisa contra la tabla (caché 60 s: quitar a alguien
//     de la lista se nota en un minuto como máximo, igual que antes con la función `datos`).
// ---------------------------------------------------------------------------
import { errorDb } from './esquema';
import { leerTodo, type Contexto, type Fila } from './db';

const VIGENCIA_SESION_MS = 7 * 24 * 3600_000;
const CACHE_USUARIO_SEG = 60;

const props = () => PropertiesService.getScriptProperties();

function b64url(bytes: number[] | string): string {
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
}
function desdeB64url(s: string): string {
  const relleno = s + '==='.slice((s.length + 3) % 4);
  return Utilities.newBlob(Utilities.base64DecodeWebSafe(relleno)).getDataAsString();
}

function secreto(): string {
  const s = props().getProperty('SESSION_SECRET');
  if (!s) throw errorDb('XX000', 'Falta la propiedad SESSION_SECRET: ejecuta `configurar()` en el editor de Apps Script.', 500);
  return s;
}

function firmar(texto: string): string {
  return b64url(Utilities.computeHmacSha256Signature(texto, secreto()));
}

/** Comparación en tiempo constante (no revela cuántos caracteres coinciden). */
function igualSeguro(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export function emitirSesion(email: string): { token: string; expira: number } {
  const expira = Date.now() + VIGENCIA_SESION_MS;
  const cuerpo = b64url(JSON.stringify({ e: email, x: expira }));
  return { token: cuerpo + '.' + firmar(cuerpo), expira };
}

/** Correo de una sesión válida, o lanza 401. */
export function correoDeSesion(token: unknown): string {
  const t = String(token ?? '');
  const [cuerpo, firma] = t.split('.');
  if (!cuerpo || !firma || !igualSeguro(firma, firmar(cuerpo))) throw errorDb('invalid_jwt', 'Sesión inválida: vuelve a iniciar sesión.', 401);
  let datos: { e?: string; x?: number };
  try { datos = JSON.parse(desdeB64url(cuerpo)); } catch { throw errorDb('invalid_jwt', 'Sesión inválida: vuelve a iniciar sesión.', 401); }
  if (!datos.e || !datos.x || datos.x < Date.now()) throw errorDb('session_expired', 'Tu sesión expiró: vuelve a iniciar sesión.', 401);
  return String(datos.e).toLowerCase();
}

/** Valida el access token de Google y devuelve el correo verificado. */
function correoDeGoogle(accessToken: string): string {
  const clientId = props().getProperty('GOOGLE_CLIENT_ID');
  if (!clientId) throw errorDb('XX000', 'Falta la propiedad GOOGLE_CLIENT_ID del gateway.', 500);
  const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(accessToken), { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw errorDb('invalid_grant', 'Google no validó el inicio de sesión. Intenta de nuevo.', 401);
  const info = JSON.parse(res.getContentText());
  if (info.aud !== clientId && info.azp !== clientId) throw errorDb('invalid_grant', 'El inicio de sesión no es de esta aplicación.', 401);
  if (!info.email || String(info.email_verified) !== 'true') throw errorDb('invalid_grant', 'Tu cuenta de Google no tiene un correo verificado.', 401);
  return String(info.email).toLowerCase();
}

export interface FilaUsuario { email: string; role_id: string | null; zonas_manual: unknown; datos_override: Record<string, unknown> | null; rol: Fila | null }

/** Fila de invitado + rol, con caché corta. null = no invitado. */
export function usuarioInvitado(email: string, fresco = false): FilaUsuario | null {
  const cache = CacheService.getScriptCache();
  const clave = 'usr:' + email;
  if (!fresco) {
    const g = cache.get(clave);
    if (g) return g === '-' ? null : JSON.parse(g);
  }
  const fila = leerTodo('degasa_allowed_users').find((u) => String(u.email).toLowerCase() === email) ?? null;
  let res: FilaUsuario | null = null;
  if (fila) {
    const rol = fila.role_id ? leerTodo('degasa_roles').find((r) => String(r.id) === String(fila.role_id)) ?? null : null;
    res = { email, role_id: (fila.role_id as string) ?? null, zonas_manual: fila.zonas_manual, datos_override: (fila.datos_override as Record<string, unknown>) ?? null, rol };
  }
  cache.put(clave, res ? JSON.stringify(res) : '-', CACHE_USUARIO_SEG);
  return res;
}

/** Igual que `degasa_ver_costo()`: sin rol o admin → sí; si no, excepción del usuario y luego el rol. */
function verCostoDe(u: FilaUsuario): boolean {
  if (!u.rol || u.rol.is_admin) return true;
  const o = u.datos_override;
  if (o && Object.prototype.hasOwnProperty.call(o, 'verCosto')) return !!o.verCosto;
  return u.rol.ver_costo === null || u.rol.ver_costo === undefined ? true : !!u.rol.ver_costo;
}

export function contextoDe(u: FilaUsuario): Contexto {
  return { email: u.email, userId: u.email, esAdmin: !!(u.rol && u.rol.is_admin), verCosto: verCostoDe(u) };
}

/** Sesión → usuario invitado (o lanza 401/403). */
export function autenticar(token: unknown): FilaUsuario {
  const email = correoDeSesion(token);
  const u = usuarioInvitado(email);
  if (!u) throw errorDb('not_allowed', 'Tu cuenta no está invitada a esta aplicación.', 403);
  return u;
}

/** `login`: access token de Google → sesión propia. Un correo no invitado recibe 403 (la app muestra «no autorizado»). */
export function login(accessToken: unknown): { token: string; expira: number; email: string } {
  if (!accessToken || typeof accessToken !== 'string') throw errorDb('invalid_grant', 'Falta el token de Google.', 400);
  const email = correoDeGoogle(accessToken);
  if (!usuarioInvitado(email, true)) throw errorDb('not_allowed', 'Tu cuenta (' + email + ') no está invitada a esta aplicación.', 403);
  return { ...emitirSesion(email), email };
}
