// @ts-nocheck
// ---------------------------------------------------------------------------
// libros.ts · Lectura de los libros de Drive (Seg. de pedidos, disponibilidad, condición, comodato y facturación trimestral).
// Viene de docs/apps-script-pedidos.gs (ahora vive DENTRO del gateway: sin salto UrlFetch ni token entre scripts) con estas mejoras:
//   · Hojas crudas y facturación se leen con la Sheets API (Values.get/batchGet), sin abrir el modelo completo del libro en cada bloque.
//   · Facturación: solo las columnas usadas (rangos contiguos), fechas como número de serie (sin Utilities.formatDate por fila), y los renglones con
//     cantidad, importe Y presupuesto en 0 se descartan antes de normalizar textos.
//   · Metadatos por libro en UNA propiedad por archivo (antes una por versión: se acumulaban hacia el tope de 500 KB de Script Properties).
//   · `nombre` del libro en cada bloque (antes llegaba vacío cuando la validación venía de caché).
//   · Snapshots: el libro completo ya procesado se guarda comprimido en Drive (_cache_json) y se sirve de una sola vez (ver snapshots.ts).
// ---------------------------------------------------------------------------
// =========================================================================
// GOOGLE APPS SCRIPT - LECTURA INCREMENTAL DE CARPETA DRIVE POR CHUNKS
// =========================================================================
// Respuesta compacta: las filas viajan como arreglos planos y los nombres de
// columna se envian una sola vez (`columnas`). El cliente arma los objetos.
//
// IMPORTANTE: al editar este codigo hay que crear una NUEVA VERSION en
// Implementar > Administrar implementaciones, si no el /exec sigue sirviendo
// el codigo anterior.

// Carpeta de Drive que contiene los libros "1Q 2024", "2Q 2024", etc.
export const CARPETA_ID = "1D3hAlfOLXw7jGUIbPYdm_5yGKaaehGsd";
const DEFAULT_CHUNK_SIZE = 5000;
const MAX_CHUNK_SIZE = 20000;
const CACHE_MANIFIESTO_SEG = 60;
const CACHE_MAPEO_SEG = 300;

// Libros de relacion (se leen crudos, sin transformar). El cliente los pide por
// `clave`, nunca por fileId. `hojas: null` = solo la primera hoja del libro.
// Las pestañas de Inv_Condicion son las mismas que lee el sugeridor de Python
// (FUENTES_DISPONIBLES + HOJAS_ADICIONALES); "Codigos" no se lee.
export const LIBROS_RELACION = {
  disponibilidad: {
    id: "1VZ56C3OaWVG6SeJ0Ch6l9WLNlyNwokAS9q2yFssBSPY",
    hojas: null
  },
  pedidos: {
    id: "1N8t02WrkR-X7E26aGhsWPCkKmXzJRch30ZP9jvED_f0",
    hojas: null
  },
  condicion: {
    id: "14Urzz33cW-4Brva6dbKBfRNFYUfx7Z0pzrUVMsQf7nI",
    hojas: ["Corta caducidad", "Lento mov", "Cosmopark", "Sustituto", "PNC", "Caduco", "Revision", "Revision2"]
  },
  // Pedidos YBFD (entrega de comodato) y ZBRE (devolucion), export SAP. Se lee la PRIMERA pestana del libro (sin depender de su gid ni de su nombre,
  // que cambian cuando alguien recrea la pestana). Para fijar una concreta, agregar `gid: <numero>`: si ya no existe, se usa la primera.
  comodato: {
    id: "1PmPyTJGIlujBIfK2dbzReV62A3VKm6-yw9wt8L_kMNQ",
    hojas: null
  }
};

// Campos leidos de la hoja (el orden define el mapeo de columnas).
const CAMPOS = ["Fecha", "Cliente", "Material", "Descripcion", "Cantidad"];

// Columnas de salida: las filas se agrupan por Mes + Cliente + Material y la
// Cantidad se suma. El cliente termina de unir los chunks de cada libro.
const COLUMNAS_SALIDA = ["Mes", "Cliente", "Material", "Descripcion", "Cantidad"];

// Alias de encabezado (ya normalizados) por campo, y columna de respaldo
// (indice base 0) cuando ningun alias coincide: B, D, H, I, J.
const ALIAS_COLUMNAS = {
  Fecha:       { alias: ["fecha", "fecha factura", "fecha de factura"], respaldo: 3 },
  Cliente:     { alias: ["cliente", "razon social", "nombre cliente", "cliente razon social"], respaldo: 1 },
  Material:    { alias: ["material", "codigo", "codigo material"], respaldo: 7 },
  Descripcion: { alias: ["descripcion", "texto material", "descripcion material"], respaldo: 8 },
  Cantidad:    { alias: ["cantidad", "cant", "cant."], respaldo: 9 }
};

// ---------------------------------------------------------------------------
// Manifiesto
// ---------------------------------------------------------------------------

export function obtenerManifiestoCacheado(idCarpeta, omitirCache) {
  var cache = CacheService.getScriptCache();
  var clave = "manifest_" + idCarpeta;

  if (!omitirCache) {
    var guardado = cache.get(clave);
    if (guardado) {
      return JSON.parse(guardado);
    }
  }

  var manifiesto = obtenerManifiesto(idCarpeta);
  try {
    cache.put(clave, JSON.stringify(manifiesto), CACHE_MANIFIESTO_SEG);
  } catch (error) {
    // Cache lleno o valor muy grande: se ignora, solo se pierde la optimizacion.
  }
  return manifiesto;
}

