// ---------------------------------------------------------------------------
// datos.ts · Proxy de datos (antes la Edge Function `datos` de Supabase). Misma política: el usuario ya validado recibe SOLO lo que su rol permite
// (zona, precio, costo, condiciones, caducidad, regla 1032) — lo que el servidor no manda, el navegador no lo puede mostrar ni descargar.
//
//   GET <gateway>/exec/datos/<conector>?<mismos parámetros que el Apps Script>&token=<sesión>
//
// Diferencia con Supabase: TODAS las fuentes (libros de pedidos y facturación, catálogo, incremento de costos) se leen AQUÍ MISMO, sin llamadas
// HTTP a otros Apps Script ni tokens compartidos.
// ---------------------------------------------------------------------------
import {
  CONECTORES_SIN_FILTRO, filtrarFacturacion, filtrarHoja, filtrarPestanaCatalogo, filtrarPresupuesto, filtrarRelacion, mapaZonas, normCode, politicaDe,
  type FilaRol, type MapaZonas, type OverrideUsuario, type PoliticaDatos,
} from './accesoDatos';
import { errorDb } from './esquema';
import type { FilaUsuario } from './auth';
import {
  CARPETA_ID, obtenerChunk, obtenerChunkFacturacion, obtenerHojaCruda, obtenerManifiestoCacheado, obtenerManifiestoFacturacion, obtenerManifiestoRelacion,
} from './libros';
import { carpetaFacturacion, leerSnapshotGz } from './snapshots';
import { atenderCatalogo, atenderIncremento, pestanaCatalogo } from './catalogo';

const CONECTORES = ['appscript_catalog_url', 'pedidos_sheets_url', 'incremento_costos_url'];

/** Mapa de zonas desde la pestaña «Ejecutivos» del catálogo (ya en caché 5 min dentro de catalogo.ts). */
function zonasDelCatalogo(): MapaZonas {
  return mapaZonas(pestanaCatalogo('Ejecutivos'));
}

/** Libros de Seg. de pedidos / facturación, servidos aquí mismo. */
function accionLibros(params: Record<string, string>, esAdmin: boolean): unknown {
  const accion = params.action || 'manifest';
  switch (accion) {
    case 'relacion': return { ok: true, generadoEn: new Date().toISOString(), relacion: obtenerManifiestoRelacion() };
    case 'hoja': return obtenerHojaCruda(params);
    // La carpeta de facturación la decide el conector (admin), nunca el cliente.
    case 'fac_manifest': return obtenerManifiestoFacturacion(carpetaFacturacion());
    case 'fac_chunk': return obtenerChunkFacturacion({ ...params, carpeta: carpetaFacturacion() });
    case 'manifest': if (esAdmin) return obtenerManifiestoCacheado(CARPETA_ID, params.nocache === '1'); break;
    case 'chunk': if (esAdmin) return obtenerChunk(params); break;
  }
  throw errorDb('PGRST100', 'Acción no soportada: ' + accion, 400);
}

const gz64 = (datos: unknown): string => Utilities.base64Encode(Utilities.gzip(Utilities.newBlob(JSON.stringify(datos), 'application/json')).getBytes());
const desdeGz = (bytes: number[]): any => JSON.parse(Utilities.ungzip(Utilities.newBlob(bytes, 'application/x-gzip')).getDataAsString());

