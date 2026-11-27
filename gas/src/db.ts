// ---------------------------------------------------------------------------
// db.ts · "Base de datos" en un Google Sheet: una pestaña por tabla, fila 1 = encabezados. Reemplaza a PostgREST/Postgres de Supabase.
//
// Ejecuta las consultas que arma el cliente compatible (src/lib/supabaseClient.ts): select / insert / upsert / update / delete con filtros eq, neq, gt,
// gte, lt, lte, in, is, like, ilike, contains, `or(and(...))`, order, limit, range, single / maybeSingle y tablas incrustadas (`degasa_roles(name)`).
// Aplica las mismas reglas que tenían las políticas RLS (esquema.ts) y las restricciones (NOT NULL, únicas, identidades, checks de propuestas).
//
// Lecturas: Sheets API (sin abrir el modelo completo del libro) + caché en CacheService con VERSIÓN por tabla: una escritura cambia la versión, así una lectura
// lenta que empezó antes nunca deja en caché datos viejos. Escrituras: bajo LockService (lee, modifica, escribe; nadie más escribe a la vez).
// ---------------------------------------------------------------------------
import { errorDb, nombresDeTablas, RELACIONES, tabla, type Columna, type DefTabla, type Regla } from './esquema';

export type Fila = Record<string, unknown>;

export interface Contexto {
  email: string;
  /** Igual que `auth.uid()` antes: aquí es el correo (estable y legible en las pestañas). */
  userId: string;
  esAdmin: boolean;
  /** Para el RPC de propuestas: ¿ve el costo? */
  verCosto: boolean;
}

export interface Filtro { col: string; op: string; val: unknown }
export interface Consulta {
  tabla: string;
  op: 'select' | 'insert' | 'upsert' | 'update' | 'delete';
  columnas?: string;
  filtros?: Filtro[];
  /** Expresión de PostgREST: `and(a.eq.1,b.eq.2),c.eq.3`. */
  or?: string[];
  orden?: { col: string; asc: boolean; nullsFirst?: boolean }[];
  limite?: number;
  desde?: number;
  hasta?: number;
  unico?: 'single' | 'maybe';
  valores?: Fila | Fila[];
  onConflict?: string;
  ignoreDuplicates?: boolean;
  /** Columnas a devolver tras una escritura (`.select(...)`); null/undefined = no devuelve filas. */
  retorno?: string | null;
}

const MAX_CELDA = 49_000;
const TROZO_CACHE = 40_000;
const TTL_CACHE = 21_600;

// ---- Almacenamiento ----------------------------------------------------------------------------------------------------------------

export function idDb(): string {
  const id = PropertiesService.getScriptProperties().getProperty('DB_SPREADSHEET_ID');
  if (!id) throw errorDb('XX000', 'Falta la propiedad DB_SPREADSHEET_ID: ejecuta `configurar()` en el editor de Apps Script.', 500);
  return id;
}

const rango = (nombre: string, a1 = '') => "'" + nombre + "'" + (a1 ? '!' + a1 : '');

function decodificar(c: Columna, v: unknown): unknown {
  if (v === '' || v === undefined || v === null) return c.noNulo && (c.tipo === 'text' || c.tipo === 'fecha') ? '' : null;
  switch (c.tipo) {
    case 'num': { const n = typeof v === 'number' ? v : Number(v); return isNaN(n) ? null : n; }
    case 'bool': return v === true || String(v).toLowerCase() === 'true';
    case 'json': { try { return JSON.parse(String(v)); } catch { return null; } }
    default: return String(v);
  }
}

function codificar(c: Columna, v: unknown): unknown {
  if (v === null || v === undefined) return '';
  let salida: unknown;
  switch (c.tipo) {
    case 'num': salida = typeof v === 'number' ? v : Number(v); break;
    case 'bool': salida = v === true || v === 'true'; break;
    case 'json': salida = JSON.stringify(v); break;
    default: salida = String(v);
  }
  if (typeof salida === 'string' && salida.length > MAX_CELDA) throw errorDb('22001', 'El valor de "' + c.nombre + '" es demasiado grande para guardarse (' + salida.length + ' caracteres).');
  return salida;
}

