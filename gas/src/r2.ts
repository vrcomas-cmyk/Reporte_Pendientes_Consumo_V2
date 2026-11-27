// ---------------------------------------------------------------------------
// r2.ts · URLs prefirmadas de Cloudflare R2 (antes la Edge Function `r2-presign`). Firma AWS SigV4 por query string, calculada aquí (sin SDK).
// El cliente nunca ve las llaves: pide la URL y sube / baja directo a R2.
//
// Propiedades: R2_ENDPOINT (https://<cuenta>.r2.cloudflarestorage.com), R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, R2_MAX_UPLOAD_BYTES,
// SNAPSHOT_UPLOAD_SECRET. Diferencia: Apps Script no expone las cabeceras HTTP, así que el secreto de `snapshot-upload` viaja en el cuerpo (`secreto`).
// ---------------------------------------------------------------------------
import { errorDb } from './esquema';
import { leerTodo } from './db';

const SNAPSHOT_PREFIX = 'snapshots/';
const EXPIRA_SEG = 300;

const prop = (k: string): string => {
  const v = PropertiesService.getScriptProperties().getProperty(k);
  if (!v) throw errorDb('XX000', 'Falta configurar la propiedad ' + k + ' del gateway', 500);
  return v;
};

const bytes = (s: string): number[] => Utilities.newBlob(s).getBytes();
const hex = (b: number[]): string => b.map((x) => ('0' + (x & 0xff).toString(16)).slice(-2)).join('');
const sha256Hex = (s: string): string => hex(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8));
const hmac = (clave: number[], s: string): number[] => Utilities.computeHmacSha256Signature(bytes(s), clave);
/** Codificación RFC 3986 que exige SigV4 (encodeURIComponent deja sin codificar !'()*). */
const enc = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

/** URL prefirmada (GET o PUT) para `key` en el bucket. Firma solo `host`: el navegador puede mandar Content-Type sin invalidarla. */
export function urlPrefirmada(metodo: 'GET' | 'PUT', key: string): string {
  const endpoint = prop('R2_ENDPOINT').replace(/\/+$/, '');
  const host = endpoint.replace(/^https?:\/\//, '');
  const bucket = prop('R2_BUCKET');
  const ahora = new Date();
  const amzDate = ahora.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const fecha = amzDate.slice(0, 8);
  const alcance = fecha + '/auto/s3/aws4_request';
  const ruta = '/' + enc(bucket) + '/' + key.split('/').map(enc).join('/');
  const params: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', prop('R2_ACCESS_KEY_ID') + '/' + alcance],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(EXPIRA_SEG)],
    ['X-Amz-SignedHeaders', 'host'],
  ];
  const consulta = params.map(([k, v]) => enc(k) + '=' + enc(v)).sort().join('&');
  const canonica = [metodo, ruta, consulta, 'host:' + host + '\n', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const aFirmar = ['AWS4-HMAC-SHA256', amzDate, alcance, sha256Hex(canonica)].join('\n');
  let k = hmac(bytes('AWS4' + prop('R2_SECRET_ACCESS_KEY')), fecha);
  k = hmac(k, 'auto');
  k = hmac(k, 's3');
  k = hmac(k, 'aws4_request');
  const firma = hex(hmac(k, aFirmar));
  return endpoint + ruta + '?' + consulta + '&X-Amz-Signature=' + firma;
}

type Cuerpo = { mode?: string; fileName?: string; contentType?: string; size?: number; key?: string; secreto?: string };

/** `snapshot-upload` sin sesión (solo con el secreto compartido); el resto exige un usuario invitado (`email`). */
export function atenderR2(body: Cuerpo, email: string | null): unknown {
  const key = String(body.key ?? '');
  if (body.mode === 'snapshot-upload') {
    const secreto = PropertiesService.getScriptProperties().getProperty('SNAPSHOT_UPLOAD_SECRET');
    if (!secreto || body.secreto !== secreto) throw errorDb('invalid_jwt', 'No autorizado', 401);
    if (!key.startsWith(SNAPSHOT_PREFIX)) throw errorDb('PGRST100', 'Key inválida', 400);
    return { url: urlPrefirmada('PUT', key) };
  }
  if (!email) throw errorDb('invalid_jwt', 'No autorizado', 401);

  if (body.mode === 'snapshot-download') {
    if (!key.startsWith(SNAPSHOT_PREFIX)) throw errorDb('42501', 'Key fuera de snapshots/', 403);
    return { url: urlPrefirmada('GET', key) };
  }
  if (body.mode === 'upload') {
    const max = Number(PropertiesService.getScriptProperties().getProperty('R2_MAX_UPLOAD_BYTES') || 100 * 1024 * 1024);
    if (body.size && body.size > max) throw errorDb('PGRST100', 'Archivo demasiado grande', 413);
    const seguro = String(body.fileName ?? 'archivo').replace(/[^\w.\-]+/g, '_').slice(0, 100);
    const nueva = email + '/' + Date.now() + '-' + seguro;
    return { url: urlPrefirmada('PUT', nueva), key: nueva };
  }
  if (body.mode === 'download') {
    // Propio prefijo, o un archivo de SU historial (los importados de Supabase conservan el prefijo con el id viejo del usuario).
    const propio = key.startsWith(email + '/') || leerTodo('degasa_history').some((h) => h.r2_key === key && String(h.user_id).toLowerCase() === email);
    if (!propio) throw errorDb('42501', 'No autorizado para este archivo', 403);
    return { url: urlPrefirmada('GET', key) };
  }
  throw errorDb('PGRST100', 'mode inválido', 400);
}