function obtenerManifiesto(idCarpeta) {
  var carpeta = DriveApp.getFolderById(idCarpeta);
  var archivos = carpeta.getFilesByType(MimeType.GOOGLE_SHEETS);
  var libros = [];

  while (archivos.hasNext()) {
    var archivo = archivos.next();
    var periodo = _parsearPeriodo(archivo.getName());

    if (!periodo) {
      continue;
    }

    libros.push({
      id: archivo.getId(),
      nombre: archivo.getName(),
      trimestre: periodo.trimestre,
      anio: periodo.anio,
      periodo: periodo.trimestre + "Q " + periodo.anio,
      orden: periodo.anio * 10 + periodo.trimestre,
      ultimaModificacion: archivo.getLastUpdated().toISOString(),
      chunkSize: DEFAULT_CHUNK_SIZE
    });
  }

  libros.sort(function(a, b) {
    return a.orden - b.orden;
  });

  return {
    ok: true,
    carpetaId: idCarpeta,
    generadoEn: new Date().toISOString(),
    libros: libros,
    relacion: obtenerManifiestoRelacion()
  };
}

// Por cada libro de relacion: ultima modificacion y las hojas que existen
// (con su total de filas de datos). Una hoja de la lista que no existe se omite.
export function obtenerManifiestoRelacion() {
  return Object.keys(LIBROS_RELACION).map(function(clave) {
    var def = LIBROS_RELACION[clave];
    // Un libro que esta cuenta no puede abrir (p. ej. sin compartir) se omite: no debe tumbar a los demas.
    try {
      var archivo = DriveApp.getFileById(def.id);
      // Lectura fresca: deja listos en cache los metadatos que usaran las paginas de esta descarga.
      var hojas = metaHojasRelacion(clave, true).map(function(h) {
        return { nombre: h.nombre, totalRows: h.totalRows };
      });

      return {
        clave: clave,
        nombre: archivo.getName(),
        ultimaModificacion: archivo.getLastUpdated().toISOString(),
        chunkSize: DEFAULT_CHUNK_SIZE,
        hojas: hojas
      };
    } catch (error) {
      return null;
    }
  }).filter(function(libro) { return libro !== null; });
}

export function _hojasPermitidas(ss, def) {
  var todas = ss.getSheets();

  // Libro con una pestana concreta: se identifica por su gid (el nombre puede cambiar). Si esa pestana ya no existe (se borro o se recreo), se usa la
  // primera: devolver cero hojas dejaba el libro "sincronizado" pero vacio, sin avisar.
  if (def.gid !== undefined && def.gid !== null) {
    var concreta = todas.filter(function(hoja) {
      return hoja.getSheetId() === def.gid;
    });
    return concreta.length ? concreta : todas.slice(0, 1);
  }
  if (!def.hojas) {
    return todas.slice(0, 1);
  }
  return todas.filter(function(hoja) {
    return def.hojas.indexOf(hoja.getName()) !== -1;
  });
}

// ---------------------------------------------------------------------------
// Hoja cruda (libros de relacion): encabezados y valores tal como se ven.
// ---------------------------------------------------------------------------

// Metadatos de las hojas de un libro de relacion (nombre, filas, columnas): se recuerdan 2 min para que las paginas de una misma descarga no abran
// el libro completo cada vez (antes: SpreadsheetApp.openById por pagina, 1-3 s fijos).
const CACHE_META_HOJAS_SEG = 120;
export function metaHojasRelacion(clave, fresco) {
  var def = LIBROS_RELACION[clave];
  if (!def) throw new Error("Libro no soportado: " + clave);
  var cache = CacheService.getScriptCache();
  var k = "meta_rel_" + clave;
  if (!fresco) {
    var g = cache.get(k);
    if (g) return JSON.parse(g);
  }
  var meta = _hojasPermitidas(SpreadsheetApp.openById(def.id), def).map(function(h) {
    return { nombre: h.getName(), totalRows: Math.max(h.getLastRow() - 1, 0), columnas: Math.max(h.getLastColumn(), 1) };
  });
  try { cache.put(k, JSON.stringify(meta), CACHE_META_HOJAS_SEG); } catch (e) { /* solo se pierde la optimizacion */ }
  return meta;
}