/** Memoria de esta ejecución (una petición): la misma tabla se lee una sola vez. Se vacía al empezar cada petición (por si el entorno reutiliza el global). */
const memoria: Record<string, Fila[]> = {};
/** Encabezados reales de cada pestaña según la última lectura directa de la hoja ([] = pestaña vacía). */
const encabezadosHoja: Record<string, string[]> = {};
export function limpiarMemoria(): void {
  for (const k of Object.keys(memoria)) delete memoria[k];
  for (const k of Object.keys(encabezadosHoja)) delete encabezadosHoja[k];
}

function leerHoja(def: DefTabla): Fila[] {
  const resp = Sheets.Spreadsheets.Values.get(idDb(), rango(def.nombre), { valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'FORMATTED_STRING' });
  const valores: unknown[][] = resp.values || [];
  encabezadosHoja[def.nombre] = valores.length ? valores[0].map(String) : [];
  if (!valores.length) return [];
  const encabezados = encabezadosHoja[def.nombre];
  const pos = def.columnas.map((c) => encabezados.indexOf(c.nombre));
  const filas: Fila[] = [];
  for (let i = 1; i < valores.length; i++) {
    const v = valores[i];
    if (!v || v.every((x) => x === '' || x === null)) continue;
    const f: Fila = {};
    def.columnas.forEach((c, j) => { f[c.nombre] = decodificar(c, pos[j] >= 0 ? v[pos[j]] : ''); });
    filas.push(f);
  }
  return filas;
}

function versionTabla(nombre: string, nueva = false): string {
  const cache = CacheService.getScriptCache();
  const k = 'tv:' + nombre;
  let v = nueva ? null : cache.get(k);
  if (!v) { v = Utilities.getUuid().slice(0, 8); cache.put(k, v, TTL_CACHE); }
  return v;
}

function leerDeCache(nombre: string, version: string): Fila[] | null {
  try {
    const cache = CacheService.getScriptCache();
    const n = Number(cache.get('td:' + nombre + ':' + version) || 0);
    if (!n) return null;
    const claves: string[] = [];
    for (let i = 0; i < n; i++) claves.push('tc:' + nombre + ':' + version + ':' + i);
    const partes = cache.getAll(claves);
    let texto = '';
    for (const k of claves) { if (partes[k] === undefined || partes[k] === null) return null; texto += partes[k]; }
    return JSON.parse(texto);
  } catch { return null; }
}

function guardarEnCache(nombre: string, version: string, filas: Fila[]): void {
  try {
    const texto = JSON.stringify(filas);
    if (texto.length > TROZO_CACHE * 80) return; // tablas enormes (logs): no se cachean
    const valores: Record<string, string> = {};
    let n = 0;
    for (let i = 0; i < texto.length; i += TROZO_CACHE) valores['tc:' + nombre + ':' + version + ':' + n++] = texto.slice(i, i + TROZO_CACHE);
    const cache = CacheService.getScriptCache();
    cache.putAll(valores, TTL_CACHE);
    cache.put('td:' + nombre + ':' + version, String(n), TTL_CACHE);
  } catch { /* cache lleno: solo se pierde la optimización */ }
}

/** Todas las filas de una tabla, SIN reglas de acceso (uso interno del servidor). `fresco` salta la caché (dentro de una escritura). */
export function leerTodo(nombre: string, fresco = false): Fila[] {
  const def = tabla(nombre);
  if (!fresco && memoria[nombre]) return memoria[nombre];
  if (!fresco) {
    const version = versionTabla(nombre);
    const enCache = leerDeCache(nombre, version);
    if (enCache) return (memoria[nombre] = enCache);
    const filas = leerHoja(def);
    guardarEnCache(nombre, version, filas);
    return (memoria[nombre] = filas);
  }
  return (memoria[nombre] = leerHoja(def));
}

