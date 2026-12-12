// "Crear tamaño en masa" (Fórmulas): cuando llega un tamaño nuevo (p. ej. 10 ml) crea esa presentación en todos
// los perfumes que todavía no la tienen, con la receta de Contabilidad → Costo por frasco:
//   esencia del perfume + alcohol + fijador, en las cantidades de ese tamaño; costo de esa tabla; precio que se escribe.
// Las fórmulas se crean INACTIVAS: se prenden después con Activar / Inactivar por tamaño.
// No toca fórmulas que ya existen, inventario ni pedidos. Por defecto solo perfumes visibles en la tienda;
// los ocultos solo si se pide (incluirOcultos), porque suelen ser viejos o repetidos (2026-12-12, decisión del dueño).
const costoFrasco = require('./costoFrasco');
const { mlDe } = require('./descuentoMayor');

const ML_EN_NOMBRE = /(\d+(?:[.,]\d+)?)(\s*)ml\b/i;
// Componentes que no son la esencia del perfume (además del alcohol y el fijador)
const NO_ESENCIA = /^(envase|frasco|tapa|sticker|etiqueta|caja|bolsa|roll|bala|v[aá]lvula)/i;
// Repetidos que el personal marcó con "NO FUNCIONA" en el nombre: salen desmarcados
const NO_FUNCIONA = /no\s*funciona/i;

function falla(mensaje) {
  return Object.assign(new Error(mensaje), { status: 400 });
}

function leerMl(v) {
  const ml = Number(String(v ?? '').replace(',', '.'));
  return Number.isFinite(ml) && ml > 0 && ml <= 1000 ? ml : null;
}

const mismoMl = (a, b) => a != null && b != null && Math.abs(a - b) < 0.001;
const textoMl = (ml) => String(ml).replace('.', ',');

/** Receta y costo del tamaño según Costo por frasco (guardado). null si ese tamaño no está. */
async function recetaDe(sql, ml) {
  const cfg = await costoFrasco.leer(sql);
  if (!cfg) return null;
  const receta = (cfg.tamanos || []).find((t) => mismoMl(Number(t.ml), ml));
  if (!receta) return null;
  const calc = costoFrasco.calcular(cfg).tamanos.find((t) => mismoMl(t.ml, ml));
  return {
    esencia_g: Number(receta.esencia_g) || 0,
    alcohol_ml: Number(receta.alcohol_ml) || 0,
    fijador_g: Number(receta.fijador_g) || 0,
    costo: calc ? calc.usdt : null,
  };
}

/** El alcohol y el fijador que usan las fórmulas (el más usado de cada uno). */
async function alcoholYFijador(sql) {
  const rows = await sql`
    SELECT p.id, p.nombre, count(*)::int AS veces
    FROM formula_componentes fc JOIN productos p ON p.id = fc.materia_prima_id
    WHERE p.nombre ILIKE '%alcohol%' OR p.nombre ILIKE '%fijador%'
    GROUP BY p.id, p.nombre ORDER BY veces DESC`;
  const alcohol = rows.find((r) => /alcohol/i.test(r.nombre)) || null;
  const fijador = rows.find((r) => /fijador/i.test(r.nombre)) || null;
  return { alcohol, fijador };
}

/** ¿Este componente es la esencia del perfume? (no alcohol, fijador, envase ni piezas sueltas) */
const esEsencia = (c) => !/alcohol|fijador/i.test(c.nombre) && !NO_ESENCIA.test(String(c.nombre || '').trim())
  && !/^(unidad|und|u)$/i.test(String(c.unidad || '').trim());

/**
 * Arma el plan sin escribir nada: qué se crearía, quién ya lo tiene y quién se salta (y por qué).
 * Lanza error 400 si el tamaño no está en Costo por frasco o falta el alcohol/fijador.
 */