export function _colALetra(n) {
  var s = "";
  while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/** Filas tal como se ven (equivalente a getDisplayValues) de un rango, rellenadas al ancho pedido (la API recorta celdas vacias al final). */
export function _leerVisible(idLibro, hoja, filaIni, numFilas, numCols) {
  if (numFilas <= 0) return [];
  var rango = "'" + hoja.replace(/'/g, "''") + "'!A" + filaIni + ":" + _colALetra(numCols) + (filaIni + numFilas - 1);
  var resp = Sheets.Spreadsheets.Values.get(idLibro, rango, { valueRenderOption: "FORMATTED_VALUE" });
  var valores = resp.values || [];
  var out = new Array(numFilas);
  for (var i = 0; i < numFilas; i++) {
    var f = valores[i] || [];
    var fila = new Array(numCols);
    for (var j = 0; j < numCols; j++) fila[j] = f[j] === undefined || f[j] === null ? "" : String(f[j]);
    out[i] = fila;
  }
  return out;
}

export function obtenerHojaCruda(params) {
  var def = LIBROS_RELACION[params.libro];
  if (!def) throw new Error("Libro no soportado: " + params.libro);
  var meta = metaHojasRelacion(params.libro, false).filter(function(h) { return h.nombre === params.hoja; })[0];
  if (!meta) throw new Error("Hoja no soportada: " + params.hoja);

  var offset = Math.max(parseInt(params.offset || "0", 10) || 0, 0);
  var limit = Math.min(Math.max(parseInt(params.limit || DEFAULT_CHUNK_SIZE, 10) || DEFAULT_CHUNK_SIZE, 1), MAX_CHUNK_SIZE);
  var totalRows = meta.totalRows;
  var base = {
    ok: true,
    libro: params.libro,
    hoja: meta.nombre,
    columnas: _leerVisible(def.id, meta.nombre, 1, 1, meta.columnas)[0],
    offset: offset,
    limit: limit,
    totalRows: totalRows,
    nextOffset: null,
    rows: []
  };
  if (totalRows === 0 || offset >= totalRows) return base;

  var numRows = Math.min(limit, totalRows - offset);
  // FORMATTED_VALUE: fechas y numeros llegan como texto, sin reinterpretar (igual que antes con getDisplayValues).
  var datos = _leerVisible(def.id, meta.nombre, offset + 2, numRows, meta.columnas);
  // Solo se descartan las filas totalmente vacias (las de continuacion se conservan: Revision hereda el Material de la fila de arriba en el cliente).
  base.rows = datos.filter(function(fila) { return !_filaVacia(fila); });
  base.nextOffset = offset + numRows < totalRows ? offset + numRows : null;
  return base;
}

// ---------------------------------------------------------------------------
// Chunk
// ---------------------------------------------------------------------------

export function obtenerChunk(params) {
  var fileId = params.fileId;

  if (!fileId) {
    throw new Error("Falta fileId.");
  }

  var offset = Math.max(parseInt(params.offset || "0", 10) || 0, 0);
  var limit = Math.min(
    Math.max(parseInt(params.limit || DEFAULT_CHUNK_SIZE, 10) || DEFAULT_CHUNK_SIZE, 1),
    MAX_CHUNK_SIZE
  );

  var archivo = DriveApp.getFileById(fileId);

  if (!_perteneceACarpeta(archivo, CARPETA_ID)) {
    throw new Error("El archivo no pertenece a la carpeta configurada.");
  }

  var nombre = archivo.getName();
  var periodo = _parsearPeriodo(nombre);
  var etiquetaPeriodo = periodo ? periodo.trimestre + "Q " + periodo.anio : nombre;
  var base = {
    ok: true,
    fileId: fileId,
    nombre: nombre,
    periodo: etiquetaPeriodo,
    columnas: COLUMNAS_SALIDA,
    offset: offset,
    limit: limit
  };

  var ss = SpreadsheetApp.openById(fileId);
  var hoja = ss.getSheets()[0];
  var lastRow = hoja.getLastRow();
  var totalRows = Math.max(lastRow - 1, 0);

  base.totalRows = totalRows;

  if (totalRows === 0 || offset >= totalRows) {
    base.nextOffset = null;
    base.rows = [];
    return base;
  }

  var mapeo = _obtenerMapeo(hoja, fileId, archivo.getLastUpdated().getTime());
  var maxCol = Math.max.apply(null, mapeo) + 1;
  var startRow = offset + 2; // fila 1 = encabezados
  var numRows = Math.min(limit, totalRows - offset);
  var datos = hoja.getRange(startRow, 1, numRows, maxCol).getValues();
  var zona = Session.getScriptTimeZone();
  var grupos = {};
  var rows = [];

  for (var i = 0; i < datos.length; i++) {
    var fila = datos[i];

    if (_filaVacia(fila)) {
      continue;
    }

    var mes = _normalizarFecha(fila[mapeo[0]], zona).slice(0, 7);
    var cliente = _texto(fila[mapeo[1]]);
    var material = _texto(fila[mapeo[2]]);
    var clave = mes + "|¦|" + cliente + "|¦|" + material;
    var existente = grupos[clave];

    if (existente) {
      existente[4] += _numero(fila[mapeo[4]]);
      if (!existente[3]) {
        existente[3] = _texto(fila[mapeo[3]]);
      }
    } else {
      existente = [mes, cliente, material, _texto(fila[mapeo[3]]), _numero(fila[mapeo[4]])];
      grupos[clave] = existente;
      rows.push(existente);
    }
  }

  base.nextOffset = offset + numRows < totalRows ? offset + numRows : null;
  base.rows = rows;
  return base;
}

// Devuelve los indices de columna (base 0) de CAMPOS, en el mismo orden.
// Se resuelve por nombre de encabezado y se cachea por archivo + version.
function _obtenerMapeo(hoja, fileId, version) {
  var cache = CacheService.getScriptCache();
  var clave = "mapeo_" + fileId + "_" + version;
  var guardado = cache.get(clave);

  if (guardado) {
    return JSON.parse(guardado);
  }

  var ultimaColumna = Math.max(hoja.getLastColumn(), 1);
  var encabezados = hoja.getRange(1, 1, 1, ultimaColumna).getValues()[0].map(_normalizarEncabezado);
  var mapeo = CAMPOS.map(function(campo) {
    var def = ALIAS_COLUMNAS[campo];

    for (var i = 0; i < def.alias.length; i++) {
      var idx = encabezados.indexOf(def.alias[i]);
      if (idx !== -1) {
        return idx;
      }
    }
    return def.respaldo;
  });

  try {
    cache.put(clave, JSON.stringify(mapeo), CACHE_MAPEO_SEG);
  } catch (error) {
    // Ignorar: solo se pierde la optimizacion.
  }
  return mapeo;
}

// Todos los Google Sheets bajo la carpeta, incluidas las subcarpetas a cualquier profundidad.
export function _listarSheetsRecursivo(idCarpeta) {
  var salida = [];
  var pendientes = [idCarpeta];
  var vistas = {};

  while (pendientes.length) {
    var id = pendientes.pop();
    if (vistas[id]) continue;
    vistas[id] = true;

    var carpeta = DriveApp.getFolderById(id);
    var archivos = carpeta.getFilesByType(MimeType.GOOGLE_SHEETS);
    while (archivos.hasNext()) salida.push(archivos.next());

    var subs = carpeta.getFolders();
    while (subs.hasNext()) pendientes.push(subs.next().getId());
  }
  return salida;
}

// El archivo esta en la carpeta o en cualquiera de sus subcarpetas (se sube por los padres).
export function _perteneceACarpeta(archivo, idCarpeta) {
  var nivel = [archivo];

  for (var profundidad = 0; profundidad < 10 && nivel.length; profundidad++) {
    var siguiente = [];
    for (var i = 0; i < nivel.length; i++) {
      var padres = nivel[i].getParents();
      while (padres.hasNext()) {
        var padre = padres.next();
        if (padre.getId() === idCarpeta) return true;
        siguiente.push(padre);
      }
    }
    nivel = siguiente;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Normalizacion
// ---------------------------------------------------------------------------

function _normalizarEncabezado(valor) {
  return String(valor == null ? "" : valor)
    .trim()
    .replace(/\s+/g, " ")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

export function _filaVacia(fila) {
  return fila.every(function(celda) {
    return celda === "" || celda === null;
  });
}

function _texto(valor) {
  return valor === null || valor === undefined ? "" : String(valor).trim();
}

// Numero finito o 0. Acepta textos como "$ 1,234.5".
function _numero(valor) {
  if (typeof valor === "number") {
    return isFinite(valor) ? valor : 0;
  }
  if (valor === null || valor === undefined || valor === "") {
    return 0;
  }

  var limpio = String(valor).replace(/[^0-9.,-]/g, "").replace(/,/g, "");
  var n = parseFloat(limpio);
  return isFinite(n) ? n : 0;
}

// Fecha ISO yyyy-MM-dd. Los textos dd/mm/yyyy se leen dia primero y se
// validan; si el dia-primero es imposible (mes > 12) se intenta mes-primero.
function _normalizarFecha(valor, zona) {
  if (valor instanceof Date) {
    return isNaN(valor.getTime()) ? "" : Utilities.formatDate(valor, zona, "yyyy-MM-dd");
  }
  if (valor === null || valor === undefined || valor === "") {
    return "";
  }

  var texto = String(valor).trim();
  var iso = texto.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);

  if (iso) {
    return _armarFechaIso(Number(iso[1]), Number(iso[2]), Number(iso[3])) || "";
  }

  var partes = texto.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/);

  if (partes) {
    var a = Number(partes[1]);
    var b = Number(partes[2]);
    var anio = Number(partes[3]);

    if (anio < 100) {
      anio += 2000;
    }
    return _armarFechaIso(anio, b, a) || _armarFechaIso(anio, a, b) || "";
  }

  return "";
}

function _armarFechaIso(anio, mes, dia) {
  var d = new Date(Date.UTC(anio, mes - 1, dia));

  if (d.getUTCFullYear() !== anio || d.getUTCMonth() !== mes - 1 || d.getUTCDate() !== dia) {
    return null;
  }
  return anio + "-" + ("0" + mes).slice(-2) + "-" + ("0" + dia).slice(-2);
}

export function _parsearPeriodo(nombre) {
  var match = String(nombre).match(/\b([1-4])\s*Q\s*(20\d{2})\b/i);

  if (!match) {
    match = String(nombre).match(/\bQ\s*([1-4])\s*(20\d{2})\b/i);
  }

  if (!match) {
    return null;
  }

  return {
    trimestre: parseInt(match[1], 10),
    anio: parseInt(match[2], 10)
  };
}

// ---------------------------------------------------------------------------
// FACTURACION DESDE LOS LIBROS TRIMESTRALES (App_Edu "Seg. de pedidos")
// ---------------------------------------------------------------------------
// Reemplaza las pestañas "Resumen_Fac" y "Fac_Mensual_CAM" del Sheet del reporte: ambas son la SUMA por
// mes de los libros trimestrales de la carpeta (verificado contra el reporte: mismas cantidades e importes
// en 01/2024, 03/2024 y 09/2026). El script solo agrega por bloque; el cliente une los bloques y los libros.
//
//   ?action=fac_manifest
//       -> { ok, libros: [{ id, nombre, periodo, orden, ultimaModificacion, totalRows, chunkSize }] }
//   ?action=fac_chunk&fileId=<id>&offset=0&limit=5000
//       -> { ok, columnas, rows, totalRows, nextOffset }   (filas agregadas por clave dentro del bloque)

// Bloques GRANDES: cada llamada paga un costo fijo (abrir el libro, validar la carpeta, leer encabezados) de ~3-5 s; con
// 20,000 filas por bloque son ~45 llamadas para todo el historial en vez de ~180. El tope lo marca MAX_CHUNK_SIZE.
const FAC_CHUNK_SIZE = 10000; // antes 20000: con el libro de ventas vs presupuesto un bloque grande pasaba de los 55 s de la funcion `datos` (502)
// El manifiesto de facturacion se reutiliza unos minutos (costaba ~25 s abrir cada libro para contar sus filas).
const FAC_CACHE_MANIFIESTO_SEG = 300;
// "Fecha Max": dia (aaaa-mm-dd) de la linea MAS RECIENTE de cada fila (cliente + centro + mes). Sin ella la fecha de una fila agregada seria solo
// el mes y "dias sin compra" quedaria desfasado hasta ~30 dias (lo usa el modulo Comodato).
// "Precio Min" / "Precio Max": el menor y el mayor precio unitario (importe / cantidad) de las LINEAS que se sumaron en cada fila. Sin ellas, al
// sumar las lineas de un cliente en el mes se perdia el precio de cada linea (y el minimo/maximo de un material salia mas alto/bajo que el real).
// "Region" y "Gerencia" (de ventas): dimensiones del libro de ventas vs presupuesto ("" si el libro no las trae).
// El PRESUPUESTO no va en las filas de venta: se fija por ejecutivo x sector/grupo de material x grupo de cliente, asi que `fac_chunk` lo
// entrega aparte en `presupuesto`: [mes, region, gerencia, gpoCte, gpoVdor, sector, grupoMaterial, monto] (agregado por bloque).
export const FAC_COLUMNAS = ["Mes", "Solicitante", "Razon Social", "Destinatario", "Material", "Texto Material", "Centro", "Almacen", "Gpo. Cte.", "Gpo. Vdor.", "Cantidad", "Importe", "Precio Min", "Precio Max", "Fecha Max", "Region", "Gerencia"];

// Carpeta de Drive de la facturacion (ventas + presupuesto). Es independiente de CARPETA_ID (libros de Seg. de pedidos).
export const FAC_CARPETA_ID = "1OU-WUd7NQI4HCdlj7RXtcUUTfAN8muMb";
// Campos que pueden faltar en el libro (se entregan vacios / 0): el libro de ventas vs presupuesto no trae almacen.
const FAC_OPCIONALES = { almacen: true, presupuesto: true, gpoVdor: true, texto: true, razon: true, region: true, gerencia: true, sector: true, grupoMat: true };

// Encabezados (ya normalizados) de cada campo del libro. Coincidencia exacta.
const FAC_ALIAS = {
  fecha:        ["fecha", "fecha (mes)"],
  solicitante:  ["solicitante", "cliente"],
  razon:        ["razon social", "nombre_cliente"],
  destinatario: ["destinatario"],
  material:     ["material"],
  texto:        ["texto material", "descripcion material"],
  centro:       ["centro"],
  almacen:      ["almacen"],
  gpoCte:       ["grp. cliente", "gpo. cte.", "grupo cliente", "cve_gpoclientes"],
  gpoVdor:      ["gpo. vdor.", "gpo.vdor.", "cve_gpovendedores"],
  cantidad:     ["cantidad", "cantidad_venta"],
  importe:      ["importe", "ventas totales"],
  presupuesto:  ["presupuesto"],
  region:       ["region"],
  gerencia:     ["gerencia_de_ventas", "gerencia de ventas", "gerencia"],
  sector:       ["sector"],
  grupoMat:     ["grupo_material", "grupo material"]
};

// Carpeta de facturacion: la app la manda en `carpeta` (conector "fac_carpeta_id", via la funcion `datos`, que la pone desde el servidor);
// sin parametro o con un valor que no parezca un ID de Drive se usa FAC_CARPETA_ID.
export function _carpetaFac(params) {
  var c = String((params && params.carpeta) || "").trim();
  return /^[A-Za-z0-9_-]{15,100}$/.test(c) ? c : FAC_CARPETA_ID;
}

export function obtenerManifiestoFacturacion(carpetaId) {
  carpetaId = carpetaId || FAC_CARPETA_ID;
  var cache = CacheService.getScriptCache();
  var guardado = cache.get("fac_manifest_" + carpetaId + "_v7");
  if (guardado) return JSON.parse(guardado);

  // Todos los Sheets de la carpeta Y de sus subcarpetas (Q1, Q2...). Un libro sin "1Q 2024" en el nombre
  // (informacion anexada de meses/anios anteriores) tambien cuenta: orden 0 = va antes de los trimestrales.
  var archivos = _listarSheetsRecursivo(carpetaId);
  var libros = [];

  for (var k = 0; k < archivos.length; k++) {
    var archivo = archivos[k];
    var periodo = _parsearPeriodo(archivo.getName());

    var actualizado = archivo.getLastUpdated();
    var info = _infoLibroFacturacion(archivo.getId(), actualizado.getTime());
    libros.push({
      id: archivo.getId(),
      nombre: archivo.getName(),
      periodo: periodo ? periodo.trimestre + "Q " + periodo.anio : archivo.getName(),
      orden: periodo ? periodo.anio * 10 + periodo.trimestre : 0,
      ultimaModificacion: actualizado.toISOString(),
      totalRows: info.totalRows,
      chunkSize: FAC_CHUNK_SIZE,
      conPrecios: true,
      conFechas: true,
      conDims: true // region/gerencia + presupuesto: la app vuelve a bajar los libros que se guardaron sin ellos
    });
  }
  libros.sort(function(a, b) { return a.orden - b.orden; });

  var resultado = { ok: true, libros: libros };
  try {
    cache.put("fac_manifest_" + carpetaId + "_v7", JSON.stringify(resultado), FAC_CACHE_MANIFIESTO_SEG);
  } catch (error) {
    // Cache lleno: solo se pierde la optimizacion.
  }
  return resultado;
}


// ---------------------------------------------------------------------------
// Bloques de facturacion
// ---------------------------------------------------------------------------

// Metadatos por libro: UNA propiedad por archivo (`fac_info3_<id>`), sobrescrita cuando cambia la version. Guarda lo necesario para leer un bloque
// SIN abrir el libro: nombre de la pestana, total de filas, posicion de cada columna y formato de fecha.
const FAC_INFO_PREFIJO = "fac_info3_";

export function _infoLibroFacturacion(fileId, version) {
  var props = PropertiesService.getScriptProperties();
  var guardado = props.getProperty(FAC_INFO_PREFIJO + fileId);
  if (guardado) {
    var g = JSON.parse(guardado);
    if (g.version === version) return g;
  }
  var ss = SpreadsheetApp.openById(fileId);
  var h = ss.getSheets()[0];
  var totalRows = Math.max(h.getLastRow() - 1, 0);
  var idx = _indicesFacturacion(h);
  var formato = totalRows > 0 ? _formatoFechaLibro(fileId, h.getName(), idx.fecha, totalRows) : "mdy";
  var info = { version: version, totalRows: totalRows, formato: formato, idx: idx, hoja: h.getName(), nombre: ss.getName() };
  try {
    props.setProperty(FAC_INFO_PREFIJO + fileId, JSON.stringify(info));
  } catch (error) {
    // Sin espacio en propiedades: solo se pierde la optimizacion.
  }
  return info;
}

/** Borra las claves viejas `fac_info2_<id>_<version>` (una por cada edicion de cada libro). Se llama desde configurar(). */
export function limpiarPropiedadesViejas() {
  var props = PropertiesService.getScriptProperties();
  var borradas = 0;
  Object.keys(props.getProperties()).forEach(function(k) {
    if (k.indexOf("fac_info2_") === 0) { props.deleteProperty(k); borradas++; }
  });
  return borradas;
}

// Posicion (base 0) de cada campo segun el encabezado del libro; falla si falta alguno obligatorio. -1 = campo opcional ausente.
function _indicesFacturacion(hoja) {
  var encabezados = hoja.getRange(1, 1, 1, Math.max(hoja.getLastColumn(), 1)).getValues()[0].map(_normalizarEncabezado);
  var idx = {};
  Object.keys(FAC_ALIAS).forEach(function(campo) {
    var pos = -1;
    FAC_ALIAS[campo].forEach(function(alias) {
      if (pos === -1) pos = encabezados.indexOf(alias);
    });
    if (pos === -1 && !FAC_OPCIONALES[campo]) throw new Error("Falta la columna '" + FAC_ALIAS[campo][0] + "' en " + hoja.getParent().getName());
    idx[campo] = pos;
  });
  return idx;
}

// Formato de fecha del libro: "fecha" (celdas de fecha reales), "dmy" o "mdy". Se mira la columna COMPLETA: los libros suelen venir ordenados por fecha
// y una muestra de las primeras filas (dias 1-12) no distingue dd/mm de mm/dd. Se calcula una vez por version del libro (queda en la propiedad).
function _formatoFechaLibro(fileId, nombreHoja, iFecha, totalRows) {
  var letra = _colALetra(iFecha + 1);
  var resp = Sheets.Spreadsheets.Values.get(fileId, "'" + nombreHoja.replace(/'/g, "''") + "'!" + letra + "2:" + letra + (totalRows + 1),
    { valueRenderOption: "UNFORMATTED_VALUE", dateTimeRenderOption: "SERIAL_NUMBER" });
  var valores = resp.values || [];
  var dmy = 0;
  var mdy = 0;
  var fechasReales = 0;
  for (var i = 0; i < valores.length; i++) {
    var v = valores[i] && valores[i][0];
    if (_esSerialFecha(v)) { fechasReales++; continue; }
    var p = String(v == null ? "" : v).split(/[\/\-.]/);
    if (p.length < 3) continue;
    if (Number(p[0]) > 12) dmy++;
    if (Number(p[1]) > 12) mdy++;
  }
  return fechasReales > valores.length / 2 ? "fecha" : (dmy > mdy ? "dmy" : "mdy");
}

// Con dateTimeRenderOption SERIAL_NUMBER una celda de fecha llega como numero de dias desde 1899-12-30. Solo se toma como fecha en un rango razonable
// (1954-2119): un numero cualquiera en la columna de fecha sigue el camino de texto, como antes.
function _esSerialFecha(v) {
  return typeof v === "number" && v > 20000 && v < 80000;
}
var _cacheSerial = {};
function _partesDeSerial(v) {
  var dia = Math.floor(v);
  var c = _cacheSerial[dia];
  if (c) return c;
  var d = new Date(Date.UTC(1899, 11, 30) + dia * 86400000);
  var mes = ("0" + (d.getUTCMonth() + 1)).slice(-2);
  c = { mes: mes + "/" + d.getUTCFullYear(), dia: d.getUTCFullYear() + "-" + mes + "-" + ("0" + d.getUTCDate()).slice(-2) };
  _cacheSerial[dia] = c;
  return c;
}

// "Julio 2026" / "julio de 2026" / "Jul-26" -> { mes, anio } (null si no es un mes con nombre). Los libros de ventas vs presupuesto traen el mes asi.
var _MESES_NOMBRE = { enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
  ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, sep: 9, set: 9, oct: 10, nov: 11, dic: 12 };
var _cacheMesNombre = {};
function _mesConNombre(texto) {
  if (Object.prototype.hasOwnProperty.call(_cacheMesNombre, texto)) return _cacheMesNombre[texto];
  var res = null;
  if (/[A-Za-z]/.test(texto)) {
    var t = _normalizarEncabezado(texto);
    var m = t.match(/^([a-z]+)\.?[\s\-\/]*(?:de\s+)?(\d{2,4})$/);
    if (m && _MESES_NOMBRE[m[1]]) {
      var anio = Number(m[2]) < 100 ? Number(m[2]) + 2000 : Number(m[2]);
      res = { mes: _MESES_NOMBRE[m[1]], anio: anio };
    }
  }
  _cacheMesNombre[texto] = res;
  return res;
}

// "MM/AAAA" de la celda de fecha, o "" si no se puede interpretar.
function _mesDeFecha(valor, formato) {
  if (_esSerialFecha(valor)) return _partesDeSerial(valor).mes;
  var texto = String(valor == null ? "" : valor).trim();
  var nombre = _mesConNombre(texto);
  if (nombre) return ("0" + nombre.mes).slice(-2) + "/" + nombre.anio;
  var iso = texto.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return ("0" + Number(iso[2])).slice(-2) + "/" + iso[1];
  var p = texto.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/);
  if (!p) return "";
  var mes = Number(formato === "dmy" ? p[2] : p[1]);
  var anio = Number(p[3]) < 100 ? Number(p[3]) + 2000 : Number(p[3]);
  return mes >= 1 && mes <= 12 ? ("0" + mes).slice(-2) + "/" + anio : "";
}

// "AAAA-MM-DD" de la celda de fecha, o "" si no se puede interpretar (mismas reglas de formato que _mesDeFecha).
function _fechaDeFecha(valor, formato) {
  if (_esSerialFecha(valor)) return _partesDeSerial(valor).dia;
  var texto = String(valor == null ? "" : valor).trim();
  if (_mesConNombre(texto)) return ""; // solo hay mes, no dia
  var iso = texto.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return iso[1] + "-" + ("0" + Number(iso[2])).slice(-2) + "-" + ("0" + Number(iso[3])).slice(-2);
  var p = texto.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/);
  if (!p) return "";
  var mes = Number(formato === "dmy" ? p[2] : p[1]);
  var dia = Number(formato === "dmy" ? p[1] : p[2]);
  var anio = Number(p[3]) < 100 ? Number(p[3]) + 2000 : Number(p[3]);
  if (mes < 1 || mes > 12 || dia < 1 || dia > 31) return "";
  return anio + "-" + ("0" + mes).slice(-2) + "-" + ("0" + dia).slice(-2);
}

/** Lee SOLO las columnas usadas del bloque (rangos contiguos con batchGet), sin abrir el libro. Cada fila queda como arreglo por posicion original;
 *  la posicion `maxCol` queda vacia y es a donde apuntan los campos opcionales ausentes. */
function _leerBloqueFacturacion(fileId, info, offset, numRows) {
  var idx = info.idx;
  var usados = Object.keys(idx).map(function(k) { return idx[k]; }).filter(function(i) { return i >= 0; });
  usados = usados.filter(function(v, i) { return usados.indexOf(v) === i; }).sort(function(a, b) { return a - b; });
  var maxCol = usados[usados.length - 1] + 1;
  var tramos = [];
  usados.forEach(function(c) {
    var ultimo = tramos[tramos.length - 1];
    if (ultimo && c === ultimo[1] + 1) ultimo[1] = c; else tramos.push([c, c]);
  });
  var hoja = "'" + info.hoja.replace(/'/g, "''") + "'!";
  var r1 = offset + 2;
  var r2 = offset + 1 + numRows;
  var resp = Sheets.Spreadsheets.Values.batchGet(fileId, {
    ranges: tramos.map(function(t) { return hoja + _colALetra(t[0] + 1) + r1 + ":" + _colALetra(t[1] + 1) + r2; }),
    valueRenderOption: "UNFORMATTED_VALUE",
    dateTimeRenderOption: "SERIAL_NUMBER"
  });
  var filas = new Array(numRows);
  for (var i = 0; i < numRows; i++) filas[i] = new Array(maxCol + 1).fill("");
  (resp.valueRanges || []).forEach(function(vr, k) {
    var ini = tramos[k][0];
    var vals = vr.values || [];
    for (var i = 0; i < vals.length && i < numRows; i++) {
      var f = vals[i];
      for (var j = 0; j < f.length; j++) filas[i][ini + j] = f[j] === null || f[j] === undefined ? "" : f[j];
    }
  });
  var pos = {};
  Object.keys(idx).forEach(function(k) { pos[k] = idx[k] < 0 ? maxCol : idx[k]; });
  return { filas: filas, pos: pos };
}

/** Agrega un tramo [offset, offset+numRows) del libro. Lo usan los bloques (`fac_chunk`) y el snapshot (libro completo de una vez). */
export function procesarFacturacion(fileId, info, offset, numRows) {
  var leido = _leerBloqueFacturacion(fileId, info, offset, numRows);
  var datos = leido.filas;
  var idx = leido.pos;
  var formato = info.formato;
  var grupos = {};
  var rows = [];
  var ptoMapa = {};
  var ptoRows = [];

  for (var i = 0; i < datos.length; i++) {
    var f = datos[i];
    if (_filaVacia(f)) continue;
    // Renglon sin venta ni presupuesto: no aporta nada; se descarta antes de normalizar textos.
    var cant = _numero(f[idx.cantidad]);
    var imp = _numero(f[idx.importe]);
    var pres = _numero(f[idx.presupuesto]);
    if (cant === 0 && imp === 0 && pres === 0) continue;

    var mes = _mesDeFecha(f[idx.fecha], formato);
    if (!mes) continue;

    // Material sin el 0 inicial (0511010 -> 511010): asi coincide con el resto de los reportes.
    var campos = [mes, _texto(f[idx.solicitante]), _texto(f[idx.razon]), _texto(f[idx.destinatario]), _texto(f[idx.material]).replace(/^0(\d+)$/, "$1"),
      _texto(f[idx.texto]), _texto(f[idx.centro]), _texto(f[idx.almacen]), _texto(f[idx.gpoCte]), _texto(f[idx.gpoVdor])];
    var region = _texto(f[idx.region]);
    var gerencia = _texto(f[idx.gerencia]);
    if (pres !== 0) {
      // Presupuesto agregado por mes + region + gerencia + gpo. cliente + gpo. vendedor + sector + grupo de material.
      var campoPto = [mes, region, gerencia, campos[8], campos[9], _texto(f[idx.sector]), _texto(f[idx.grupoMat])];
      var kp = campoPto.join("¦");
      if (ptoMapa[kp]) ptoMapa[kp][7] += pres;
      else { ptoMapa[kp] = campoPto.concat([pres]); ptoRows.push(ptoMapa[kp]); }
    }
    // Renglon de solo presupuesto (sin venta): no es una factura, no entra a las filas de venta.
    if (cant === 0 && imp === 0) continue;
    // La clave incluye el texto y la razon social: una misma clave con nombres distintos se conserva aparte.
    var clave = campos.join("¦") + "¦" + region + "¦" + gerencia;
    var existente = grupos[clave];
    // Precio unitario de ESTA linea (solo lineas de venta: cantidad e importe positivos); 0 = sin dato.
    var unitario = cant > 0 && imp > 0 ? imp / cant : 0;
    var dia = _fechaDeFecha(f[idx.fecha], formato);

    if (existente) {
      existente[10] += cant;
      existente[11] += imp;
      if (unitario > 0) {
        existente[12] = existente[12] > 0 ? Math.min(existente[12], unitario) : unitario;
        existente[13] = Math.max(existente[13], unitario);
      }
      if (dia > existente[14]) existente[14] = dia; // aaaa-mm-dd compara bien como texto
    } else {
      existente = campos.concat([cant, imp, unitario, unitario, dia, region, gerencia]);
      grupos[clave] = existente;
      rows.push(existente);
    }
  }
  return { rows: rows, presupuesto: ptoRows };
}

/** Valida (una vez por libro, cache 6 h) que el archivo este en la carpeta de facturacion; devuelve la version (ms) y el nombre. */
export function _validarLibroFacturacion(fileId, carpeta, versionCliente) {
  var cacheFac = CacheService.getScriptCache();
  var k = "fac_ok_" + fileId;
  var guardado = cacheFac.get(k);
  if (guardado && versionCliente) return { version: versionCliente, nombre: guardado };
  var archivo = DriveApp.getFileById(fileId);
  if (!_perteneceACarpeta(archivo, carpeta)) throw new Error("El archivo no pertenece a la carpeta configurada.");
  try { cacheFac.put(k, archivo.getName(), 21600); } catch (error) { /* solo se pierde la optimizacion */ }
  return { version: archivo.getLastUpdated().getTime(), nombre: archivo.getName() };
}

export function obtenerChunkFacturacion(params) {
  var fileId = params.fileId;
  if (!fileId) throw new Error("Falta fileId.");
  var val = _validarLibroFacturacion(fileId, _carpetaFac(params), parseInt(params.v || "0", 10) || 0);
  var offset = Math.max(parseInt(params.offset || "0", 10) || 0, 0);
  var limit = Math.min(Math.max(parseInt(params.limit || FAC_CHUNK_SIZE, 10) || FAC_CHUNK_SIZE, 1), MAX_CHUNK_SIZE);
  var info = _infoLibroFacturacion(fileId, val.version);
  var totalRows = info.totalRows;
  var base = { ok: true, fileId: fileId, nombre: val.nombre || info.nombre, columnas: FAC_COLUMNAS, offset: offset, limit: limit, totalRows: totalRows, nextOffset: null, rows: [], presupuesto: [] };
  if (totalRows === 0 || offset >= totalRows) return base;

  var numRows = Math.min(limit, totalRows - offset);
  var res = procesarFacturacion(fileId, info, offset, numRows);
  base.rows = res.rows;
  base.presupuesto = res.presupuesto;
  base.nextOffset = offset + numRows < totalRows ? offset + numRows : null;
  return base;
}
