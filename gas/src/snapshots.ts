// ---------------------------------------------------------------------------
// snapshots.ts · Libros que cambian varias veces al día (Seg. pedidos, disponibilidad, condición y el último libro de facturación), procesados UNA vez por
// cambio y guardados comprimidos (gzip) en la carpeta `_cache_json` de Drive. Cada navegador los baja de una sola vez en lugar de pedir decenas de bloques
// que el servidor procesaba de nuevo para cada usuario.
//
// · `revisarSnapshots()` (trigger de tiempo, cada minuto): si un libro cambió y lleva ≥ 60 s sin cambiar (un pegado grande termina), regenera su snapshot.
// · Inmediatez: el snapshot lleva la versión (`ultimaModificacion`) con la que se generó. Si el libro cambió después, el cliente lo nota (no coincide con el
//   manifiesto) y lee por bloques como antes: nunca se sirven datos viejos como si fueran nuevos.
// ---------------------------------------------------------------------------
import { leerTodo } from './db';
import {
  _carpetaFac, _hojasPermitidas, _infoLibroFacturacion, _leerVisible, _filaVacia, FAC_COLUMNAS, LIBROS_RELACION, obtenerManifiestoFacturacion, procesarFacturacion,
} from './libros';

/** Libros de relación con snapshot. Comodato se lee poco: queda por bloques. */
export const LIBROS_CON_SNAPSHOT = ['pedidos', 'disponibilidad', 'condicion'];
const ESPERA_ESTABLE_MS = 60_000;
const CARPETA_CACHE = '_cache_json';
const PROP_EN_CURSO = 'snap_en_curso';
const BLOQUE_LECTURA = 20_000;

const props = () => PropertiesService.getScriptProperties();

export interface MetaSnapshot { version: string; fileId: string; archivo: string; generadoEn: string; bytes: number }

