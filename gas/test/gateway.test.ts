// Pruebas del gateway (gas/src) contra el simulador de Apps Script: sesión, reglas de acceso (equivalentes a RLS), restricciones y caché.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { crearSimulador, type Simulador } from './simuladorAppsScript';

const CLIENT = 'cliente-oauth.apps.googleusercontent.com';
const ADMIN = 'admin@empresa.com';
const VENDEDOR = 'vendedor@empresa.com';
const ROL_ADMIN = 'rol-admin';
const ROL_VENTAS = 'rol-ventas';

let sim: Simulador;
let gw: typeof import('../src/main');

type Resp = { ok: boolean; status?: number; code?: string; error?: string; data?: any; [k: string]: any };

function post(body: Record<string, unknown>): Resp {
  return JSON.parse(gw.doPost({ postData: { contents: JSON.stringify(body) } }).contenido);
}
function get(ruta: string, params: Record<string, string>): Resp {
  return JSON.parse(gw.doGet({ pathInfo: ruta, parameter: params }).contenido);
}
const importar = (tabla: string, filas: unknown[]) => post({ accion: 'importar', secreto: 'imp', tabla, filas });
function entrar(email: string): string {
  sim.tokensGoogle['g-' + email] = { email, aud: CLIENT };
  const r = post({ accion: 'login', googleToken: 'g-' + email });
  expect(r.ok, r.error).toBe(true);
  return r.token as string;
}
const db = (token: string, consulta: Record<string, unknown>) => post({ accion: 'db', token, consulta: { filtros: [], or: [], orden: [], ...consulta } });

beforeEach(async () => {
  vi.resetModules();
  sim = crearSimulador();
  for (const [k, v] of Object.entries(sim.globales)) vi.stubGlobal(k, v);
  Object.assign(sim.props, { DB_SPREADSHEET_ID: 'db', SESSION_SECRET: 'secreto-de-prueba', IMPORT_SECRET: 'imp', GOOGLE_CLIENT_ID: CLIENT });
  gw = await import('../src/main');
  expect(importar('degasa_roles', [
    { id: ROL_ADMIN, name: 'Administrador', is_admin: true, created_at: '2026-01-01T00:00:00Z', restringir_zona: false, ver_costo: true, ver_precio_otras_zonas: true, ver_regla_cc_1032: true },
    { id: ROL_VENTAS, name: 'Ventas', is_admin: false, created_at: '2026-01-01T00:00:00Z', restringir_zona: true, ver_costo: false, ver_precio_otras_zonas: true, ver_regla_cc_1032: true },
  ]).ok).toBe(true);
  expect(importar('degasa_allowed_users', [
    { email: ADMIN, added_at: '2026-01-01T00:00:00Z', role_id: ROL_ADMIN },
    { email: VENDEDOR, added_at: '2026-01-01T00:00:00Z', role_id: ROL_VENTAS, zonas_manual: ['12'] },
  ]).ok).toBe(true);
});

describe('sesión', () => {
  it('Google válido + invitado → sesión; no invitado → 403; otro Client ID → 401', () => {
    expect(entrar(ADMIN)).toMatch(/\./);
    sim.tokensGoogle.x = { email: 'nadie@empresa.com', aud: CLIENT };
    expect(post({ accion: 'login', googleToken: 'x' }).status).toBe(403);
    sim.tokensGoogle.y = { email: ADMIN, aud: 'otra-app' };
    expect(post({ accion: 'login', googleToken: 'y' }).status).toBe(401);
  });

  it('una sesión alterada se rechaza con 401', () => {
    const t = entrar(VENDEDOR);
    const [cuerpo, firma] = t.split('.');
    const falso = Buffer.from(JSON.stringify({ e: ADMIN, x: Date.now() + 1e9 })).toString('base64url');
    expect(post({ accion: 'sesion', token: `${falso}.${firma}` }).status).toBe(401);
    expect(post({ accion: 'sesion', token: `${cuerpo}.${firma}` }).email).toBe(VENDEDOR);
  });

  it('quitar a alguien de la lista le corta el acceso aunque su sesión siga vigente', () => {
    const t = entrar(VENDEDOR);
    importar('degasa_allowed_users', [{ email: ADMIN, added_at: '2026-01-01T00:00:00Z', role_id: ROL_ADMIN }]);
    sim.cache.delete('usr:' + VENDEDOR); // la caché de 60 s ya venció
    expect(db(t, { tabla: 'degasa_modules', op: 'select' }).status).toBe(403);
  });
});

