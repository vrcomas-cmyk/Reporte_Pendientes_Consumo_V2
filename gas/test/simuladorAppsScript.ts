// Simulador mínimo de los servicios de Apps Script que usa el gateway, para probar gas/src en Node (vitest).
// Sheets guarda los valores TAL CUAL (semántica RAW + UNFORMATTED_VALUE): números como números, booleanos como booleanos, texto como texto.
// Utilities devuelve bytes CON SIGNO (-128..127), como Java, para que la firma y el base64 se prueben igual que en el servidor real.
import { createHash, createHmac, randomUUID } from 'node:crypto';

type Celda = unknown;

const aSinSigno = (b: number[]): Buffer => Buffer.from(b.map((x) => x & 0xff));
const aConSigno = (buf: Buffer): number[] => [...buf].map((x) => (x > 127 ? x - 256 : x));
const aBuffer = (v: string | number[]): Buffer => (typeof v === 'string' ? Buffer.from(v, 'utf8') : aSinSigno(v));

export interface Simulador {
  hojas: Record<string, Celda[][]>;
  props: Record<string, string>;
  cache: Map<string, string>;
  tokensGoogle: Record<string, { email: string; aud: string }>;
  globales: Record<string, unknown>;
}

function nombreDeRango(r: string): { hoja: string; fila: number | null } {
  const m = r.match(/^'((?:[^']|'')+)'(?:!A(\d+)(?::ZZ)?)?$/);
  if (!m) throw new Error('Rango no simulado: ' + r);
  return { hoja: m[1].replace(/''/g, "'"), fila: m[2] ? Number(m[2]) : null };
}

export function crearSimulador(): Simulador {
  const sim: Simulador = { hojas: {}, props: {}, cache: new Map(), tokensGoogle: {}, globales: {} };
  const hoja = (n: string) => (sim.hojas[n] ??= []);

  const exigirId = (id: unknown) => {
    if (typeof id !== 'string' || id.startsWith("'") || id !== sim.props.DB_SPREADSHEET_ID) throw new Error('Requested entity was not found. (spreadsheetId: ' + String(id) + ')');
  };
  const Sheets = {
    Spreadsheets: {
      Values: {
        get: (id: string, rango: string) => {
          exigirId(id);
          const { hoja: n } = nombreDeRango(rango);
          const v = hoja(n).map((f) => {
            const copia = f.slice();
            while (copia.length && (copia[copia.length - 1] === '' || copia[copia.length - 1] === undefined)) copia.pop(); // la API recorta vacíos al final
            return copia;
          });
          return { values: v.length ? JSON.parse(JSON.stringify(v)) : undefined };
        },
        // Mismas firmas que el servicio avanzado real: un spreadsheetId que falte se nota (antes pasaba en silencio).
        update: (body: { values: Celda[][] }, id: string, rango: string) => {
          exigirId(id);
          const { hoja: n, fila } = nombreDeRango(rango);
          const h = hoja(n);
          const ini = (fila ?? 1) - 1;
          body.values.forEach((f, i) => { h[ini + i] = JSON.parse(JSON.stringify(f)); });
        },
        clear: (_b: unknown, id: string, rango: string) => {
          exigirId(id);
          const { hoja: n, fila } = nombreDeRango(rango);
          sim.hojas[n] = hoja(n).slice(0, (fila ?? 1) - 1);
        },
        append: (body: { values: Celda[][] }, id: string, rango: string) => {
          exigirId(id);
          const { hoja: n } = nombreDeRango(rango);
          for (const f of body.values) hoja(n).push(JSON.parse(JSON.stringify(f)));
        },
      },
    },
  };

  const cacheSrv = {
    get: (k: string) => sim.cache.get(k) ?? null,
    put: (k: string, v: string) => { if (v.length > 100_000) throw new Error('Argumento demasiado grande'); sim.cache.set(k, v); },
    getAll: (ks: string[]) => Object.fromEntries(ks.filter((k) => sim.cache.has(k)).map((k) => [k, sim.cache.get(k)])),
    putAll: (o: Record<string, string>) => { for (const [k, v] of Object.entries(o)) sim.cache.set(k, v); },
    remove: (k: string) => { sim.cache.delete(k); },
  };

  const propsSrv = {
    getProperty: (k: string) => sim.props[k] ?? null,
    setProperty: (k: string, v: string) => { sim.props[k] = v; },
    deleteProperty: (k: string) => { delete sim.props[k]; },
    getProperties: () => ({ ...sim.props }),
  };

  const blob = (datos: string | number[]) => ({
    getBytes: () => aConSigno(aBuffer(datos)),
    getDataAsString: () => aBuffer(datos).toString('utf8'),
  });

  const Utilities = {
    getUuid: () => randomUUID(),
    newBlob: (d: string | number[]) => blob(d),
    base64EncodeWebSafe: (d: string | number[]) => aBuffer(d).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'),
    base64DecodeWebSafe: (s: string) => aConSigno(Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64')),
    base64Encode: (d: string | number[]) => aBuffer(d).toString('base64'),
    computeHmacSha256Signature: (valor: string | number[], clave: string | number[]) => aConSigno(createHmac('sha256', aBuffer(clave)).update(aBuffer(valor)).digest()),
    computeDigest: (_alg: unknown, valor: string) => aConSigno(createHash('sha256').update(valor, 'utf8').digest()),
    DigestAlgorithm: { SHA_256: 'SHA_256' },
    Charset: { UTF_8: 'UTF_8' },
  };

  const UrlFetchApp = {
    fetch: (url: string) => {
      const m = url.match(/tokeninfo\?access_token=(.*)$/);
      const info = m ? sim.tokensGoogle[decodeURIComponent(m[1])] : undefined;
      return {
        getResponseCode: () => (info ? 200 : 400),
        getContentText: () => JSON.stringify(info ? { aud: info.aud, azp: info.aud, email: info.email, email_verified: 'true' } : { error: 'invalid_token' }),
      };
    },
  };

  sim.globales = {
    Sheets,
    CacheService: { getScriptCache: () => cacheSrv },
    PropertiesService: { getScriptProperties: () => propsSrv },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => undefined }) },
    Utilities,
    UrlFetchApp,
    ContentService: { createTextOutput: (s: string) => ({ setMimeType: () => ({ contenido: s }) }), MimeType: { JSON: 'json' } },
  };
  return sim;
}