async function planear(sql, mlEntrada, { incluirOcultos = false } = {}) {
  const ml = leerMl(mlEntrada);
  if (ml == null) throw falla('Escribe un tamaño válido en ml');
  const receta = await recetaDe(sql, ml);
  if (!receta) {
    throw falla(`El ${textoMl(ml)} ml no está en Contabilidad → Costo por frasco. Agrégalo ahí primero con su receta y su frasco.`);
  }
  if (!(receta.esencia_g > 0)) throw falla(`La receta del ${textoMl(ml)} ml no tiene esencia. Revísala en Costo por frasco.`);
  const { alcohol, fijador } = await alcoholYFijador(sql);
  if (receta.alcohol_ml > 0 && !alcohol) throw falla('No encontré el alcohol en las fórmulas actuales');
  if (receta.fijador_g > 0 && !fijador) throw falla('No encontré el fijador en las fórmulas actuales');

  const formulas = await sql`
    SELECT f.id, f.producto_terminado_id, f.nombre, f.activo, p.nombre AS perfume,
      COALESCE(p.visible_en_catalogo, TRUE) AS visible
    FROM formulas f JOIN productos p ON p.id = f.producto_terminado_id
    WHERE f.producto_terminado_id IS NOT NULL
      AND (${incluirOcultos} OR COALESCE(p.visible_en_catalogo, TRUE))
    ORDER BY f.producto_terminado_id, f.id`;
  const componentes = await sql`
    SELECT fc.formula_id, fc.materia_prima_id, fc.unidad, p.nombre
    FROM formula_componentes fc JOIN productos p ON p.id = fc.materia_prima_id`;
  const compsDe = new Map();
  for (const c of componentes) {
    if (!compsDe.has(c.formula_id)) compsDe.set(c.formula_id, []);
    compsDe.get(c.formula_id).push(c);
  }

  const porPerfume = new Map();
  for (const f of formulas) {
    if (!porPerfume.has(f.producto_terminado_id)) porPerfume.set(f.producto_terminado_id, []);
    porPerfume.get(f.producto_terminado_id).push(f);
  }

  const crear = [];
  const saltados = [];
  let yaTienen = 0;
  for (const [productoId, lista] of porPerfume) {
    const perfume = lista[0].perfume;
    const oculto = !lista[0].visible;
    if (lista.some((f) => mismoMl(mlDe(f.nombre), ml))) { yaTienen += 1; continue; }
    // Fórmula modelo: la activa más reciente con tamaño en el nombre (si no hay activa, la más reciente)
    const conMl = lista.filter((f) => mlDe(f.nombre) != null);
    const modelo = [...conMl].reverse().find((f) => f.activo) || conMl[conMl.length - 1];
    if (!modelo) { saltados.push({ producto_id: productoId, perfume, oculto, motivo: 'Ninguna fórmula tiene el tamaño en el nombre' }); continue; }
    // Esencia: la del modelo; si no queda clara, la de todas sus fórmulas
    let esencias = [...new Set((compsDe.get(modelo.id) || []).filter(esEsencia).map((c) => c.materia_prima_id))];
    if (esencias.length !== 1) {
      esencias = [...new Set(lista.flatMap((f) => compsDe.get(f.id) || []).filter(esEsencia).map((c) => c.materia_prima_id))];
    }
    if (esencias.length !== 1) {
      saltados.push({ producto_id: productoId, perfume, oculto, motivo: esencias.length ? `Tiene ${esencias.length} posibles esencias` : 'No se encontró su esencia' });
      continue;
    }
    const nombre = modelo.nombre.replace(ML_EN_NOMBRE, (_, _n, espacio) => `${textoMl(ml)}${espacio}ml`);
    if (!mismoMl(mlDe(nombre), ml)) { saltados.push({ producto_id: productoId, perfume, oculto, motivo: 'No se pudo armar el nombre' }); continue; }
    crear.push({ producto_id: productoId, perfume, oculto, nombre, esencia_id: esencias[0], marcado: !NO_FUNCIONA.test(`${perfume} ${nombre}`) });
  }
  saltados.sort((a, b) => String(a.perfume).localeCompare(String(b.perfume)));
  return { ml, receta, alcohol, fijador, crear, saltados, ya_tienen: yaTienen };
}