describe('reglas de acceso (equivalentes a RLS)', () => {
  it('la lista de invitados: el admin ve todas, el vendedor solo su fila; el rol se incrusta', () => {
    const a = db(entrar(ADMIN), { tabla: 'degasa_allowed_users', op: 'select', columnas: 'email, role_id, degasa_roles(id, name, is_admin)', orden: [{ col: 'email', asc: true }] });
    expect(a.data.map((r: any) => r.email)).toEqual([ADMIN, VENDEDOR]);
    expect(a.data[0].degasa_roles).toEqual({ id: ROL_ADMIN, name: 'Administrador', is_admin: true });
    const v = db(entrar(VENDEDOR), { tabla: 'degasa_allowed_users', op: 'select', columnas: 'email' });
    expect(v.data).toEqual([{ email: VENDEDOR }]);
  });

  it('tablas de admin: un no admin no puede insertar (42501) y un update suyo toca 0 filas sin error', () => {
    const t = entrar(VENDEDOR);
    expect(db(t, { tabla: 'degasa_roles', op: 'insert', valores: { name: 'Hack', is_admin: true } }).code).toBe('42501');
    const u = db(t, { tabla: 'degasa_roles', op: 'update', valores: { is_admin: true }, filtros: [{ col: 'id', op: 'eq', val: ROL_VENTAS }], retorno: 'id' });
    expect(u.ok).toBe(true);
    expect(u.data).toEqual([]);
    expect(db(entrar(ADMIN), { tabla: 'degasa_roles', op: 'select', columnas: 'is_admin', filtros: [{ col: 'id', op: 'eq', val: ROL_VENTAS }], unico: 'single' }).data.is_admin).toBe(false);
  });

  it('conectores: el no admin solo ve la fila de grupos excluidos', () => {
    importar('degasa_connectors', [{ key: 'pedidos_sheets_url', label: 'x', value: 'https://secreto' }, { key: 'filtros_grupos_excluidos', label: 'g', value: '["18"]' }]);
    expect(db(entrar(VENDEDOR), { tabla: 'degasa_connectors', op: 'select', columnas: 'key' }).data).toEqual([{ key: 'filtros_grupos_excluidos' }]);
    expect(db(entrar(ADMIN), { tabla: 'degasa_connectors', op: 'select', columnas: 'key' }).data).toHaveLength(2);
  });

  it('historial: cada quien ve y escribe solo lo suyo', () => {
    const tv = entrar(VENDEDOR);
    const ins = db(tv, { tabla: 'degasa_history', op: 'insert', valores: { user_id: VENDEDOR, file_name: 'a.xlsx', duration_ms: 1, row_count: 2, kpis: { x: 1 } }, retorno: 'id', unico: 'single' });
    expect(ins.data).toEqual({ id: 1 });
    expect(db(tv, { tabla: 'degasa_history', op: 'insert', valores: { user_id: ADMIN, file_name: 'b', duration_ms: 1, row_count: 1, kpis: {} } }).code).toBe('42501');
    expect(db(entrar(ADMIN), { tabla: 'degasa_history', op: 'select' }).data).toEqual([]);
    expect(db(tv, { tabla: 'degasa_history', op: 'select', columnas: 'file_name, kpis' }).data).toEqual([{ file_name: 'a.xlsx', kpis: { x: 1 } }]);
  });
});