/** Reescribe la tabla completa (encabezados + filas) y luego borra las filas sobrantes. Nunca borra antes de escribir. */
function escribirTodo(def: DefTabla, filas: Fila[]): void {
  const id = idDb();
  const valores = [def.columnas.map((c) => c.nombre)].concat(filas.map((f) => def.columnas.map((c) => codificar(c, f[c.nombre]))) as any[]);
  // Firma del servicio avanzado: (recurso, spreadsheetId, rango, opciones).
  Sheets.Spreadsheets.Values.update({ values: valores }, id, rango(def.nombre, 'A1'), { valueInputOption: 'RAW' });
  Sheets.Spreadsheets.Values.clear({}, id, rango(def.nombre, 'A' + (valores.length + 1) + ':ZZ'));
  memoria[def.nombre] = filas;
  versionTabla(def.nombre, true);
}

/** Agrega al final, en el orden de encabezados DE LA HOJA (alguien pudo reordenar columnas). Si a la hoja le falta algún encabezado del esquema
 *  (pestaña vacía o columna nueva), reescribe la tabla completa con los encabezados correctos: un append ahí desalinearía los valores. */
function agregarFilas(def: DefTabla, nuevas: Fila[], todas: Fila[]): void {
  const encabezados = encabezadosHoja[def.nombre] ?? [];
  if (def.columnas.some((c) => encabezados.indexOf(c.nombre) < 0)) { escribirTodo(def, todas); return; }
  const porNombre: Record<string, Columna> = {};
  for (const c of def.columnas) porNombre[c.nombre] = c;
  const valores = nuevas.map((f) => encabezados.map((h) => (porNombre[h] ? codificar(porNombre[h], f[h]) : '')));
  Sheets.Spreadsheets.Values.append({ values: valores }, idDb(), rango(def.nombre, 'A1'), { valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' });
  delete memoria[def.nombre];
  versionTabla(def.nombre, true);
}

function conCandado<T>(fn: () => T): T {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25_000)) throw errorDb('55P03', 'La base está ocupada; intenta de nuevo en unos segundos.', 503);
  try { return fn(); } finally { lock.releaseLock(); }
}

// ---- Filtros -----------------------------------------------------------------------------------------------------------------------

const igual = (a: unknown, b: unknown): boolean => (a === null || a === undefined || b === null || b === undefined ? (a ?? null) === (b ?? null) : String(a) === String(b));

