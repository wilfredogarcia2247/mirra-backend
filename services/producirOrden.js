// Termina una orden de producción en una sola transacción de verdad (2026-12-15).
// Con el driver HTTP de Neon cada consulta es un viaje a la base y BEGIN/COMMIT sueltos no hacen nada;
// sql.transaction([...]) manda todo junto: más rápido, y si algo falla no queda nada a medias.
// Descuenta los componentes de la receta de los almacenes de materia prima, suma el frasco preparado al
// almacén de venta, anota los movimientos y marca la orden Completada.
// La usan todas las formas de cobrar (pago único, Cashea y Varios pagos). Devuelve false si la orden ya
// estaba terminada (doble toque, otro aparato): en ese caso no se descuenta nada.
// Errores que se le explican al usuario (falta materia prima): llevan status 400.
const { usuarioActual } = require('./movimientosInventario');
const { mensajeFaltaMateriaPrima } = require('./mensajesProduccion');

const DIVISION_POR_CERO = '22012'; // así avisan los seguros de abajo (la base deshace todo)

const avisar = (mensaje) => Object.assign(new Error(mensaje), { status: 400 });
const yaTerminada = async (sql, id) => (await sql`SELECT estado FROM ordenes_produccion WHERE id = ${id}`)[0]?.estado === 'Completada';

async function producirOrden(sql, orden, almacenVentaId, { permitirSinReceta = false } = {}) {
  const filas = await sql`
    SELECT fc.id AS componente_id, fc.materia_prima_id, fc.cantidad,
           i.id AS inv_id, i.almacen_id, i.stock_fisico, i.stock_comprometido
    FROM formula_componentes fc
    LEFT JOIN (
      SELECT inv.* FROM inventario inv JOIN almacenes a ON a.id = inv.almacen_id WHERE a.es_materia_prima = true
    ) i ON i.producto_id = fc.materia_prima_id
    WHERE fc.formula_id = ${orden.formula_id}
    ORDER BY fc.id, (i.stock_fisico - i.stock_comprometido) DESC NULLS LAST`;
  if (!filas.length && !permitirSinReceta) throw new Error(`Fórmula ${orden.formula_id} sin componentes`);

  const falta = async (materiaPrimaId, extra = {}) => avisar(await mensajeFaltaMateriaPrima(sql, {
    productoTerminadoId: orden.producto_terminado_id, formulaId: orden.formula_id, materiaPrimaId, ...extra,
  }));

  const cantidad = Number(orden.cantidad);
  const componentes = new Map();
  for (const f of filas) {
    if (!componentes.has(f.componente_id)) componentes.set(f.componente_id, { materia: f.materia_prima_id, pide: Number(f.cantidad) * cantidad, inv: [] });
    if (f.inv_id != null) componentes.get(f.componente_id).inv.push(f);
  }

  const retiros = [];
  for (const c of componentes.values()) {
    const libre = (i) => Number(i.stock_fisico) - Number(i.stock_comprometido);
    const disponible = c.inv.reduce((s, i) => s + libre(i), 0);
    // Si no alcanza porque otro envío acaba de producir esta misma orden, no es una falta
    if (disponible < c.pide && await yaTerminada(sql, orden.id)) return false;
    if (disponible < c.pide) throw await falta(c.materia, { requerido: c.pide, disponible });
    let resta = c.pide;
    for (const i of c.inv) {
      if (resta <= 0) break;
      const toma = Math.min(libre(i), resta);
      if (toma <= 0) continue;
      retiros.push({ inv_id: i.inv_id, almacen_id: i.almacen_id, materia: c.materia, toma });
      resta -= toma;
    }
  }

  // Siempre en el mismo orden: dos órdenes a la vez comparten alcohol y fijador y no se deben trabar entre sí
  retiros.sort((a, b) => Number(a.inv_id) - Number(b.inv_id));

  const motivo = `Producción orden ${orden.id}`;
  const usuario = usuarioActual();
  const producto = orden.producto_terminado_id;
  const ids = retiros.map((r) => Number(r.inv_id));
  try {
    await sql.transaction([
      // Seguro 1: si la orden ya está Completada (otro la terminó), se deshace todo
      sql`WITH u AS (UPDATE ordenes_produccion SET estado = 'Completada' WHERE id = ${orden.id} AND estado IS DISTINCT FROM 'Completada' RETURNING id)
          SELECT 1 / (SELECT COUNT(*)::int FROM u) AS ok`,
      ...retiros.map((r) => sql`UPDATE inventario
          SET stock_fisico = stock_fisico - ${r.toma}, stock_comprometido = GREATEST(0, stock_comprometido - ${r.toma})
          WHERE id = ${r.inv_id}`),
      // Seguro 2: si alguna materia prima quedó por debajo de cero, se deshace todo
      sql`SELECT 1 / (CASE WHEN EXISTS (SELECT 1 FROM inventario WHERE id = ANY(${ids}::int[]) AND stock_fisico < 0) THEN 0 ELSE 1 END) AS ok`,
      ...retiros.map((r) => sql`INSERT INTO inventario_movimientos (producto_id, almacen_id, tipo, cantidad, motivo, usuario)
          VALUES (${r.materia}, ${r.almacen_id}, 'salida', ${r.toma}, ${motivo}, ${usuario})`),
      sql`WITH u AS (
            UPDATE inventario SET stock_fisico = stock_fisico + ${cantidad}
            WHERE id = (SELECT id FROM inventario WHERE producto_id = ${producto} AND almacen_id = ${almacenVentaId} ORDER BY id LIMIT 1)
            RETURNING id)
          INSERT INTO inventario (producto_id, almacen_id, stock_fisico, stock_comprometido)
          SELECT ${producto}::int, ${almacenVentaId}::int, ${cantidad}::numeric, 0 WHERE NOT EXISTS (SELECT 1 FROM u)`,
      sql`INSERT INTO inventario_movimientos (producto_id, almacen_id, tipo, cantidad, motivo, usuario)
          VALUES (${producto}, ${almacenVentaId}, 'entrada', ${cantidad}, ${motivo}, ${usuario})`,
    ]);
    return true;
  } catch (err) {
    if (err?.code !== DIVISION_POR_CERO) throw err;
    if (await yaTerminada(sql, orden.id)) return false;
    throw avisar('La materia prima cambió mientras se producía. Intenta de nuevo.');
  }
}