/**
 * Tamaños de Costo por frasco y cuántos perfumes no tienen cada uno (para los botones de la pantalla):
 * faltan = visibles en la tienda; faltan_ocultos = ocultos aparte. sin_receta = tamaños que ya tienen fórmulas
 * pero no están en Costo por frasco (no se pueden usar aquí hasta agregarlos ahí).
 */
async function tamanosParaCrear(sql) {
  const cfg = await costoFrasco.leer(sql);
  const tamanos = (cfg?.tamanos || []).map((t) => Number(t.ml)).filter((ml) => ml > 0).sort((a, b) => a - b);
  const rows = await sql`SELECT f.producto_terminado_id, f.nombre, COALESCE(p.visible_en_catalogo, TRUE) AS visible
    FROM formulas f JOIN productos p ON p.id = f.producto_terminado_id WHERE f.producto_terminado_id IS NOT NULL`;
  const perfumes = new Map();
  for (const f of rows) {
    if (!perfumes.has(f.producto_terminado_id)) perfumes.set(f.producto_terminado_id, { visible: f.visible, mls: [] });
    perfumes.get(f.producto_terminado_id).mls.push(mlDe(f.nombre));
  }
  const lista = [...perfumes.values()];
  const conTamano = new Map();
  for (const p of lista) {
    for (const ml of new Set(p.mls.filter((x) => x != null))) conTamano.set(ml, (conTamano.get(ml) || 0) + 1);
  }
  const sinReceta = [...conTamano.entries()]
    .filter(([ml]) => !tamanos.some((t) => mismoMl(t, ml)))
    .map(([ml, n]) => ({ ml, perfumes: n }))
    .sort((a, b) => a.ml - b.ml);
  return {
    costo_frasco_guardado: !!cfg,
    perfumes_visibles: lista.filter((p) => p.visible).length,
    perfumes_ocultos: lista.filter((p) => !p.visible).length,
    tamanos: tamanos.map((ml) => {
      const faltan = lista.filter((p) => !p.mls.some((x) => mismoMl(x, ml)));
      return { ml, faltan: faltan.filter((p) => p.visible).length, faltan_ocultos: faltan.filter((p) => !p.visible).length };
    }),
    sin_receta: sinReceta,
  };
}

/** Resumen para la pantalla (no escribe nada). */
async function vistaPrevia(sql, ml, opciones = {}) {
  const p = await planear(sql, ml, opciones);
  return {
    ml: p.ml,
    receta: p.receta,
    alcohol: p.alcohol?.nombre || null,
    fijador: p.fijador?.nombre || null,
    a_crear: p.crear.length,
    ya_tienen: p.ya_tienen,
    ejemplos: p.crear.slice(0, 3).map((c) => c.nombre),
    incluye_ocultos: !!opciones.incluirOcultos,
    lista: p.crear.map((c) => ({ producto_id: c.producto_id, perfume: c.perfume, nombre: c.nombre, oculto: c.oculto, marcado: c.marcado }))
      .sort((x, y) => String(x.perfume).localeCompare(String(y.perfume))),
    saltados: p.saltados,
  };
}

/**
 * Crea las fórmulas (inactivas) en dos inserciones. Devuelve cuántas creó y las que saltó.
 * opciones.productoIds = solo esos perfumes (los marcados en la pantalla); sin la lista, todos menos los "NO FUNCIONA".
 */
