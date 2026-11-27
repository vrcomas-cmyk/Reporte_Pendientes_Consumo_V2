// ---------------------------------------------------------------------------
// snapshotLibro.ts · Lee el SNAPSHOT de un libro (procesado una vez por cambio en el gateway, gas/src/snapshots.ts): una sola petición con el libro completo
// comprimido (gzip + base64) en vez de decenas de bloques. Si no hay snapshot, o es de otra versión que la del manifiesto, devuelve null y el llamador
// lee por bloques como siempre (así nunca se usan datos viejos).
// ---------------------------------------------------------------------------
import { fetchWithTimeout } from '@/lib/fetchWithTimeout';

const TIMEOUT_MS = 120_000;

function base64ABytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** gzip (base64) → objeto JSON, con la descompresión nativa del navegador. */
export async function desempacarGz<T>(b64: string): Promise<T> {
  const flujo = new Blob([base64ABytes(b64) as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(flujo).text()) as T;
}

/** Pide el snapshot (`url` ya trae `action=...`). null = no disponible / otra versión / sin soporte en el navegador. Lanza ante un error del servidor. */
export async function leerSnapshot<T>(url: string, versionEsperada: string): Promise<T | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  const res = await fetchWithTimeout(url, { cache: 'no-store' }, TIMEOUT_MS);
  if (!res.ok) throw new Error(`HTTP ${res.status} al leer el snapshot.`);
  const d = (await res.json()) as { ok?: boolean; error?: string; disponible?: boolean; version?: string; gz?: string };
  if (d.ok === false) throw new Error(String(d.error ?? 'Error del gateway al leer el snapshot.'));
  if (!d.disponible || !d.gz || d.version !== versionEsperada) return null;
  return desempacarGz<T>(d.gz);
}