// Consultas para crear y ligar la orden de una línea. La primera deja la línea en espera para otros envíos;
// la segunda solo crea si la línea no tiene ya una orden por esa cantidad (un doble toque no la duplica).
const consultasOrdenDeLinea = (sql, lineaId, cantidad = null) => [
  sql`SELECT id FROM pedido_venta_productos WHERE id = ${lineaId} FOR UPDATE`,
  sql`
    WITH o AS (
      INSERT INTO ordenes_produccion (producto_terminado_id, cantidad, formula_id, estado, fecha, pedido_venta_id)
      SELECT l.producto_id, COALESCE(${cantidad}::numeric, l.cantidad), l.formula_id, 'Pendiente', NOW(), l.pedido_venta_id
      FROM pedido_venta_productos l
      WHERE l.id = ${lineaId} AND NOT EXISTS (
        SELECT 1 FROM ordenes_produccion x WHERE x.id = l.orden_produccion_id AND x.cantidad >= l.cantidad)
      RETURNING *),
    u AS (UPDATE pedido_venta_productos SET orden_produccion_id = o.id, produccion_creada = TRUE FROM o WHERE pedido_venta_productos.id = ${lineaId})
    SELECT * FROM o`,
];

/** Orden de producción de una línea: la crea, o devuelve la que ya tiene. */
async function crearOrdenDeLinea(sql, lineaId, cantidad) {
  const [, creada] = await sql.transaction(consultasOrdenDeLinea(sql, lineaId, cantidad));
  if (creada[0]) return creada[0];
  return (await sql`SELECT o.* FROM ordenes_produccion o JOIN pedido_venta_productos l ON l.orden_produccion_id = o.id WHERE l.id = ${lineaId}`)[0];
}

/** Crea y liga la orden de las líneas con receta que aún no la tienen. */
async function crearOrdenesFaltantes(sql, pedidoId) {
  const lineas = await sql`SELECT id FROM pedido_venta_productos
    WHERE pedido_venta_id = ${pedidoId} AND formula_id > 0 AND orden_produccion_id IS NULL AND COALESCE(produccion_creada, FALSE) = FALSE ORDER BY id`;
  if (!lineas.length) return;
  await sql.transaction(lineas.flatMap((l) => consultasOrdenDeLinea(sql, l.id)));
}

/**
 * Pedido cerrado (Cancelado o Completado): no se produce para él (2026-12-21, el panel dejaba producir en un pedido
 * cancelado). Busca el pedido por id o por la orden (su pedido_venta_id o la línea que la tiene ligada).
 * Devuelve el mensaje para el usuario, o null si se puede producir.
 */
async function avisoPedidoCerrado(sql, { pedidoId = null, ordenId = null } = {}) {
  let filas;
  if (pedidoId) {
    filas = await sql`SELECT id, estado FROM pedidos_venta WHERE id = ${pedidoId}`;
  } else if (ordenId) {
    filas = await sql`
      SELECT p.id, p.estado FROM pedidos_venta p
      WHERE p.id = (SELECT pedido_venta_id FROM ordenes_produccion WHERE id = ${ordenId})
         OR p.id IN (SELECT pedido_venta_id FROM pedido_venta_productos WHERE orden_produccion_id = ${ordenId})`;
  } else return null;
  const cerrado = (filas || []).find((f) => /^(cancel|complet)/i.test(String(f.estado || '').trim()));
  if (!cerrado) return null;
  return /^cancel/i.test(String(cerrado.estado).trim())
    ? `El pedido ${cerrado.id} está cancelado: actívalo primero para producir.`
    : `El pedido ${cerrado.id} ya está completado: no se produce para él.`;
}

module.exports = { producirOrden, crearOrdenesFaltantes, crearOrdenDeLinea, avisoPedidoCerrado };
