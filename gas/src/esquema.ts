// ---------------------------------------------------------------------------
// esquema.ts · Tablas `degasa_*` que antes vivían en Postgres (Supabase) y ahora son pestañas del Sheet "DB".
// Copiado del esquema real (information_schema) para que el comportamiento sea el mismo: tipos, NOT NULL, valores por omisión, identidades,
// llaves primarias y únicas. Formato de cada columna: `nombre:tipo` + `!` (not null) + `=default` + `#` (identidad).
// ---------------------------------------------------------------------------

export type TipoCol = 'text' | 'num' | 'bool' | 'json' | 'fecha';

export interface Columna {
  nombre: string;
  tipo: TipoCol;
  noNulo: boolean;
  /** Valor por omisión ya resuelto en cada inserción. */
  porOmision: (() => unknown) | null;
  identidad: boolean;
}

/** Quién puede leer / escribir. `invitado`: cualquier usuario de la lista. `admin`: solo administradores. `propio`: filas con su `user_id`. */
export type Regla = 'invitado' | 'admin' | 'propio' | 'propio-o-admin' | 'nadie';

export interface DefTabla {
  nombre: string;
  columnas: Columna[];
  pk: string[];
  unicos: string[][];
  leer: Regla;
  insertar: Regla;
  modificar: Regla;
  borrar: Regla;
}