describe('restricciones y escritura', () => {
  it('identidad local_id, valores por omisión y tipos (bool, número, arreglo) sobreviven el viaje por la hoja', () => {
    const t = entrar(VENDEDOR);
    const a = db(t, { tabla: 'degasa_oportunidades', op: 'insert', valores: { material: '100', condicion: 'CC' }, retorno: 'local_id', unico: 'single' });
    const b = db(t, { tabla: 'degasa_oportunidades', op: 'insert', valores: { material: '200', condicion: 'CC', cantidad_disponible: 5.5 }, retorno: 'local_id', unico: 'single' });
    expect([a.data.local_id, b.data.local_id]).toEqual([1, 2]);
    const r = db(t, { tabla: 'degasa_oportunidades', op: 'select', filtros: [{ col: 'local_id', op: 'eq', val: 2 }], unico: 'single' }).data;
    expect(r).toMatchObject({ material: '200', estado: 'nueva', prioridad: 'media', cantidad_disponible: 5.5, descripcion: '', lote: null });
    expect(typeof r.id).toBe('string');
    db(t, { tabla: 'degasa_reglas_aceptacion', op: 'insert', valores: { dest: 'D1', condiciones: ['CC', 'PNC'] } });
    const regla = db(t, { tabla: 'degasa_reglas_aceptacion', op: 'select', unico: 'single' }).data;
    expect(regla).toMatchObject({ condiciones: ['CC', 'PNC'], activa: true, material: '', estado_material: 'indistinto' });
  });

  it('NOT NULL (23502), columna inexistente (PGRST204 / 42703) y single sin filas (PGRST116)', () => {
    const t = entrar(VENDEDOR);
    expect(db(t, { tabla: 'degasa_oportunidades', op: 'insert', valores: { condicion: 'CC' } }).code).toBe('23502');
    expect(db(t, { tabla: 'degasa_oportunidades', op: 'insert', valores: { material: '1', condicion: 'CC', inventada: 1 } }).code).toBe('PGRST204');
    expect(db(t, { tabla: 'degasa_oportunidades', op: 'select', columnas: 'inventada' }).code).toBe('42703');
    expect(db(t, { tabla: 'degasa_oportunidades', op: 'select', unico: 'single' }).code).toBe('PGRST116');
    expect(db(t, { tabla: 'degasa_oportunidades', op: 'select', unico: 'maybe' }).data).toBeNull();
  });

  it('upsert por clave natural: actualiza la fila existente en vez de duplicarla; ignoreDuplicates la deja igual', () => {
    const t = entrar(VENDEDOR);
    db(t, { tabla: 'degasa_clientes_conocimiento', op: 'upsert', valores: { dest: 'D1', razon_social: 'Uno' }, onConflict: 'dest' });
    const r = db(t, { tabla: 'degasa_clientes_conocimiento', op: 'upsert', valores: { dest: 'D1', razon_social: 'Uno SA' }, onConflict: 'dest', retorno: 'local_id', unico: 'single' });
    expect(r.data).toEqual({ local_id: 1 });
    db(t, { tabla: 'degasa_clientes_conocimiento', op: 'upsert', valores: { dest: 'D1', razon_social: 'NO' }, onConflict: 'dest', ignoreDuplicates: true });
    expect(db(t, { tabla: 'degasa_clientes_conocimiento', op: 'select', columnas: 'dest, razon_social' }).data).toEqual([{ dest: 'D1', razon_social: 'Uno SA' }]);
  });

  it('borrar un módulo borra sus permisos (cascada) y el filtro `or(and(...))` de permisos funciona', () => {
    const ta = entrar(ADMIN);
    db(ta, { tabla: 'degasa_modules', op: 'insert', valores: [{ key: 'm1', label: 'M1' }, { key: 'm2', label: 'M2' }] });
    db(ta, { tabla: 'degasa_permissions', op: 'insert', valores: [
      { subject_type: 'role', subject_id: ROL_VENTAS, module_key: 'm1', scope: 'module' },
      { subject_type: 'user', subject_id: VENDEDOR, module_key: 'm2', scope: 'module' },
      { subject_type: 'role', subject_id: 'otro', module_key: 'm2', scope: 'module' },
    ] });
    const or = `and(subject_type.eq.role,subject_id.eq.${ROL_VENTAS}),and(subject_type.eq.user,subject_id.eq."${VENDEDOR}")`;
    const mios = db(entrar(VENDEDOR), { tabla: 'degasa_permissions', op: 'select', columnas: 'module_key', or: [or], orden: [{ col: 'module_key', asc: true }] });
    expect(mios.data).toEqual([{ module_key: 'm1' }, { module_key: 'm2' }]);
    expect(db(ta, { tabla: 'degasa_permissions', op: 'insert', valores: { subject_type: 'role', subject_id: ROL_VENTAS, module_key: 'm1', scope: 'module' } }).code).toBe('23505');
    db(ta, { tabla: 'degasa_modules', op: 'delete', filtros: [{ col: 'key', op: 'eq', val: 'm1' }] });
    expect(db(ta, { tabla: 'degasa_permissions', op: 'select', columnas: 'module_key' }).data.map((r: any) => r.module_key)).toEqual(['m2', 'm2']);
  });

  it('si alguien reordenó las columnas en la hoja, un insert respeta el orden de la hoja (no desalinea valores)', () => {
    const t = entrar(ADMIN);
    db(t, { tabla: 'degasa_modules', op: 'insert', valores: { key: 'a', label: 'A', sort_order: 1 } });
    sim.hojas.degasa_modules = sim.hojas.degasa_modules.map((f) => [f[2], f[0], f[1]]); // sort_order, key, label
    sim.cache.clear();
    db(t, { tabla: 'degasa_modules', op: 'insert', valores: { key: 'b', label: 'B', sort_order: 2 } });
    sim.cache.clear();
    expect(db(t, { tabla: 'degasa_modules', op: 'select', orden: [{ col: 'sort_order', asc: true }] }).data).toEqual([
      { key: 'a', label: 'A', sort_order: 1 }, { key: 'b', label: 'B', sort_order: 2 },
    ]);
    expect(sim.hojas.degasa_modules[2]).toEqual([2, 'b', 'B']);
  });

  it('una escritura se ve de inmediato aunque la tabla estuviera en caché (versión por tabla)', () => {
    const t = entrar(ADMIN);
    db(t, { tabla: 'degasa_modules', op: 'insert', valores: { key: 'a', label: 'A' } });
    expect(db(t, { tabla: 'degasa_modules', op: 'select', columnas: 'label' }).data).toEqual([{ label: 'A' }]); // queda en caché
    db(t, { tabla: 'degasa_modules', op: 'update', valores: { label: 'B' }, filtros: [{ col: 'key', op: 'eq', val: 'a' }] });
    expect(db(t, { tabla: 'degasa_modules', op: 'select', columnas: 'label' }).data).toEqual([{ label: 'B' }]);
  });
});

