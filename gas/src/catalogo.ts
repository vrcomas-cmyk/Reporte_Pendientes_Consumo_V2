// ---------------------------------------------------------------------------
// catalogo.ts · Catálogo maestro (libro "Sync") e incremento de costos, servidos DENTRO del gateway (antes eran dos Apps Script con su propio /exec).
// Mismo contrato que tenían (docs/apps-script-catalogo.md, docs/apps-script-incremento.md):
//   catálogo:   ?tab=<Pestaña>[&nocache=1] → [{Encabezado: valor}] (getDisplayValues) · ?meta=1 → { modifiedTime: "<fecha Drive>#<md5>" }
//   incremento: ?tab=IncrementoCostos       → [{Encabezado: valor}] (getValues)
// Los IDs de los libros se pueden cambiar con las propiedades CATALOGO_SHEET_ID / INCREMENTO_SHEET_ID.
// ---------------------------------------------------------------------------
import { errorDb } from './esquema';

const CATALOGO_ID = '1AeDp_J7sC3PcM1duP3iXKd-VVtWm7g3d3HiSeoKdFTY';
const INCREMENTO_ID = '1JVaAtyAJj-08GeTC14_dgtDJzvQ3WmTpJSPILjaL0rg';
const CACHE_SEG = 300;
export const TABS_CATALOGO = ['Ejecutivos', 'Materiales', 'InvConsolidado', 'InvDetalle', 'GERENCIA DE MARCA'];

const idDe = (prop: string, porOmision: string) => PropertiesService.getScriptProperties().getProperty(prop) || porOmision;

/** Pestaña del catálogo como JSON (texto) de objetos, con los valores tal como se ven. */
function leerHojaCatalogo(tab: string): string {
  const sh = SpreadsheetApp.openById(idDe('CATALOGO_SHEET_ID', CATALOGO_ID)).getSheetByName(tab);
  if (!sh) throw errorDb('XX000', 'No existe la pestaña ' + tab, 404);
  const valores: string[][] = sh.getDataRange().getDisplayValues();
  if (valores.length < 2) return '[]';
  const heads = valores[0].map((h) => String(h).trim());
  const filas: Record<string, string>[] = [];
  for (let i = 1; i < valores.length; i++) {
    const fila = valores[i];
    if (fila.every((c) => c === '' || c === null)) continue;
    const obj: Record<string, string> = {};
    for (let j = 0; j < heads.length; j++) if (heads[j] !== '') obj[heads[j]] = fila[j];
    filas.push(obj);
  }
  return JSON.stringify(filas);
}

/** Caché troceada (CacheService: ~100 KB por llave). */
function leerConCache(tab: string): string {
  const cache = CacheService.getScriptCache();
  const meta = cache.get('cat_meta_' + tab);
  if (meta) {
    const n = parseInt(meta, 10);
    const llaves: string[] = [];
    for (let i = 0; i < n; i++) llaves.push('cat_' + tab + '_' + i);
    const partes = cache.getAll(llaves);
    let txt = '';
    let ok = true;
    for (const k of llaves) { if (partes[k] == null) { ok = false; break; } txt += partes[k]; }
    if (ok && txt) return txt;
  }
  const json = leerHojaCatalogo(tab);
  try {
    const guardar: Record<string, string> = {};
    let n = 0;
    for (let i = 0; i < json.length; i += 95_000) guardar['cat_' + tab + '_' + n++] = json.slice(i, i + 95_000);
    cache.putAll(guardar, CACHE_SEG);
    cache.put('cat_meta_' + tab, String(n), CACHE_SEG);
  } catch { /* caché llena: solo se pierde la optimización */ }
  return json;
}

function md5(texto: string): string {
  return (Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, texto, Utilities.Charset.UTF_8) as number[])
    .map((b) => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}

/** Filas de una pestaña del catálogo (para los filtros por rol y el mapa de zonas). */
export function pestanaCatalogo(tab: string, nocache = false): Record<string, unknown>[] {
  if (TABS_CATALOGO.indexOf(tab) < 0) throw errorDb('PGRST100', 'Pestaña no permitida: ' + tab, 400);
  return JSON.parse(nocache ? leerHojaCatalogo(tab) : leerConCache(tab));
}

export function atenderCatalogo(params: Record<string, string>): unknown {
  const nocache = params.nocache === '1';
  if (params.meta) {
    const fecha = DriveApp.getFileById(idDe('CATALOGO_SHEET_ID', CATALOGO_ID)).getLastUpdated().toISOString();
    let todo = '';
    for (const tab of TABS_CATALOGO) {
      try { todo += tab + ':' + (nocache ? leerHojaCatalogo(tab) : leerConCache(tab)) + '\n'; } catch { todo += tab + ':ERR\n'; }
    }
    return { modifiedTime: fecha + '#' + md5(todo) };
  }
  const tab = params.tab || '';
  if (TABS_CATALOGO.indexOf(tab) < 0) return { error: 'Pestaña no permitida', tab, permitidas: TABS_CATALOGO };
  return pestanaCatalogo(tab, nocache);
}

/** Incremento de costos: pestaña completa como objetos (getValues, igual que el script original). */
export function atenderIncremento(params: Record<string, string>): unknown {
  const tab = params.tab || 'IncrementoCostos';
  const sheet = SpreadsheetApp.openById(idDe('INCREMENTO_SHEET_ID', INCREMENTO_ID)).getSheetByName(tab);
  if (!sheet) return { error: 'No existe la pestaña "' + tab + '"' };
  const values: unknown[][] = sheet.getDataRange().getValues();
  if (values.length < 2) return [];
  const headers = values[0].map((h) => String(h).trim());
  const out: Record<string, unknown>[] = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    if (row.every((v) => v === '' || v === null)) continue;
    const obj: Record<string, unknown> = {};
    headers.forEach((h, j) => { obj[h] = row[j]; });
    out.push(obj);
  }
  return out;
}