function comparar(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const na = Number(a); const nb = Number(b);
  if (a !== '' && b !== '' && !isNaN(na) && !isNaN(nb) && typeof a !== 'boolean') return na - nb;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function comoLike(patron: string, flags: string): RegExp {
  const re = String(patron).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.');
  return new RegExp('^' + re + '$', flags);
}

function cumple(f: Fila, filtro: Filtro): boolean {
  const v = f[filtro.col];
  const x = filtro.val;
  switch (filtro.op) {
    case 'eq': return igual(v, x);
    case 'neq': return v !== null && v !== undefined && !igual(v, x);
    case 'gt': return v !== null && comparar(v, x) > 0;
    case 'gte': return v !== null && comparar(v, x) >= 0;
    case 'lt': return v !== null && comparar(v, x) < 0;
    case 'lte': return v !== null && comparar(v, x) <= 0;
    case 'in': return Array.isArray(x) && x.some((y) => igual(v, y));
    case 'is': return x === null || x === 'null' ? v === null : String(v) === String(x);
    case 'like': return v !== null && comoLike(String(x), '').test(String(v));
    case 'ilike': return v !== null && comoLike(String(x), 'i').test(String(v));
    case 'contains': {
      const lista = Array.isArray(x) ? x : [x];
      if (Array.isArray(v)) return lista.every((y) => v.some((z) => igual(z, y)));
      if (v && typeof v === 'object' && x && typeof x === 'object') return Object.keys(x as object).every((k) => igual((v as Fila)[k], (x as Fila)[k]));
      return false;
    }
    default: throw errorDb('PGRST100', 'Operador no soportado: ' + filtro.op);
  }
}

/** Divide por comas de primer nivel (respetando paréntesis y comillas). */
function partir(s: string): string[] {
  const out: string[] = [];
  let prof = 0; let comillas = false; let actual = '';
  for (const ch of s) {
    if (ch === '"') comillas = !comillas;
    if (!comillas && ch === '(') prof++;
    if (!comillas && ch === ')') prof--;
    if (!comillas && prof === 0 && ch === ',') { out.push(actual); actual = ''; continue; }
    actual += ch;
  }
  if (actual.trim()) out.push(actual);
  return out.map((x) => x.trim());
}

/** Evalúa una expresión `or` de PostgREST: `and(a.eq.x,b.eq.y),c.in.(1,2)`. */
function cumpleExpr(f: Fila, expr: string, modo: 'or' | 'and'): boolean {
  const partes = partir(expr);
  const evalua = (p: string): boolean => {
    const m = p.match(/^(and|or)\((.*)\)$/);
    if (m) return cumpleExpr(f, m[2], m[1] as 'or' | 'and');
    const t = p.match(/^([a-z0-9_]+)\.(not\.)?([a-z]+)\.(.*)$/i);
    if (!t) throw errorDb('PGRST100', 'Filtro no soportado: ' + p);
    let val: unknown = t[4].replace(/^"(.*)"$/, '$1');
    if (t[3] === 'in') val = String(t[4]).replace(/^\((.*)\)$/, '$1').split(',').map((s) => s.trim().replace(/^"(.*)"$/, '$1'));
    if (t[3] === 'is') val = t[4] === 'null' ? null : t[4];
    const r = cumple(f, { col: t[1], op: t[3], val });
    return t[2] ? !r : r;
  };
  return modo === 'or' ? partes.some(evalua) : partes.every(evalua);
}

function filtrar(filas: Fila[], q: Consulta): Fila[] {
  return filas.filter((f) => (q.filtros ?? []).every((x) => cumple(f, x)) && (q.or ?? []).every((e) => cumpleExpr(f, e, 'or')));
}

function ordenar(filas: Fila[], orden: Consulta['orden']): Fila[] {
  if (!orden || !orden.length) return filas;
  return filas.slice().sort((a, b) => {
    for (const o of orden) {
      const va = a[o.col]; const vb = b[o.col];
      const nulosPrimero = o.nullsFirst ?? !o.asc; // Postgres: ASC → NULLS LAST, DESC → NULLS FIRST
      if (va === null && vb === null) continue;
      if (va === null) return nulosPrimero ? -1 : 1;
      if (vb === null) return nulosPrimero ? 1 : -1;
      const c = typeof va === 'string' && typeof vb === 'string' ? va.localeCompare(vb, 'es') : comparar(va, vb);
      if (c !== 0) return o.asc ? c : -c;
    }
    return 0;
  });
}

// ---- Proyección (select) -------------------------------------------------------------------------------------------------------------

function proyectar(def: DefTabla, filas: Fila[], columnas: string | undefined): Fila[] {
  const texto = (columnas ?? '*').trim() || '*';
  const items = partir(texto.replace(/\s+/g, ' '));
  const nombres = def.columnas.map((c) => c.nombre);
  type Item = { tipo: 'todo' } | { tipo: 'col'; nombre: string; alias: string } | { tipo: 'rel'; tabla: string; cols: string; alias: string };
  const lista: Item[] = items.map((it): Item => {
    if (it === '*') return { tipo: 'todo' };
    const rel = it.match(/^(?:([a-z0-9_]+):)?([a-z0-9_]+)(?:!inner)?\((.*)\)$/i);
    if (rel) return { tipo: 'rel', tabla: rel[2], cols: rel[3], alias: rel[1] || rel[2] };
    const col = it.match(/^(?:([a-z0-9_]+):)?([a-z0-9_]+)$/i);
    if (!col) throw errorDb('PGRST100', 'Selección no soportada: ' + it);
    if (nombres.indexOf(col[2]) < 0) throw errorDb('42703', 'column ' + def.nombre + '.' + col[2] + ' does not exist');
    return { tipo: 'col', nombre: col[2], alias: col[1] || col[2] };
  });
  return filas.map((f) => {
    const o: Fila = {};
    for (const it of lista) {
      if (it.tipo === 'todo') nombres.forEach((n) => { o[n] = f[n]; });
      else if (it.tipo === 'col') o[it.alias] = f[it.nombre];
      else {
        const rel = (RELACIONES[def.nombre] || {})[it.tabla];
        if (!rel) throw errorDb('PGRST200', 'No hay relación entre ' + def.nombre + ' y ' + it.tabla);
        const destino = leerTodo(it.tabla).find((r) => f[rel[0]] !== null && igual(r[rel[1]], f[rel[0]]));
        o[it.alias] = destino ? proyectar(tabla(it.tabla), [destino], it.cols)[0] : null;
      }
    }
    return o;
  });
}

// ---- Reglas de acceso (equivalentes a RLS) -------------------------------------------------------------------------------------------

const ERR_RLS = (t: string) => errorDb('42501', 'new row violates row-level security policy for table "' + t + '"', 403);

function puede(regla: Regla, ctx: Contexto, fila?: Fila): boolean {
  switch (regla) {
    case 'invitado': return true;
    case 'admin': return ctx.esAdmin;
    case 'propio': return !fila || igual(fila.user_id, ctx.userId);
    case 'propio-o-admin': return ctx.esAdmin || !fila || igual(fila.user_id, ctx.userId);
    default: return false;
  }
}

/** Filas que el usuario puede VER (las demás no existen para él, como con RLS). */
function visibles(def: DefTabla, filas: Fila[], ctx: Contexto): Fila[] {
  if (def.nombre === 'degasa_allowed_users') return ctx.esAdmin ? filas : filas.filter((f) => String(f.email).toLowerCase() === ctx.email);
  if (def.nombre === 'degasa_connectors') return ctx.esAdmin ? filas : filas.filter((f) => f.key === 'filtros_grupos_excluidos');
  if (def.leer === 'admin') return ctx.esAdmin ? filas : [];
  if (def.leer === 'propio' || def.leer === 'propio-o-admin') return filas.filter((f) => puede(def.leer, ctx, f));
  return filas;
}

const ESTADOS_PROPIOS = ['borrador', 'enviado'];

/** Reglas de propuestas de precio: checks de la tabla + RLS (un no admin solo crea / cambia SUS propuestas en borrador o enviado). */
function validarPropuesta(f: Fila, ctx: Contexto): void {
  if (['base', 'tierA', 'tierC', 'oferta'].indexOf(String(f.concepto)) < 0) throw errorDb('23514', 'new row for relation "degasa_precio_propuesta" violates check constraint (concepto)');
  if (['borrador', 'enviado', 'autorizado', 'rechazado'].indexOf(String(f.estado)) < 0) throw errorDb('23514', 'new row for relation "degasa_precio_propuesta" violates check constraint (estado)');
  if (!(Number(f.costo_al_enviar) > 0)) throw errorDb('23514', 'new row for relation "degasa_precio_propuesta" violates check constraint (costo_al_enviar > 0)');
  if (!(Number(f.precio_propuesto) > Number(f.costo_al_enviar))) throw errorDb('23514', 'new row for relation "degasa_precio_propuesta" violates check constraint "degasa_precio_propuesta_sobre_costo"');
  if (!ctx.esAdmin && (ESTADOS_PROPIOS.indexOf(String(f.estado)) < 0 || f.solicitado_por !== ctx.email)) throw ERR_RLS('degasa_precio_propuesta');
}

const claveDe = (f: Fila, cols: string[]) => cols.map((c) => (f[c] === null || f[c] === undefined ? '\u0000null' : String(f[c]))).join('\u0001');

/** Llaves únicas (incluida la primaria y el índice parcial de propuestas en `enviado`). */
function validarUnicos(def: DefTabla, filas: Fila[]): void {
  const conjuntos = [def.pk].concat(def.unicos);
  for (const cols of conjuntos) {
    const vistos: Record<string, true> = {};
    for (const f of filas) {
      if (cols.some((c) => f[c] === null || f[c] === undefined)) continue;
      const k = claveDe(f, cols);
      if (vistos[k]) throw errorDb('23505', 'duplicate key value violates unique constraint "' + def.nombre + '_' + cols.join('_') + '_key"', 409);
      vistos[k] = true;
    }
  }
  if (def.nombre === 'degasa_precio_propuesta') {
    const vistos: Record<string, true> = {};
    for (const f of filas) {
      if (f.estado !== 'enviado') continue;
      const k = claveDe(f, ['material', 'concepto', 'condicion', 'lote']);
      if (vistos[k]) throw errorDb('23505', 'duplicate key value violates unique constraint "degasa_precio_propuesta_pendiente_uq"', 409);
      vistos[k] = true;
    }
  }
}

function completar(def: DefTabla, valores: Fila, siguienteId: () => number): Fila {
  const f: Fila = {};
  for (const c of def.columnas) {
    if (c.identidad) {
      if (valores[c.nombre] !== undefined && valores[c.nombre] !== null) throw errorDb('428C9', 'cannot insert a non-DEFAULT value into column "' + c.nombre + '"');
      f[c.nombre] = siguienteId();
      continue;
    }
    let v = valores[c.nombre];
    if (v === undefined) v = c.porOmision ? c.porOmision() : null;
    if ((v === null) && c.noNulo) throw errorDb('23502', 'null value in column "' + c.nombre + '" of relation "' + def.nombre + '" violates not-null constraint');
    f[c.nombre] = v;
  }
  return f;
}

function validarColumnas(def: DefTabla, valores: Fila): void {
  const nombres = def.columnas.map((c) => c.nombre);
  for (const k of Object.keys(valores)) {
    if (nombres.indexOf(k) < 0) throw errorDb('PGRST204', "Could not find the '" + k + "' column of '" + def.nombre + "' in the schema cache");
  }
}

// ---- Ejecución -----------------------------------------------------------------------------------------------------------------------

export interface Resultado { data: unknown; error: null }

function terminar(filas: Fila[] | null, q: Consulta): Resultado {
  if (filas === null) return { data: null, error: null };
  if (q.unico) {
    if (filas.length === 1) return { data: filas[0], error: null };
    if (filas.length === 0 && q.unico === 'maybe') return { data: null, error: null };
    throw errorDb('PGRST116', 'JSON object requested, multiple (or no) rows returned', 406);
  }
  return { data: filas, error: null };
}

export function ejecutar(q: Consulta, ctx: Contexto): Resultado {
  const def = tabla(q.tabla);
  if (q.op === 'select') {
    if (def.nombre === 'degasa_precio_propuesta' && /(^|[\s,])(\*|costo_al_enviar)([\s,]|$)/.test(q.columnas ?? '*')) {
      throw errorDb('42501', 'permission denied for table degasa_precio_propuesta', 403);
    }
    let filas = filtrar(visibles(def, leerTodo(def.nombre), ctx), q);
    filas = ordenar(filas, q.orden);
    if (q.desde !== undefined && q.hasta !== undefined) filas = filas.slice(q.desde, q.hasta + 1);
    if (q.limite !== undefined) filas = filas.slice(0, q.limite);
    return terminar(proyectar(def, filas, q.columnas), q);
  }
  return conCandado(() => escribir(def, q, ctx));
}

function escribir(def: DefTabla, q: Consulta, ctx: Contexto): Resultado {
  const todas = leerTodo(def.nombre, true);
  const identidad = def.columnas.find((c) => c.identidad);
  let maxId = identidad ? todas.reduce((m, f) => Math.max(m, Number(f[identidad.nombre]) || 0), 0) : 0;
  const siguienteId = () => ++maxId;
  const afectadas: Fila[] = [];

  if (q.op === 'insert' || q.op === 'upsert') {
    const lista = Array.isArray(q.valores) ? q.valores : q.valores ? [q.valores] : [];
    const conflicto = q.op === 'upsert' ? (q.onConflict ? q.onConflict.split(',').map((s) => s.trim()).filter(Boolean) : def.pk) : null;
    const nuevas: Fila[] = [];
    let soloAgregar = true;
    for (const valores of lista) {
      validarColumnas(def, valores);
      const existente = conflicto ? todas.find((f) => conflicto.every((c) => igual(f[c], valores[c] === undefined ? (def.columnas.find((x) => x.nombre === c)?.porOmision?.() ?? null) : valores[c]))) : null;
      if (existente) {
        if (q.ignoreDuplicates) continue;
        if (!puede(def.modificar, ctx, existente) || (def.nombre === 'degasa_allowed_users' && !ctx.esAdmin)) throw ERR_RLS(def.nombre);
        const cambiada = { ...existente, ...valores };
        if (def.nombre === 'degasa_precio_propuesta') validarPropuesta(cambiada, ctx);
        if (!puede(def.modificar, ctx, cambiada)) throw ERR_RLS(def.nombre);
        todas[todas.indexOf(existente)] = cambiada;
        afectadas.push(cambiada);
        soloAgregar = false;
      } else {
        const f = completar(def, valores, siguienteId);
        if (!puede(def.insertar, ctx, f)) throw ERR_RLS(def.nombre);
        if (def.nombre === 'degasa_precio_propuesta') validarPropuesta(f, ctx);
        todas.push(f);
        nuevas.push(f);
        afectadas.push(f);
      }
    }
    validarUnicos(def, todas);
    if (soloAgregar) { if (nuevas.length) agregarFilas(def, nuevas, todas); } else escribirTodo(def, todas);
  } else if (q.op === 'update') {
    const valores = (q.valores ?? {}) as Fila;
    validarColumnas(def, valores);
    const objetivo = filtrar(visibles(def, todas, ctx), q).filter((f) => puede(def.modificar, ctx, f) && (def.nombre !== 'degasa_precio_propuesta' || ctx.esAdmin || (ESTADOS_PROPIOS.indexOf(String(f.estado)) >= 0 && f.solicitado_por === ctx.email)));
    if (def.modificar === 'admin' && !ctx.esAdmin) return terminar(q.retorno ? [] : null, q); // RLS: 0 filas, sin error
    for (const f of objetivo) {
      const cambiada = { ...f, ...valores };
      for (const c of def.columnas) if (c.noNulo && cambiada[c.nombre] === null) throw errorDb('23502', 'null value in column "' + c.nombre + '" violates not-null constraint');
      if (def.nombre === 'degasa_precio_propuesta') validarPropuesta(cambiada, ctx);
      if (!puede(def.modificar, ctx, cambiada)) throw ERR_RLS(def.nombre);
      todas[todas.indexOf(f)] = cambiada;
      afectadas.push(cambiada);
    }
    if (afectadas.length) { validarUnicos(def, todas); escribirTodo(def, todas); }
  } else if (q.op === 'delete') {
    if (def.borrar === 'admin' && !ctx.esAdmin) return terminar(q.retorno ? [] : null, q);
    const objetivo = filtrar(visibles(def, todas, ctx), q).filter((f) => puede(def.borrar, ctx, f));
    if (objetivo.length) {
      escribirTodo(def, todas.filter((f) => objetivo.indexOf(f) < 0));
      cascada(def.nombre, objetivo);
      afectadas.push(...objetivo);
    }
  } else {
    throw errorDb('PGRST100', 'Operación no soportada: ' + q.op);
  }

  if (!q.retorno) return terminar(null, q);
  return terminar(proyectar(def, afectadas, q.retorno), q);
}

/** Llaves foráneas con acción al borrar (las del esquema original). */
function cascada(nombre: string, borradas: Fila[]): void {
  if (nombre === 'degasa_modules') {
    const claves = borradas.map((f) => String(f.key));
    const def = tabla('degasa_permissions');
    const filas = leerTodo(def.nombre, true);
    const quedan = filas.filter((f) => claves.indexOf(String(f.module_key)) < 0);
    if (quedan.length !== filas.length) escribirTodo(def, quedan);
  }
  if (nombre === 'degasa_oportunidades') {
    const ids = borradas.map((f) => String(f.local_id));
    const inter = tabla('degasa_interacciones');
    const fi = leerTodo(inter.nombre, true);
    const quedan = fi.filter((f) => f.oportunidad_id === null || ids.indexOf(String(f.oportunidad_id)) < 0);
    if (quedan.length !== fi.length) escribirTodo(inter, quedan);
    const of = tabla('degasa_ofertas');
    const fo = leerTodo(of.nombre, true);
    let cambio = false;
    fo.forEach((f) => { if (f.oportunidad_id !== null && ids.indexOf(String(f.oportunidad_id)) >= 0) { f.oportunidad_id = null; cambio = true; } });
    if (cambio) escribirTodo(of, fo);
  }
}

// ---- RPC -----------------------------------------------------------------------------------------------------------------------------

/** `degasa_precio_propuestas()`: todas las propuestas (recientes primero) con el costo solo para quien puede verlo. */
export function rpcPropuestas(ctx: Contexto, limite?: number): Fila[] {
  const filas = ordenar(leerTodo('degasa_precio_propuesta').map((f) => ({ ...f })), [{ col: 'solicitado_en', asc: false }]);
  if (!ctx.verCosto) filas.forEach((f) => { f.costo_al_enviar = null; });
  return limite !== undefined ? filas.slice(0, limite) : filas;
}

// ---- Uso interno (importación, configuración, logs) ----------------------------------------------------------------------------------

/** Reemplaza el contenido completo de una tabla (importación desde Supabase). Valida tipos y llaves. */
export function reemplazarTabla(nombre: string, filas: Fila[]): number {
  const def = tabla(nombre);
  return conCandado(() => {
    const limpias = filas.map((f) => {
      const o: Fila = {};
      for (const c of def.columnas) o[c.nombre] = f[c.nombre] === undefined ? null : f[c.nombre];
      return o;
    });
    validarUnicos(def, limpias);
    escribirTodo(def, limpias);
    return limpias.length;
  });
}

/** Crea las pestañas que falten con sus encabezados (y agrega columnas nuevas al final si el esquema creció). */
export function prepararPestanas(): string[] {
  const ss = SpreadsheetApp.openById(idDb());
  const creadas: string[] = [];
  for (const nombre of nombresDeTablas()) {
    const def = tabla(nombre);
    let hoja = ss.getSheetByName(nombre);
    if (!hoja) { hoja = ss.insertSheet(nombre); creadas.push(nombre); }
    const ultima = Math.max(hoja.getLastColumn(), 1);
    const actuales: string[] = hoja.getRange(1, 1, 1, ultima).getValues()[0].map(String).filter(Boolean);
    const faltan = def.columnas.map((c) => c.nombre).filter((n) => actuales.indexOf(n) < 0);
    if (faltan.length) hoja.getRange(1, actuales.length + 1, 1, faltan.length).setValues([faltan]);
    hoja.setFrozenRows(1);
  }
  const porOmision = ss.getSheetByName('Hoja 1') || ss.getSheetByName('Sheet1');
  if (porOmision && ss.getSheets().length > 1) ss.deleteSheet(porOmision);
  // SpreadsheetApp aplica los cambios en lote: sin flush, la Sheets API (que usa el resto del gateway) todavía no ve las pestañas recién creadas
  // y responde «Requested entity was not found».
  SpreadsheetApp.flush();
  return creadas;
}

