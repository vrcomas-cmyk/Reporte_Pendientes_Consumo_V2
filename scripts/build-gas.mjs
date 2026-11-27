// Empaqueta el gateway (gas/src/*.ts) en UN archivo para Apps Script: gas/dist/Code.js + appsscript.json.
// Apps Script no tiene módulos: se genera ESM con esbuild y se quita el `export {...}` final, así las funciones de entrada quedan como declaraciones
// globales (doGet, doPost, configurar, revisarSnapshots) que el editor y los triggers sí ven.
//   node scripts/build-gas.mjs        → luego `npx clasp push` desde gas/dist (ver docs/copia-apps-script.md)
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const ENTRADAS = ['doGet', 'doPost', 'configurar', 'revisarSnapshots'];

mkdirSync('gas/dist', { recursive: true });
const res = await build({
  entryPoints: ['gas/src/main.ts'],
  bundle: true,
  format: 'esm',
  target: 'es2019',
  platform: 'neutral',
  write: false,
  legalComments: 'none',
  charset: 'utf8',
});
let codigo = res.outputFiles[0].text;
const exportFinal = /\nexport\s*\{([^}]*)\};?\s*$/;
const m = codigo.match(exportFinal);
if (!m) throw new Error('No se encontró el export final del paquete.');
// Un nombre renombrado por esbuild (`doGet2 as doGet`) se vuelve a exponer con su nombre original.
const alias = m[1].split(',').map((s) => s.trim()).filter(Boolean).map((s) => s.split(/\s+as\s+/)).filter(([a, b]) => b && a !== b);
codigo = codigo.replace(exportFinal, '\n') + alias.map(([a, b]) => `function ${b}() { return ${a}.apply(this, arguments); }\n`).join('');
for (const f of ENTRADAS) {
  // Exactamente una declaración global: dos (un módulo interno con el mismo nombre) harían que una pise a la otra.
  const n = (codigo.match(new RegExp(`(^|\\n)function ${f}\\(`, 'g')) || []).length;
  if (n !== 1) throw new Error(`La función de entrada ${f} aparece ${n} veces en el paquete (debe ser 1).`);
}
writeFileSync('gas/dist/Code.js', '// Generado por scripts/build-gas.mjs — NO editar a mano (fuente: gas/src).\n' + codigo);
copyFileSync('gas/appsscript.json', 'gas/dist/appsscript.json');
console.log(`gas/dist/Code.js: ${(readFileSync('gas/dist/Code.js').length / 1024).toFixed(0)} KB`);