async function crear(sql, mlEntrada, precioEntrada, opciones = {}) {
  const precio = Number(String(precioEntrada ?? '').replace(',', '.'));
  if (!Number.isFinite(precio) || precio <= 0) throw falla('Escribe un precio de venta mayor que 0');
  const p = await planear(sql, mlEntrada, opciones);
  if (opciones.productoIds !== undefined) {
    if (!Array.isArray(opciones.productoIds) || !opciones.productoIds.length) throw falla('Marca al menos un perfume');
    const elegidos = new Set(opciones.productoIds.map(Number));
    p.crear = p.crear.filter((c) => elegidos.has(c.producto_id));
  } else {
    p.crear = p.crear.filter((c) => c.marcado);
  }
  if (!p.crear.length) return { ml: p.ml, creadas: 0, ya_tienen: p.ya_tienen, saltados: p.saltados };

  const n = p.crear.length;
  const nuevas = await sql`
    INSERT INTO formulas (producto_terminado_id, nombre, costo, precio_venta, activo)
    SELECT * FROM unnest(
      ${p.crear.map((c) => c.producto_id)}::int[],
      ${p.crear.map((c) => c.nombre)}::text[],
      ${Array(n).fill(p.receta.costo)}::numeric[],
      ${Array(n).fill(precio)}::numeric[],
      ${Array(n).fill(false)}::boolean[]
    )
    RETURNING id, producto_terminado_id`;
  const formulaDe = new Map(nuevas.map((f) => [f.producto_terminado_id, f.id]));

  const filas = [];
  for (const c of p.crear) {
    const formulaId = formulaDe.get(c.producto_id);
    if (!formulaId) continue;
    filas.push([formulaId, c.esencia_id, p.receta.esencia_g, 'g']);
    if (p.receta.alcohol_ml > 0) filas.push([formulaId, p.alcohol.id, p.receta.alcohol_ml, 'ml']);
    if (p.receta.fijador_g > 0) filas.push([formulaId, p.fijador.id, p.receta.fijador_g, 'g']);
  }
  await sql`
    INSERT INTO formula_componentes (formula_id, materia_prima_id, cantidad, unidad)
    SELECT * FROM unnest(
      ${filas.map((f) => f[0])}::int[],
      ${filas.map((f) => f[1])}::int[],
      ${filas.map((f) => f[2])}::numeric[],
      ${filas.map((f) => f[3])}::text[]
    )`;
  return { ml: p.ml, creadas: nuevas.length, ya_tienen: p.ya_tienen, saltados: p.saltados };
}

// ---------------------------------------------------------------------------
// "Crear todos los tamaños" de UN perfume (2026-12-12): sirve también para uno nuevo sin ninguna fórmula.
// Se elige el perfume, su esencia y el precio de cada tamaño; receta y costo salen de Costo por frasco.
// ---------------------------------------------------------------------------

