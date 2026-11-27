// Copia las tablas `degasa_*` de Supabase al Sheet "DB" del gateway (una sola vez, o cada vez que quieras refrescar la copia de pruebas).
// Solo LEE de Supabase. En el gateway REEMPLAZA el contenido de cada tabla importada.
//
//   SUPABASE_URL=https://xxxx.supabase.co SUPABASE_SERVICE_ROLE_KEY=... GATEWAY_URL=https://script.google.com/macros/s/.../exec IMPORT_SECRET=... \
//     node scripts/importar-desde-supabase.mjs [--sin-logs] [--solo=tabla1,tabla2]
//
// · `user_id` (UUID de Supabase Auth) se convierte al correo del usuario: en el gateway el id del usuario ES su correo.
// · IMPORT_SECRET lo imprime `configurar()` en el registro de ejecución del Apps Script.
const TABLAS = [
  'degasa_roles', 'degasa_modules', 'degasa_allowed_users', 'degasa_permissions', 'degasa_connectors',
  'degasa_precio_politica', 'degasa_precio_markdown', 'degasa_precio_condicion', 'degasa_precio_margen_min', 'degasa_precio_propuesta',
  'degasa_oportunidades', 'degasa_interacciones', 'degasa_clientes_conocimiento', 'degasa_observaciones', 'degasa_ofertas',
  'degasa_reglas_aceptacion', 'degasa_traslados', 'degasa_settings', 'degasa_history', 'degasa_logs',
];
const CON_USER_ID = new Set(['degasa_settings', 'degasa_history', 'degasa_logs']);
const PAGINA = 1000;

const env = (k) => {
  const v = process.env[k];
  if (!v) { console.error(`Falta la variable ${k}.`); process.exit(1); }
  return v.replace(/\/+$/, '');
};
const SUPABASE_URL = env('SUPABASE_URL');
const KEY = env('SUPABASE_SERVICE_ROLE_KEY');
const GATEWAY_URL = env('GATEWAY_URL');
const IMPORT_SECRET = env('IMPORT_SECRET');
const args = process.argv.slice(2);
const solo = args.find((a) => a.startsWith('--solo='))?.slice(7).split(',').filter(Boolean);
const tablas = TABLAS.filter((t) => (!solo || solo.includes(t)) && !(t === 'degasa_logs' && args.includes('--sin-logs')));

const cab = { apikey: KEY, Authorization: `Bearer ${KEY}` };

async function leerTabla(tabla) {
  const filas = [];
  for (let desde = 0; ; desde += PAGINA) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${tabla}?select=*`, { headers: { ...cab, Range: `${desde}-${desde + PAGINA - 1}`, 'Range-Unit': 'items' } });
    if (!res.ok) throw new Error(`${tabla}: HTTP ${res.status} ${await res.text()}`);
    const lote = await res.json();
    filas.push(...lote);
    if (lote.length < PAGINA) return filas;
  }
}

async function correosPorId() {
  const mapa = new Map();
  for (let pagina = 1; ; pagina++) {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/admin/users?page=${pagina}&per_page=1000`, { headers: cab });
    if (!res.ok) throw new Error(`auth/users: HTTP ${res.status}`);
    const { users = [] } = await res.json();
    for (const u of users) if (u.email) mapa.set(u.id, u.email.toLowerCase());
    if (users.length < 1000) return mapa;
  }
}

async function importar(tabla, filas) {
  const res = await fetch(GATEWAY_URL, { method: 'POST', body: JSON.stringify({ accion: 'importar', secreto: IMPORT_SECRET, tabla, filas }), redirect: 'follow' });
  const d = await res.json().catch(() => null);
  if (!d?.ok) throw new Error(`${tabla}: ${d?.error ?? `HTTP ${res.status}`}`);
  return d.filas;
}

const correos = tablas.some((t) => CON_USER_ID.has(t)) ? await correosPorId() : new Map();
let fallas = 0;
for (const tabla of tablas) {
  try {
    let filas = await leerTabla(tabla);
    if (CON_USER_ID.has(tabla)) {
      const sinCorreo = filas.filter((f) => !correos.has(f.user_id)).length;
      filas = filas.filter((f) => correos.has(f.user_id)).map((f) => ({ ...f, user_id: correos.get(f.user_id) }));
      if (sinCorreo) console.warn(`  ${tabla}: ${sinCorreo} fila(s) de usuarios que ya no existen se omiten.`);
    }
    if (tabla === 'degasa_allowed_users') filas = filas.map((f) => ({ ...f, email: String(f.email).toLowerCase() }));
    console.log(`${tabla}: ${await importar(tabla, filas)} fila(s)`);
  } catch (e) {
    fallas++;
    console.error(`✗ ${e instanceof Error ? e.message : String(e)}`);
  }
}
process.exit(fallas ? 1 : 0);