describe('propuestas de precio (costo protegido)', () => {
  const propuesta = (over: Record<string, unknown> = {}) => ({ material: '100', concepto: 'oferta', condicion: 'CC', lote: '', costo_al_enviar: 10, precio_calculado: 12, precio_propuesto: 12, estado: 'enviado', solicitado_por: VENDEDOR, ...over });

  it('checks y reglas: solo a su nombre, precio > costo, una sola pendiente por material/concepto/condición/lote', () => {
    const t = entrar(VENDEDOR);
    expect(db(t, { tabla: 'degasa_precio_propuesta', op: 'insert', valores: propuesta({ solicitado_por: ADMIN }) }).code).toBe('42501');
    expect(db(t, { tabla: 'degasa_precio_propuesta', op: 'insert', valores: propuesta({ precio_propuesto: 9 }) }).code).toBe('23514');
    expect(db(t, { tabla: 'degasa_precio_propuesta', op: 'insert', valores: propuesta({ estado: 'autorizado' }) }).code).toBe('42501');
    expect(db(t, { tabla: 'degasa_precio_propuesta', op: 'insert', valores: propuesta() }).ok).toBe(true);
    expect(db(t, { tabla: 'degasa_precio_propuesta', op: 'insert', valores: propuesta() }).code).toBe('23505');
  });

  it('el costo no se lee directo (ni el admin); el RPC lo da solo a quien puede verlo', () => {
    const tv = entrar(VENDEDOR);
    db(tv, { tabla: 'degasa_precio_propuesta', op: 'insert', valores: propuesta() });
    expect(db(tv, { tabla: 'degasa_precio_propuesta', op: 'select', columnas: '*' }).code).toBe('42501');
    expect(db(entrar(ADMIN), { tabla: 'degasa_precio_propuesta', op: 'select', columnas: 'material, costo_al_enviar' }).code).toBe('42501');
    expect(post({ accion: 'rpc', token: tv, fn: 'degasa_precio_propuestas' }).data[0].costo_al_enviar).toBeNull(); // rol sin ver_costo
    expect(post({ accion: 'rpc', token: entrar(ADMIN), fn: 'degasa_precio_propuestas' }).data[0].costo_al_enviar).toBe(10);
  });
});

describe('proxy de datos', () => {
  it('sin sesión no hay datos; un conector desconocido se rechaza', () => {
    expect(get('datos/pedidos_sheets_url', { action: 'relacion' }).status).toBe(401);
    expect(get('datos/otra_cosa', { token: entrar(ADMIN) }).status).toBe(404);
  });
});