function carpetaCache(): any {
  const id = props().getProperty('SNAPSHOT_FOLDER_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch { /* se recrea */ } }
  const it = DriveApp.getRootFolder().getFoldersByName(CARPETA_CACHE);
  const carpeta = it.hasNext() ? it.next() : DriveApp.createFolder(CARPETA_CACHE);
  props().setProperty('SNAPSHOT_FOLDER_ID', carpeta.getId());
  return carpeta;
}

export function metaSnapshot(clave: string): MetaSnapshot | null {
  const g = props().getProperty('snap_' + clave);
  return g ? JSON.parse(g) : null;
}

/** Guarda el contenido comprimido (reemplaza el archivo anterior de esa clave) y registra su versión. */
function guardar(clave: string, version: string, fileId: string, contenido: unknown): MetaSnapshot {
  const blob = Utilities.gzip(Utilities.newBlob(JSON.stringify(contenido), 'application/json'), clave + '.json.gz');
  const carpeta = carpetaCache();
  const previo = metaSnapshot(clave);
  const archivo = carpeta.createFile(blob);
  if (previo) { try { DriveApp.getFileById(previo.archivo).setTrashed(true); } catch { /* ya no existe */ } }
  const meta: MetaSnapshot = { version, fileId, archivo: archivo.getId(), generadoEn: new Date().toISOString(), bytes: blob.getBytes().length };
  props().setProperty('snap_' + clave, JSON.stringify(meta));
  return meta;
}

/** Bytes gzip del snapshot vigente (o null). */
export function leerSnapshotGz(clave: string): { meta: MetaSnapshot; bytes: number[] } | null {
  const meta = metaSnapshot(clave);
  if (!meta) return null;
  try { return { meta, bytes: DriveApp.getFileById(meta.archivo).getBlob().getBytes() }; } catch { return null; }
}

// ---- Generación --------------------------------------------------------------------------------------------------------------------

/** Libro de relación completo: todas sus pestañas permitidas, como las entrega `hoja` (texto tal como se ve, sin filas vacías). */
export function generarSnapshotRelacion(clave: string, version: string): MetaSnapshot {
  const def = (LIBROS_RELACION as any)[clave];
  const ss = SpreadsheetApp.openById(def.id);
  const hojas = _hojasPermitidas(ss, def).map((h: any) => {
    const totalRows = Math.max(h.getLastRow() - 1, 0);
    const cols = Math.max(h.getLastColumn(), 1);
    const columnas = _leerVisible(def.id, h.getName(), 1, 1, cols)[0];
    // En bloques: una sola lectura de 100k+ filas puede exceder el tamaño de respuesta de la Sheets API.
    const rows: unknown[][] = [];
    for (let ini = 0; ini < totalRows; ini += BLOQUE_LECTURA) {
      const bloque = _leerVisible(def.id, h.getName(), ini + 2, Math.min(BLOQUE_LECTURA, totalRows - ini), cols);
      for (const f of bloque) if (!_filaVacia(f)) rows.push(f);
    }
    return { hoja: h.getName(), columnas, rows };
  });
  return guardar(clave, version, def.id, { libro: clave, nombreLibro: ss.getName(), ultimaModificacion: version, hojas });
}

/** Carpeta de facturación configurada por un admin (conector `fac_carpeta_id`), igual que hacía la función `datos`. */
export function carpetaFacturacion(): string {
  const fila = leerTodo('degasa_connectors').find((c) => c.key === 'fac_carpeta_id');
  const v = String(fila?.value ?? '').trim();
  const m = v.match(/\/folders\/([A-Za-z0-9_-]{15,100})/) || v.match(/^([A-Za-z0-9_-]{15,100})$/);
  return _carpetaFac({ carpeta: m ? m[1] : '' });
}

/** Último libro trimestral de la carpeta de facturación (mayor `orden`). */
export function ultimoLibroFacturacion(): { id: string; nombre: string; ultimaModificacion: string } | null {
  const libros = (obtenerManifiestoFacturacion(carpetaFacturacion()).libros || []) as { id: string; nombre: string; orden: number; ultimaModificacion: string }[];
  if (!libros.length) return null;
  return libros.reduce((a, b) => (b.orden > a.orden ? b : a));
}

/** Libro de facturación completo procesado de una vez (mismas columnas y agregación que `fac_chunk`). */
export function generarSnapshotFacturacion(fileId: string, version: string): MetaSnapshot {
  const info = _infoLibroFacturacion(fileId, new Date(version).getTime());
  // Por bloques, y se concatenan: es exactamente lo que el cliente recibía al unir los `fac_chunk` del libro.
  const rows: unknown[][] = [];
  const presupuesto: unknown[][] = [];
  for (let ini = 0; ini < info.totalRows; ini += BLOQUE_LECTURA) {
    const res = procesarFacturacion(fileId, info, ini, Math.min(BLOQUE_LECTURA, info.totalRows - ini));
    for (const r of res.rows) rows.push(r);
    for (const p of res.presupuesto) presupuesto.push(p);
  }
  return guardar('fac', version, fileId, { fileId, nombre: info.nombre, ultimaModificacion: version, columnas: FAC_COLUMNAS, totalRows: info.totalRows, rows, presupuesto });
}

// ---- Trigger -----------------------------------------------------------------------------------------------------------------------

/** Lo que hay que revisar: [clave, fileId, versión actual en Drive]. */
function objetivos(): { clave: string; fileId: string; actualizado: Date }[] {
  const out: { clave: string; fileId: string; actualizado: Date }[] = [];
  for (const clave of LIBROS_CON_SNAPSHOT) {
    const def = (LIBROS_RELACION as any)[clave];
    try { out.push({ clave, fileId: def.id, actualizado: DriveApp.getFileById(def.id).getLastUpdated() }); } catch { /* sin acceso: se omite */ }
  }
  try {
    const ultimo = ultimoLibroFacturacion();
    if (ultimo) out.push({ clave: 'fac', fileId: ultimo.id, actualizado: DriveApp.getFileById(ultimo.id).getLastUpdated() });
  } catch { /* sin carpeta o sin acceso */ }
  return out;
}

/** Trigger de cada minuto. Una sola corrida a la vez (marca con vencimiento: si una corrida murió, a los 6 min se libera sola). */
export function regenerarSnapshotsCambiados(): string[] {
  const enCurso = Number(props().getProperty(PROP_EN_CURSO) || 0);
  if (enCurso && Date.now() - enCurso < 6 * 60_000) return [];
  props().setProperty(PROP_EN_CURSO, String(Date.now()));
  const regenerados: string[] = [];
  try {
    for (const o of objetivos()) {
      const version = o.actualizado.toISOString();
      const meta = metaSnapshot(o.clave);
      if (meta && meta.version === version && meta.fileId === o.fileId) continue;
      if (Date.now() - o.actualizado.getTime() < ESPERA_ESTABLE_MS) continue; // aún lo están editando
      try {
        if (o.clave === 'fac') generarSnapshotFacturacion(o.fileId, version);
        else generarSnapshotRelacion(o.clave, version);
        regenerados.push(o.clave);
      } catch (e) {
        console.error('snapshot ' + o.clave + ': ' + (e instanceof Error ? e.message : String(e)));
      }
    }
  } finally {
    props().deleteProperty(PROP_EN_CURSO);
  }
  if (regenerados.length) console.log('Snapshots regenerados: ' + regenerados.join(', '));
  return regenerados;
}

/** Instala (una vez) el trigger de cada minuto. */
export function instalarTriggerSnapshots(): void {
  for (const t of ScriptApp.getProjectTriggers()) if (t.getHandlerFunction() === 'revisarSnapshots') ScriptApp.deleteTrigger(t);
  ScriptApp.newTrigger('revisarSnapshots').timeBased().everyMinutes(1).create();
}
