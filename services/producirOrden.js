// Termina una orden de producción en una sola transacción de verdad (2026-12-15).
// Con el driver HTTP de Neon cada consulta es un viaje a la base y BEGIN/COMMIT sueltos no hacen nada;
// sql.transaction([...]) manda todo junto: más rápido, y si algo falla no queda nada a medias.
// Descuenta los componentes de la receta de los almacenes de materia prima, suma el frasco preparado al
// almacén de venta, anota los movimientos y marca la orden Completada.
const { usuarioActual } = require('./movimientosInventario');
const { mensajeFaltaMateriaPrima } = require('./mensajesProduccion');

const DIVISION_POR_CERO = '22012'; // así avisan los seguros de abajo (la base deshace todo)

async function producirOrden(sql, orden, almacenVentaId) {
  const filas = await sql`
    SELECT fc.id AS componente_id, fc.materia_prima_id, fc.cantidad,
           i.id AS inv_id, i.almacen_id, i.stock_fisico, i.stock_comprometido
    FROM formula_componentes fc
    LEFT JOIN (
      SELECT inv.* FROM inventario inv JOIN almacenes a ON a.id = inv.almacen_id WHERE a.es_materia_prima = true
    ) i ON i.producto_id = fc.materia_prima_id
    WHERE fc.formula_id = ${orden.formula_id}
    ORDER BY fc.id, (i.stock_fisico - i.stock_comprometido) DESC NULLS LAST`;
  if (!filas.length) throw new Error(`Fórmula ${orden.formula_id} sin componentes`);

  const falta = async (materiaPrimaId, extra = {}) => new Error(await mensajeFaltaMateriaPrima(sql, {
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

  const motivo = `Producción orden ${orden.id}`;
  const usuario = usuarioActual();
  const producto = orden.producto_terminado_id;
  const ids = retiros.map((r) => Number(r.inv_id));
  try {
    await sql.transaction([
      // Seguro 1: si la orden ya no está Pendiente (otro la terminó), se deshace todo
      sql`WITH u AS (UPDATE ordenes_produccion SET estado = 'Completada' WHERE id = ${orden.id} AND estado = 'Pendiente' RETURNING id)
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
  } catch (err) {
    if (err?.code !== DIVISION_POR_CERO) throw err;
    const ahora = (await sql`SELECT estado FROM ordenes_produccion WHERE id = ${orden.id}`)[0];
    if (ahora?.estado === 'Completada') return; // ya la había terminado otro: no se descuenta dos veces
    throw new Error('La materia prima cambió mientras se producía. Intenta de nuevo.');
  }
}

/** Crea y liga la orden de las líneas con receta que aún no la tienen (cada línea en una sola consulta). */
async function crearOrdenesFaltantes(sql, pedidoId) {
  const lineas = await sql`SELECT id FROM pedido_venta_productos
    WHERE pedido_venta_id = ${pedidoId} AND formula_id > 0 AND orden_produccion_id IS NULL AND COALESCE(produccion_creada, FALSE) = FALSE ORDER BY id`;
  if (!lineas.length) return;
  await sql.transaction(lineas.map((l) => sql`
    WITH o AS (
      INSERT INTO ordenes_produccion (producto_terminado_id, cantidad, formula_id, estado, fecha, pedido_venta_id)
      SELECT producto_id, cantidad, formula_id, 'Pendiente', NOW(), pedido_venta_id
      FROM pedido_venta_productos WHERE id = ${l.id} AND orden_produccion_id IS NULL
      RETURNING id)
    UPDATE pedido_venta_productos SET orden_produccion_id = o.id, produccion_creada = TRUE FROM o WHERE pedido_venta_productos.id = ${l.id}`));
}

module.exports = { producirOrden, crearOrdenesFaltantes };