const ESPECIFICACION: Record<string, { cols: string; pk: string[]; unicos?: string[][]; leer: Regla; escribir: Regla; insertar?: Regla; modificar?: Regla; borrar?: Regla }> = {
  degasa_allowed_users: { cols: 'email:text! | added_at:timestamptz!=now() | note:text | role_id:uuid | display_name:text | zonas_manual:_text | datos_override:jsonb', pk: ['email'], leer: 'invitado', escribir: 'admin' },
  degasa_clientes_conocimiento: { cols: "id:uuid!=gen_random_uuid() | local_id:int8!# | dest:text! | razon_social:text!='' | condiciones_aceptadas:_text!='{}' | caducidad_minima_dias:int4 | descuento_habitual_pct:numeric | contacto_nombre:text!='' | contacto_telefono:text!='' | contacto_correo:text!='' | canal_preferido:text!='' | notas_comerciales:text!='' | actualizado_en:timestamptz!=now() | actualizado_por:text!='' | estado_material:text!='indistinto' | activa:bool!=true", pk: ['id'], unicos: [['dest'], ['local_id']], leer: 'invitado', escribir: 'invitado' },
  degasa_connectors: { cols: 'key:text! | label:text! | value:text | updated_at:timestamptz!=now() | updated_by:text', pk: ['key'], leer: 'invitado', escribir: 'admin' },
  degasa_history: { cols: 'id:int8!# | user_id:uuid! | file_name:text! | processed_at:timestamptz!=now() | duration_ms:int4! | row_count:int4! | kpis:jsonb! | created_at:timestamptz!=now() | r2_key:text', pk: ['id'], leer: 'propio', escribir: 'propio' },
  degasa_interacciones: { cols: "id:uuid!=gen_random_uuid() | local_id:int8!# | dest:text!='' | oportunidad_id:int8 | material:text | tipo:text! | resumen:text!='' | fecha:timestamptz!=now() | creado_por:text!=''", pk: ['id'], unicos: [['local_id']], leer: 'invitado', escribir: 'invitado' },
  degasa_logs: { cols: 'id:int8!# | user_id:uuid! | at:timestamptz!=now() | level:text! | event:text! | detail:text', pk: ['id'], leer: 'propio-o-admin', escribir: 'propio', modificar: 'nadie', borrar: 'admin' },
  degasa_modules: { cols: 'key:text! | label:text! | sort_order:int4!=0', pk: ['key'], leer: 'invitado', escribir: 'admin' },
  degasa_observaciones: { cols: "id:uuid!=gen_random_uuid() | local_id:int8!# | dest:text! | material:text | texto:text!='' | creado_en:timestamptz!=now() | creado_por:text!=''", pk: ['id'], unicos: [['local_id']], leer: 'invitado', escribir: 'invitado' },
  degasa_ofertas: { cols: "id:uuid!=gen_random_uuid() | local_id:int8!# | oportunidad_id:int8 | dest:text! | razon_social:text!='' | material:text! | lote:text | condicion:text! | fecha_caducidad:date | cantidad_ofertada:numeric!=0 | cantidad_aceptada:numeric | precio_ofertado:numeric!=0 | precio_lista:numeric | fecha_oferta:timestamptz!=now() | fecha_respuesta:timestamptz | resultado:text!='pendiente' | motivo_rechazo:text | comentario:text!='' | creado_por:text!='' | estatus:text | pedido:text | solicitante:text | centro_pedido:text | almacen_pedido:text | material_solicitado:text | centro_origen:text | almacen_origen:text | condicion_texto:text | ejecutivo:text | zona:text | lote_aceptado:text | historial:jsonb!='[]' | updated_at:timestamptz!=now()", pk: ['id'], unicos: [['local_id']], leer: 'invitado', escribir: 'invitado' },
  degasa_oportunidades: { cols: "id:uuid!=gen_random_uuid() | local_id:int8!# | material:text! | descripcion:text!='' | lote:text | centro:text | condicion:text! | cantidad_disponible:numeric!=0 | fecha_caducidad:date | precio_oferta:numeric!=0 | estado:text!='nueva' | responsable:text!='' | prioridad:text!='media' | creada_en:timestamptz!=now() | actualizada_en:timestamptz!=now() | cerrada_en:timestamptz | cantidad_colocada:numeric!=0 | notas:text!=''", pk: ['id'], unicos: [['local_id']], leer: 'invitado', escribir: 'invitado' },
  degasa_permissions: { cols: "id:uuid!=gen_random_uuid() | subject_type:text! | subject_id:text! | module_key:text! | scope:text! | item_key:text!='' | allowed:bool!=true | created_at:timestamptz!=now()", pk: ['id'], unicos: [['subject_type', 'subject_id', 'module_key', 'scope', 'item_key']], leer: 'invitado', escribir: 'admin' },
  degasa_precio_condicion: { cols: 'status:text! | incluida:bool!=false | pct_cede:numeric!=0.08 | margen_min:numeric!=0.08 | updated_by:text | updated_at:timestamptz!=now()', pk: ['status'], leer: 'invitado', escribir: 'admin' },
  degasa_precio_margen_min: { cols: "ambito:text! | clave:text! | condicion:text!='' | margen_min:numeric! | updated_by:text | updated_at:timestamptz!=now()", pk: ['ambito', 'clave', 'condicion'], leer: 'invitado', escribir: 'admin' },
  degasa_precio_markdown: { cols: "sector:text!='*' | combinacion:text! | tramo_cc:text!='' | pct_cede:numeric! | margen_min:numeric! | updated_by:text | updated_at:timestamptz!=now()", pk: ['sector', 'combinacion', 'tramo_cc'], leer: 'invitado', escribir: 'admin' },
  degasa_precio_politica: { cols: 'sector:text! | margen_min:numeric! | margen_objetivo:numeric! | updated_by:text | updated_at:timestamptz!=now()', pk: ['sector'], leer: 'invitado', escribir: 'admin' },
  // Insertar / actualizar: reglas propias (solicitante, estado) en db.ts → validarPropuesta.
  degasa_precio_propuesta: { cols: "id:uuid!=gen_random_uuid() | material:text! | concepto:text! | condicion:text!='' | lote:text!='' | costo_al_enviar:numeric! | precio_calculado:numeric! | precio_propuesto:numeric! | estado:text!='borrador' | solicitado_por:text | solicitado_en:timestamptz!=now() | autorizado_por:text | autorizado_en:timestamptz | comentario:text | base_al_enviar:numeric | lotes_enviados:jsonb | precio_enviado:numeric | archivo_autorizacion:text | vigente_desde:date | vigente_hasta:date", pk: ['id'], leer: 'invitado', escribir: 'invitado' },
  degasa_reglas_aceptacion: { cols: "id:uuid!=gen_random_uuid() | local_id:int8!# | dest:text! | material:text!='' | condiciones:_text!='{}' | estado_material:text!='indistinto' | caducidad_minima_meses:numeric | activa:bool!=true | notas:text!='' | actualizado_en:timestamptz!=now() | actualizado_por:text!=''", pk: ['id'], unicos: [['dest', 'material'], ['local_id']], leer: 'invitado', escribir: 'invitado' },
  degasa_roles: { cols: 'id:uuid!=gen_random_uuid() | name:text! | is_admin:bool!=false | created_at:timestamptz!=now() | restringir_zona:bool!=false | ver_costo:bool!=true | ver_precio_otras_zonas:bool!=true | condiciones_permitidas:_text | caducidad_max_meses:jsonb | ver_regla_cc_1032:bool!=true', pk: ['id'], unicos: [['name']], leer: 'invitado', escribir: 'admin' },
  degasa_settings: { cols: 'user_id:uuid! | short_expiry_days:int4!=30 | low_stock_threshold:int4!=10 | updated_at:timestamptz!=now()', pk: ['user_id'], leer: 'propio', escribir: 'propio' },
  degasa_traslados: { cols: "id:uuid!=gen_random_uuid() | local_id:int8!# | oferta_id:int8 | pedido:text!='' | destinatario:text!='' | razon_social:text!='' | ejecutivo:text!='' | zona:text!='' | material:text! | descripcion:text!='' | cantidad:numeric!=0 | um:text!='' | centro_origen:text!='' | almacen_origen:text!='' | centro_destino:text!='' | almacen_destino:text!='' | condicion:text!='' | lote:text!='' | comentarios:text!='' | destinatarios_correo:jsonb!='[]' | estatus:text!='preparado' | creado_en:timestamptz!=now() | creado_por:text!='' | solicitado_en:timestamptz | solicitado_por:text | base_libre:numeric | base_transito:numeric | base_leido_en:text | en_curso_cant:numeric | en_curso_leido_en:text | recibido_cant:numeric | recibido_leido_en:text | nota_revision:text | updated_at:timestamptz!=now()", pk: ['id'], unicos: [['local_id']], leer: 'invitado', escribir: 'invitado' },
};

