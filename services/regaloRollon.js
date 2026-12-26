// Campaña "Sube de tamaño" (enero 2027): cada perfume de 100 ml lleva de regalo un roll-on de 7 ml de la
// misma fragancia. Se prende y se apaga sola con las fechas (hora de Venezuela).
// - La tienda y la asesora se enteran por el catálogo (campo `sube_tamano` de cada perfume): no tienen fechas propias.
// - El regalo es una línea más del pedido, de 7 ml y precio 0: así se produce y descuenta esencia, roll-on y costo.
//   Un 7 ml vendido siempre tiene precio, por eso "7 ml a precio 0" = regalo (esRegalo), sin columna nueva.
// - Usa la fórmula de 7 ml aunque esté inactiva (el 7 ml no se vende en la tienda, solo se regala).
// - Si no alcanza la esencia o los envases, no hay regalo; nunca frena la venta del 100 ml.
const { neon } = require('@neondatabase/serverless');
const { mlDe } = require('./descuentoMayor');
const { PENDIENTES_Y_PRODUCIDOS } = require('./productosAgotados');

const sql = neon(process.env.DATABASE_URL);

const DESDE = '2027-01-11';
const HASTA = '2027-01-31'; // incluido
const ML_COMPRA = 100;
const ML_REGALO = 7;
const TOPE_PUBLICO = 20; // la tienda no necesita saber cuántos envases hay

function campanaActiva(ahora = new Date()) {
  // Para probar en local antes de la fecha. En producción no hace nada.
  if (process.env.NODE_ENV !== 'production' && process.env.PROBAR_REGALO === '1') return true;
  const hoy = ahora.toLocaleDateString('en-CA', { timeZone: 'America/Caracas' });
  return hoy >= DESDE && hoy <= HASTA;
}

const esRegalo = (linea) => mlDe(linea?.formula_nombre || linea?.nombre_producto) === ML_REGALO
  && linea?.precio_venta != null && Number(linea.precio_venta) === 0;

/**
 * Esencia y envases LIBRES (lo que hay menos lo apartado por pedidos pendientes sin producir) para el roll-on
 * de cada perfume. Map producto_id -> { formula_id, nombre, costo, esencia_id, esencia_g, esencia_libre,
 * envase_id, envase_u, envase_libre }. Sin esencia o sin envase en la receta, el perfume no tiene regalo.
 */