/** Snapshot (libro completo ya procesado, gzip + base64). Sin restricción viaja tal cual; con restricción se filtra con las mismas reglas que los bloques. */
function accionSnapshot(params: Record<string, string>, politica: PoliticaDatos, zonaDe: (v: unknown) => string): unknown {
  if (params.action === 'snapshot') {
    const libro = String(params.libro || '');
    const snap = leerSnapshotGz(libro);
    if (!snap) return { ok: true, disponible: false };
    if (politica.sinRestriccion) return { ok: true, disponible: true, version: snap.meta.version, gz: Utilities.base64Encode(snap.bytes) };
    const d = desdeGz(snap.bytes);
    d.hojas = (d.hojas || []).map((h: { hoja: string; columnas: string[]; rows: unknown[][] }) => ({ ...h, rows: filtrarHoja(libro, h.hoja, { columnas: h.columnas, rows: h.rows }, politica, zonaDe).rows }));
    return { ok: true, disponible: true, version: snap.meta.version, gz: gz64(d) };
  }
  // fac_snapshot: solo el último libro de facturación tiene snapshot.
  const snap = leerSnapshotGz('fac');
  if (!snap || snap.meta.fileId !== params.fileId) return { ok: true, disponible: false };
  if (politica.sinRestriccion) return { ok: true, disponible: true, version: snap.meta.version, gz: Utilities.base64Encode(snap.bytes) };
  const d = desdeGz(snap.bytes);
  d.rows = filtrarFacturacion({ columnas: d.columnas, rows: d.rows }, politica, zonaDe).rows;
  d.presupuesto = filtrarPresupuesto(d.presupuesto, politica, zonaDe);
  return { ok: true, disponible: true, version: snap.meta.version, gz: gz64(d) };
}

export function atenderDatos(conector: string, params: Record<string, string>, u: FilaUsuario): unknown {
  if (CONECTORES.indexOf(conector) < 0) throw errorDb('PGRST100', 'Conector no soportado', 404);
  const rol = (u.rol ?? null) as FilaRol | null;
  const override = (u.datos_override ?? null) as OverrideUsuario | null;
  const esAdmin = !!(rol && rol.is_admin);

  // Zonas del usuario: las asignadas a mano o, si no hay, las del catálogo de ejecutivos por su correo.
  const manual = ((u.zonas_manual ?? []) as string[]).map(normCode).filter(Boolean);
  const mapa = rol && !esAdmin ? zonasDelCatalogo() : null;
  const zonas = manual.length ? manual : (mapa?.zonasDeCorreo(u.email) ?? []);
  const politica = politicaDe(rol, override, zonas);
  const zonaDe = mapa?.zonaDe ?? (() => '');

  if (!politica.sinRestriccion && CONECTORES_SIN_FILTRO.has(conector)) throw errorDb('42501', 'Sin acceso a esta fuente', 403);
  const accion = params.action || '';

  if (conector === 'pedidos_sheets_url') {
    if (accion === 'snapshot' || accion === 'fac_snapshot') return accionSnapshot(params, politica, zonaDe);
    const data = accionLibros(params, esAdmin) as Record<string, unknown>;
    if (politica.sinRestriccion) return data;
    if (accion === 'hoja' && Array.isArray(data.columnas) && Array.isArray(data.rows)) {
      const h = filtrarHoja(String(params.libro || ''), String(data.hoja ?? params.hoja ?? ''), { columnas: (data.columnas as unknown[]).map(String), rows: data.rows as unknown[][] }, politica, zonaDe);
      return { ...data, rows: h.rows };
    }
    if (accion === 'fac_chunk' && Array.isArray(data.columnas) && Array.isArray(data.rows)) {
      const h = filtrarFacturacion({ columnas: (data.columnas as unknown[]).map(String), rows: data.rows as unknown[][] }, politica, zonaDe);
      return { ...data, rows: h.rows, presupuesto: filtrarPresupuesto(data.presupuesto, politica, zonaDe) };
    }
    if (accion === 'relacion' && Array.isArray(data.relacion)) return { ...data, relacion: filtrarRelacion(data.relacion as unknown[], politica) };
    if (accion === 'fac_manifest') return data;
    // Acción sin filtro propio (incluye las antiguas manifest/chunk, con clientes de todas las zonas): no pasa.
    throw errorDb('PGRST100', 'Acción no soportada', 400);
  }

  // Catálogo e incremento: también se sirven aquí mismo (antes, dos Apps Script con su propia URL y token).
  const data = conector === 'appscript_catalog_url' ? atenderCatalogo(params) : atenderIncremento(params);
  if (politica.sinRestriccion) return data;
  if (conector === 'appscript_catalog_url' && params.tab && Array.isArray(data)) return filtrarPestanaCatalogo(params.tab, data as Record<string, unknown>[], politica);
  return data;
}