/** Relaciones para los `select` con tabla incrustada (`degasa_roles(name)`): tabla → { tabla incrustada: [columna local, columna remota] }. */
export const RELACIONES: Record<string, Record<string, [string, string]>> = {
  degasa_allowed_users: { degasa_roles: ['role_id', 'id'] },
};

function tipoDe(udt: string): TipoCol {
  if (udt === 'bool') return 'bool';
  if (udt === 'int4' || udt === 'int8' || udt === 'numeric') return 'num';
  if (udt === 'jsonb' || udt.startsWith('_')) return 'json';
  if (udt === 'date' || udt === 'timestamptz') return 'fecha';
  return 'text';
}

function porOmisionDe(txt: string | undefined): (() => unknown) | null {
  if (txt === undefined) return null;
  if (txt === 'now()') return () => new Date().toISOString();
  if (txt === 'gen_random_uuid()') return () => Utilities.getUuid();
  if (txt === 'true' || txt === 'false') { const b = txt === 'true'; return () => b; }
  if (txt === "'{}'" || txt === "'[]'") return () => [];
  const m = txt.match(/^'(.*)'$/);
  if (m) { const s = m[1]; return () => s; }
  const n = Number(txt);
  if (!isNaN(n)) return () => n;
  throw new Error('Valor por omisión no soportado: ' + txt);
}

function parsear(nombre: string): DefTabla {
  const e = ESPECIFICACION[nombre];
  const columnas = e.cols.split('|').map((s) => {
    const t = s.trim();
    const m = t.match(/^([a-z0-9_]+):([a-z0-9_]+)(!?)(?:=(.*?))?(#?)$/);
    if (!m) throw new Error('Columna mal escrita en ' + nombre + ': ' + t);
    return { nombre: m[1], tipo: tipoDe(m[2]), noNulo: m[3] === '!', porOmision: porOmisionDe(m[4]), identidad: m[5] === '#' };
  });
  return {
    nombre, columnas, pk: e.pk, unicos: e.unicos ?? [],
    leer: e.leer, insertar: e.insertar ?? e.escribir, modificar: e.modificar ?? e.escribir, borrar: e.borrar ?? e.escribir,
  };
}

let cacheEsquema: Record<string, DefTabla> | null = null;

/** Definición de una tabla; lanza si no existe (lista blanca: nada fuera de aquí se puede leer ni escribir). */
export function tabla(nombre: string): DefTabla {
  if (!cacheEsquema) {
    cacheEsquema = {};
    for (const n of Object.keys(ESPECIFICACION)) cacheEsquema[n] = parsear(n);
  }
  const t = cacheEsquema[nombre];
  if (!t) throw errorDb('42P01', 'La tabla "' + nombre + '" no existe.', 404);
  return t;
}

export function nombresDeTablas(): string[] {
  return Object.keys(ESPECIFICACION);
}

/** Error con la misma forma que los de PostgREST (code + message), para que el cliente los trate igual que antes. */
export interface ErrorDb { code: string; message: string; status: number }
export function errorDb(code: string, message: string, status = 400): ErrorDb & Error {
  const e = new Error(message) as ErrorDb & Error;
  e.code = code;
  e.status = status;
  return e;
}