/** Perfumes (primero los que no tienen fórmulas), esencias y tamaños con precio sugerido (el más usado). */
async function datosPerfume(sql) {
  const cfg = await costoFrasco.leer(sql);
  const productos = await sql`
    SELECT p.id, p.nombre, COALESCE(p.visible_en_catalogo, TRUE) AS visible,
      EXISTS (SELECT 1 FROM inventario i JOIN almacenes a ON a.id = i.almacen_id WHERE i.producto_id = p.id AND a.tipo = 'venta') AS en_venta,
      EXISTS (SELECT 1 FROM inventario i JOIN almacenes a ON a.id = i.almacen_id WHERE i.producto_id = p.id AND a.es_materia_prima) AS en_materia,
      EXISTS (SELECT 1 FROM formula_componentes fc WHERE fc.materia_prima_id = p.id) AS es_componente
    FROM productos p ORDER BY p.nombre`;
  const formulas = await sql`SELECT id, producto_terminado_id, nombre, precio_venta, activo FROM formulas WHERE producto_terminado_id IS NOT NULL ORDER BY id`;
  const componentes = await sql`
    SELECT f.producto_terminado_id, fc.materia_prima_id, fc.unidad, p.nombre
    FROM formula_componentes fc JOIN formulas f ON f.id = fc.formula_id JOIN productos p ON p.id = fc.materia_prima_id`;

  const mlsDe = new Map();
  const precios = new Map(); // ml -> precio -> { activas, todas }
  for (const f of formulas) {
    if (!mlsDe.has(f.producto_terminado_id)) mlsDe.set(f.producto_terminado_id, []);
    const ml = mlDe(f.nombre);
    mlsDe.get(f.producto_terminado_id).push(ml);
    const precio = Number(f.precio_venta);
    if (ml == null || !(precio > 0)) continue;
    if (!precios.has(ml)) precios.set(ml, new Map());
    const m = precios.get(ml);
    const v = m.get(precio) || { activas: 0, todas: 0 };
    v.todas += 1;
    if (f.activo) v.activas += 1;
    m.set(precio, v);
  }
  const esenciasDe = new Map();
  for (const c of componentes) {
    if (!esEsencia(c)) continue;
    if (!esenciasDe.has(c.producto_terminado_id)) esenciasDe.set(c.producto_terminado_id, new Set());
    esenciasDe.get(c.producto_terminado_id).add(c.materia_prima_id);
  }
  const precioMasUsado = (ml) => {
    const l = [...(precios.get(ml) || new Map()).entries()].sort((a, b) => b[1].activas - a[1].activas || b[1].todas - a[1].todas);
    return l.length ? l[0][0] : null;
  };
  const esMateria = (p) => /^esc\.|alcohol|fijador/i.test(p.nombre) || NO_ESENCIA.test(String(p.nombre || '').trim());

  const perfumes = productos
    .filter((p) => mlsDe.has(p.id) || (p.en_venta && !p.es_componente && !esMateria(p)))
    .map((p) => {
      const es = [...(esenciasDe.get(p.id) || [])];
      const mls = mlsDe.get(p.id) || [];
      return {
        id: p.id, nombre: p.nombre, oculto: !p.visible, formulas: mls.length,
        mls: [...new Set(mls.filter((x) => x != null))], esencia_id: es.length === 1 ? es[0] : null,
      };
    })
    .sort((a, b) => (a.formulas > 0) - (b.formulas > 0));
  // Un perfume con los dos almacenes no es esencia (ni la suya propia)
  const idsPerfumes = new Set(perfumes.map((p) => p.id));
  return {
    perfumes,
    esencias: productos
      .filter((p) => (p.es_componente || p.en_materia) && !idsPerfumes.has(p.id) && esEsencia({ nombre: p.nombre }))
      .map((p) => ({ id: p.id, nombre: p.nombre })),
    tamanos: (cfg?.tamanos || [])
      .filter((t) => Number(t.ml) > 0 && Number(t.esencia_g) > 0)
      .map((t) => ({
        ml: Number(t.ml), esencia_g: Number(t.esencia_g), alcohol_ml: Number(t.alcohol_ml) || 0,
        fijador_g: Number(t.fijador_g) || 0, precio_sugerido: precioMasUsado(Number(t.ml)),
      }))
      .sort((a, b) => a.ml - b.ml),
  };
}