async function rollonesDe(productIds, sqlClient = sql) {
  const ids = [...new Set((productIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const salida = new Map();
  if (!ids.length) return salida;
  const filas = await sqlClient`
    WITH ${sqlClient.unsafe(PENDIENTES_Y_PRODUCIDOS)},
    regalo AS (
      SELECT DISTINCT ON (producto_terminado_id) id, producto_terminado_id, nombre, costo
      FROM formulas
      WHERE producto_terminado_id = ANY(${ids}) AND nombre ~* '(^|[^0-9.,])7[[:space:]]*ml'
      ORDER BY producto_terminado_id, activo DESC NULLS LAST, id
    ),
    comp AS (
      SELECT r.id AS formula_id, r.producto_terminado_id AS producto_id, r.nombre, r.costo,
             fc.materia_prima_id, fc.cantidad, (mp.nombre ILIKE 'ESC.%INSP%') AS es_esencia
      FROM regalo r
      JOIN formula_componentes fc ON fc.formula_id = r.id AND fc.cantidad > 0
      JOIN productos mp ON mp.id = fc.materia_prima_id
      WHERE mp.nombre ILIKE 'ESC.%INSP%' OR mp.nombre ILIKE 'ROLLON%'
    ),
    hay AS (
      SELECT i.producto_id, SUM(i.stock_fisico - i.stock_comprometido) AS n
      FROM inventario i JOIN almacenes a ON a.id = i.almacen_id
      WHERE a.es_materia_prima IS TRUE AND i.producto_id IN (SELECT materia_prima_id FROM comp)
      GROUP BY i.producto_id
    ),
    apartado AS (
      SELECT fc.materia_prima_id AS producto_id, SUM(fc.cantidad * GREATEST(0, pe.pedidos - COALESCE(pr.hechos, 0))) AS n
      FROM pendientes pe
      LEFT JOIN producidos pr ON pr.pedido_venta_id = pe.pedido_venta_id AND pr.formula_id = pe.formula_id
      JOIN formula_componentes fc ON fc.formula_id = pe.formula_id AND fc.cantidad > 0
      WHERE fc.materia_prima_id IN (SELECT materia_prima_id FROM comp)
      GROUP BY fc.materia_prima_id
    )
    SELECT c.*, COALESCE(h.n, 0) - COALESCE(ap.n, 0) AS libre
    FROM comp c
    LEFT JOIN hay h ON h.producto_id = c.materia_prima_id
    LEFT JOIN apartado ap ON ap.producto_id = c.materia_prima_id
  `;
  const porProducto = new Map();
  for (const f of filas || []) {
    const p = Number(f.producto_id);
    if (!porProducto.has(p)) porProducto.set(p, []);
    porProducto.get(p).push(f);
  }
  porProducto.forEach((comps, p) => {
    const esencias = comps.filter((c) => c.es_esencia);
    const envases = comps.filter((c) => !c.es_esencia);
    if (esencias.length !== 1 || envases.length !== 1) return;
    const [e] = esencias; const [v] = envases;
    salida.set(p, {
      formula_id: Number(e.formula_id), nombre: e.nombre, costo: e.costo,
      esencia_id: Number(e.materia_prima_id), esencia_g: Number(e.cantidad), esencia_libre: Math.max(0, Number(e.libre)),
      envase_id: Number(v.materia_prima_id), envase_u: Number(v.cantidad), envase_libre: Math.max(0, Number(v.libre)),
    });
  });
  return salida;
}

const caben = (libre, usa) => Math.max(0, Math.floor(libre / usa + 1e-9));

/** Lo que ve la tienda por perfume: Map producto_id -> { regalo: { esencia_g, frascos } | null }. null = campaña apagada. */
async function subeTamanoCatalogo(productIds, sqlClient = sql) {
  if (!campanaActiva()) return null;
  const rollones = await rollonesDe(productIds, sqlClient);
  const mapa = new Map();
  rollones.forEach((r, p) => {
    const frascos = Math.min(TOPE_PUBLICO, caben(r.esencia_libre, r.esencia_g), caben(r.envase_libre, r.envase_u));
    if (frascos > 0) mapa.set(p, { esencia_g: r.esencia_g, frascos });
  });
  return mapa;
}

/**
 * Cuántos roll-on tocan. lineas: las que se van a guardar [{ producto_id, cantidad, ml, esencia_id, esencia_g }].
 * Uno por frasco de 100 ml, después de apartar la esencia de todo lo comprado.
 * Devuelve [{ producto_id, cantidad, rollon }].
 */
function calcularRegalos(lineas, rollones) {
  const esencia = new Map(); const envase = new Map();
  rollones.forEach((r) => { esencia.set(r.esencia_id, r.esencia_libre); envase.set(r.envase_id, r.envase_libre); });
  const cien = new Map();
  for (const l of lineas) {
    const cant = Number(l.cantidad) || 0;
    if (esencia.has(l.esencia_id)) esencia.set(l.esencia_id, esencia.get(l.esencia_id) - cant * (Number(l.esencia_g) || 0));
    if (l.ml === ML_COMPRA) cien.set(Number(l.producto_id), (cien.get(Number(l.producto_id)) || 0) + cant);
  }
  const regalos = [];
  cien.forEach((frascos, producto) => {
    const r = rollones.get(producto);
    if (!r) return;
    const cantidad = Math.min(frascos, caben(esencia.get(r.esencia_id), r.esencia_g), caben(envase.get(r.envase_id), r.envase_u));
    if (cantidad < 1) return;
    esencia.set(r.esencia_id, esencia.get(r.esencia_id) - cantidad * r.esencia_g);
    envase.set(r.envase_id, envase.get(r.envase_id) - cantidad * r.envase_u);
    regalos.push({ producto_id: producto, cantidad, rollon: r });
  });
  return regalos;
}

/** Regalos de unas líneas [{ producto_id, formula_id, cantidad }] ANTES de guardarlas en el pedido. */
async function regalosPara(lineas, sqlClient = sql) {
  if (!campanaActiva()) return [];
  const formulas = [...new Set((lineas || []).map((l) => Number(l.formula_id)).filter((n) => Number.isInteger(n) && n > 0))];
  if (!formulas.length) return [];
  const datos = await sqlClient`
    SELECT f.id, f.nombre, e.materia_prima_id AS esencia_id, e.cantidad AS esencia_g
    FROM formulas f
    LEFT JOIN LATERAL (
      SELECT fc.materia_prima_id, fc.cantidad FROM formula_componentes fc JOIN productos mp ON mp.id = fc.materia_prima_id
      WHERE fc.formula_id = f.id AND mp.nombre ILIKE 'ESC.%INSP%' ORDER BY fc.cantidad DESC LIMIT 1
    ) e ON TRUE
    WHERE f.id = ANY(${formulas})
  `;
  const porId = new Map(datos.map((d) => [Number(d.id), d]));
  const completas = lineas.map((l) => {
    const d = porId.get(Number(l.formula_id));
    return { producto_id: Number(l.producto_id), cantidad: Number(l.cantidad), ml: mlDe(d?.nombre), esencia_id: Number(d?.esencia_id), esencia_g: Number(d?.esencia_g) };
  });
  const conCien = completas.filter((l) => l.ml === ML_COMPRA).map((l) => l.producto_id);
  if (!conCien.length) return [];
  return calcularRegalos(completas, await rollonesDe(conCien, sqlClient));
}

/** Guarda los regalos como líneas de precio 0. Si ya hay una sin producir del mismo perfume, le suma. */
async function guardarRegalos(pedidoId, regalos, sqlClient = sql) {
  for (const { producto_id: productoId, cantidad, rollon } of regalos) {
    const sumada = await sqlClient`
      UPDATE pedido_venta_productos SET cantidad = cantidad + ${cantidad}
      WHERE id = (
        SELECT id FROM pedido_venta_productos
        WHERE pedido_venta_id = ${pedidoId} AND formula_id = ${rollon.formula_id} AND precio_venta = 0
          AND orden_produccion_id IS NULL AND COALESCE(produccion_creada, FALSE) = FALSE
        ORDER BY id LIMIT 1)
      RETURNING id`;
    if (sumada[0]) continue;
    await sqlClient`
      INSERT INTO pedido_venta_productos (pedido_venta_id, producto_id, cantidad, costo_unitario, precio_venta, nombre_producto, formula_id, formula_nombre, orden_produccion_id, produccion_creada)
      VALUES (${pedidoId}, ${productoId}, ${cantidad}, ${rollon.costo}, 0, ${rollon.nombre}, ${rollon.formula_id}, ${rollon.nombre}, ${null}, ${false})`;
  }
}

/** Al quitar un 100 ml del pedido (también después de la campaña): se quitan los roll-on de regalo que sobran y no se han producido. */
async function quitarRegalosSobrantes(pedidoId, productoId, sqlClient = sql) {
  const lineas = await sqlClient`
    SELECT id, cantidad, precio_venta, formula_nombre, nombre_producto, orden_produccion_id, produccion_creada
    FROM pedido_venta_productos WHERE pedido_venta_id = ${pedidoId} AND producto_id = ${productoId} ORDER BY id DESC`;
  const regalos = lineas.filter(esRegalo);
  const suma = (ls) => ls.reduce((s, l) => s + (Number(l.cantidad) || 0), 0);
  let sobran = suma(regalos) - suma(lineas.filter((l) => mlDe(l.formula_nombre || l.nombre_producto) === ML_COMPRA));
  for (const l of regalos) {
    if (sobran <= 0) break;
    if (l.orden_produccion_id != null || l.produccion_creada) continue;
    const quita = Math.min(sobran, Number(l.cantidad));
    if (quita >= Number(l.cantidad)) await sqlClient`DELETE FROM pedido_venta_productos WHERE id = ${l.id}`;
    else await sqlClient`UPDATE pedido_venta_productos SET cantidad = cantidad - ${quita} WHERE id = ${l.id}`;
    sobran -= quita;
  }
}

module.exports = { DESDE, HASTA, campanaActiva, esRegalo, subeTamanoCatalogo, calcularRegalos, regalosPara, guardarRegalos, quitarRegalosSobrantes };