/** Crea los tamaños elegidos de un perfume. datos: { producto_id, esencia_id, tamanos: [{ ml, precio_venta }], activar } */
async function crearDePerfume(sql, datos) {
  const productoId = Number(datos?.producto_id);
  const esenciaId = Number(datos?.esencia_id);
  if (!Number.isInteger(productoId) || productoId <= 0) throw falla('Elige el perfume');
  if (!Number.isInteger(esenciaId) || esenciaId <= 0) throw falla('Elige la esencia del perfume');
  if (!Array.isArray(datos.tamanos) || !datos.tamanos.length) throw falla('Marca al menos un tamaño');
  const info = await datosPerfume(sql);
  const perfume = info.perfumes.find((p) => p.id === productoId);
  if (!perfume) throw falla('Ese producto no es un perfume con almacén de venta');
  if (!info.esencias.some((e) => e.id === esenciaId)) throw falla('Esa materia prima no es una esencia');

  const { alcohol, fijador } = await alcoholYFijador(sql);
  const modelo = (await sql`SELECT nombre FROM formulas WHERE producto_terminado_id = ${productoId} ORDER BY activo DESC NULLS LAST, id DESC`)
    .find((f) => mlDe(f.nombre) != null);
  const filas = [];
  const comps = [];
  for (const t of datos.tamanos) {
    const ml = leerMl(t?.ml);
    if (ml == null) throw falla('Tamaño inválido');
    const precio = Number(String(t.precio_venta ?? '').replace(',', '.'));
    if (!Number.isFinite(precio) || precio <= 0) throw falla(`Escribe el precio del ${textoMl(ml)} ml`);
    if (perfume.mls.some((x) => mismoMl(x, ml))) throw falla(`Este perfume ya tiene el ${textoMl(ml)} ml`);
    if (filas.some((f) => mismoMl(f.ml, ml))) throw falla(`El ${textoMl(ml)} ml está repetido`);
    const receta = await recetaDe(sql, ml);
    if (!receta || !(receta.esencia_g > 0)) throw falla(`El ${textoMl(ml)} ml no tiene receta en Contabilidad → Costo por frasco`);
    if (receta.alcohol_ml > 0 && !alcohol) throw falla('No encontré el alcohol en las fórmulas actuales');
    if (receta.fijador_g > 0 && !fijador) throw falla('No encontré el fijador en las fórmulas actuales');
    const nombre = modelo
      ? modelo.nombre.replace(ML_EN_NOMBRE, (_, _n, espacio) => `${textoMl(ml)}${espacio}ml`)
      : `${String(perfume.nombre).trim()} Presentación ${textoMl(ml)} ml`;
    if (!mismoMl(mlDe(nombre), ml)) throw falla('El nombre del perfume ya trae un tamaño en ml: corrígelo en Productos');
    filas.push({ ml, nombre, precio, costo: receta.costo });
    comps.push([nombre, esenciaId, receta.esencia_g, 'g']);
    if (receta.alcohol_ml > 0) comps.push([nombre, alcohol.id, receta.alcohol_ml, 'ml']);
    if (receta.fijador_g > 0) comps.push([nombre, fijador.id, receta.fijador_g, 'g']);
  }
  // Todo en una sola consulta: o se crean las fórmulas con sus componentes, o nada
  const creadas = await sql`
    WITH nuevas AS (
      INSERT INTO formulas (producto_terminado_id, nombre, costo, precio_venta, activo)
      SELECT ${productoId}::int, x.nombre, x.costo, x.precio, ${datos.activar === true}::boolean
      FROM unnest(${filas.map((f) => f.nombre)}::text[], ${filas.map((f) => f.costo)}::numeric[], ${filas.map((f) => f.precio)}::numeric[]) AS x(nombre, costo, precio)
      RETURNING id, nombre
    ), partes AS (
      INSERT INTO formula_componentes (formula_id, materia_prima_id, cantidad, unidad)
      SELECT n.id, c.materia, c.cantidad, c.unidad
      FROM unnest(${comps.map((c) => c[0])}::text[], ${comps.map((c) => c[1])}::int[], ${comps.map((c) => c[2])}::numeric[], ${comps.map((c) => c[3])}::text[]) AS c(nombre, materia, cantidad, unidad)
      JOIN nuevas n ON n.nombre = c.nombre
    )
    SELECT id, nombre FROM nuevas ORDER BY id`;
  return { perfume: perfume.nombre, oculto: perfume.oculto, activas: datos.activar === true, creadas };
}

module.exports = { tamanosParaCrear, vistaPrevia, crear, planear, datosPerfume, crearDePerfume };
