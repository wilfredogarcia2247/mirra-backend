const express = require('express');
const router = express.Router();
const { neon } = require('@neondatabase/serverless');
const sql = neon(process.env.DATABASE_URL);
const { producirOrden, avisoPedidoCerrado } = require('../services/producirOrden');
const { avisoSinCobro, pedidoDeOrden } = require('../services/cobroPrimero');

function validarOrden(body) {
  if (!body.producto_terminado_id || isNaN(Number(body.producto_terminado_id)))
    return 'ID de producto terminado requerido';
  if (!body.cantidad || isNaN(Number(body.cantidad))) return 'Cantidad requerida';
  if (!body.formula_id || isNaN(Number(body.formula_id))) return 'ID de fórmula requerido';
  if (!body.estado || !['Pendiente', 'Completada'].includes(body.estado)) return 'Estado inválido';
  return null;
}

router.get('/', async (req, res) => {
  try {
    const { producto_terminado_id, estado } = req.query;
    let result;
    if (producto_terminado_id && !isNaN(Number(producto_terminado_id))) {
      if (estado) {
        result = await sql`SELECT * FROM ordenes_produccion WHERE producto_terminado_id = ${Number(producto_terminado_id)} AND estado = ${estado} ORDER BY fecha DESC`;
      } else {
        result = await sql`SELECT * FROM ordenes_produccion WHERE producto_terminado_id = ${Number(producto_terminado_id)} ORDER BY fecha DESC`;
      }
    } else if (estado) {
      result = await sql`SELECT * FROM ordenes_produccion WHERE estado = ${estado} ORDER BY fecha DESC`;
    } else {
      result = await sql`SELECT * FROM ordenes_produccion ORDER BY fecha DESC`;
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/ordenes-produccion/resumen-por-producto
// Devuelve cuántas veces se produjo (agregó esencia) para cada producto terminado.
// Filtra solo órdenes Completadas. Responde: [{ producto_terminado_id, producto_nombre, veces_producido, cantidad_total_producida, ultima_produccion }]
router.get('/resumen-por-producto', async (req, res) => {
  try {
    const { desde, hasta } = req.query;
    let result;
    if (desde && hasta) {
      result = await sql`
        SELECT
          o.producto_terminado_id,
          p.nombre AS producto_nombre,
          COUNT(*) AS veces_producido,
          SUM(o.cantidad) AS cantidad_total_producida,
          MAX(o.fecha) AS ultima_produccion
        FROM ordenes_produccion o
        LEFT JOIN productos p ON p.id = o.producto_terminado_id
        WHERE o.estado = 'Completada' AND o.fecha >= ${desde} AND o.fecha <= ${hasta}
        GROUP BY o.producto_terminado_id, p.nombre
        ORDER BY veces_producido DESC
      `;
    } else if (desde) {
      result = await sql`
        SELECT
          o.producto_terminado_id,
          p.nombre AS producto_nombre,
          COUNT(*) AS veces_producido,
          SUM(o.cantidad) AS cantidad_total_producida,
          MAX(o.fecha) AS ultima_produccion
        FROM ordenes_produccion o
        LEFT JOIN productos p ON p.id = o.producto_terminado_id
        WHERE o.estado = 'Completada' AND o.fecha >= ${desde}
        GROUP BY o.producto_terminado_id, p.nombre
        ORDER BY veces_producido DESC
      `;
    } else if (hasta) {
      result = await sql`
        SELECT
          o.producto_terminado_id,
          p.nombre AS producto_nombre,
          COUNT(*) AS veces_producido,
          SUM(o.cantidad) AS cantidad_total_producida,
          MAX(o.fecha) AS ultima_produccion
        FROM ordenes_produccion o
        LEFT JOIN productos p ON p.id = o.producto_terminado_id
        WHERE o.estado = 'Completada' AND o.fecha <= ${hasta}
        GROUP BY o.producto_terminado_id, p.nombre
        ORDER BY veces_producido DESC
      `;
    } else {
      result = await sql`
        SELECT
          o.producto_terminado_id,
          p.nombre AS producto_nombre,
          COUNT(*) AS veces_producido,
          SUM(o.cantidad) AS cantidad_total_producida,
          MAX(o.fecha) AS ultima_produccion
        FROM ordenes_produccion o
        LEFT JOIN productos p ON p.id = o.producto_terminado_id
        WHERE o.estado = 'Completada'
        GROUP BY o.producto_terminado_id, p.nombre
        ORDER BY veces_producido DESC
      `;
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/ordenes-produccion/resumen-por-materia
// Devuelve cuántos gramos de cada materia prima (esencia) se usaron en producciones completadas.
// Responde: [{ materia_prima_id, materia_nombre, veces_producido, cantidad_total_gramos, ultima_produccion }]
router.get('/resumen-por-materia', async (req, res) => {
  try {
    const { desde, hasta } = req.query;
    let result;
    if (desde && hasta) {
      result = await sql`
        SELECT
          fc.materia_prima_id,
          COALESCE(prod.nombre, ing.nombre) AS materia_nombre,
          COUNT(DISTINCT o.id) AS veces_producido,
          SUM(fc.cantidad * o.cantidad) AS cantidad_total_gramos,
          MAX(o.fecha) AS ultima_produccion
        FROM ordenes_produccion o
        JOIN formula_componentes fc ON fc.formula_id = o.formula_id
        LEFT JOIN productos prod ON prod.id = fc.materia_prima_id
        LEFT JOIN ingredientes ing ON ing.id = fc.materia_prima_id
        WHERE o.estado = 'Completada' AND o.fecha >= ${desde} AND o.fecha <= ${hasta}
        GROUP BY fc.materia_prima_id, COALESCE(prod.nombre, ing.nombre)
        ORDER BY cantidad_total_gramos DESC
      `;
    } else if (desde) {
      result = await sql`
        SELECT
          fc.materia_prima_id,
          COALESCE(prod.nombre, ing.nombre) AS materia_nombre,
          COUNT(DISTINCT o.id) AS veces_producido,
          SUM(fc.cantidad * o.cantidad) AS cantidad_total_gramos,
          MAX(o.fecha) AS ultima_produccion
        FROM ordenes_produccion o
        JOIN formula_componentes fc ON fc.formula_id = o.formula_id
        LEFT JOIN productos prod ON prod.id = fc.materia_prima_id
        LEFT JOIN ingredientes ing ON ing.id = fc.materia_prima_id
        WHERE o.estado = 'Completada' AND o.fecha >= ${desde}
        GROUP BY fc.materia_prima_id, COALESCE(prod.nombre, ing.nombre)
        ORDER BY cantidad_total_gramos DESC
      `;
    } else if (hasta) {
      result = await sql`
        SELECT
          fc.materia_prima_id,
          COALESCE(prod.nombre, ing.nombre) AS materia_nombre,
          COUNT(DISTINCT o.id) AS veces_producido,
          SUM(fc.cantidad * o.cantidad) AS cantidad_total_gramos,
          MAX(o.fecha) AS ultima_produccion
        FROM ordenes_produccion o
        JOIN formula_componentes fc ON fc.formula_id = o.formula_id
        LEFT JOIN productos prod ON prod.id = fc.materia_prima_id
        LEFT JOIN ingredientes ing ON ing.id = fc.materia_prima_id
        WHERE o.estado = 'Completada' AND o.fecha <= ${hasta}
        GROUP BY fc.materia_prima_id, COALESCE(prod.nombre, ing.nombre)
        ORDER BY cantidad_total_gramos DESC
      `;
    } else {
      result = await sql`
        SELECT
          fc.materia_prima_id,
          COALESCE(prod.nombre, ing.nombre) AS materia_nombre,
          COUNT(DISTINCT o.id) AS veces_producido,
          SUM(fc.cantidad * o.cantidad) AS cantidad_total_gramos,
          MAX(o.fecha) AS ultima_produccion
        FROM ordenes_produccion o
        JOIN formula_componentes fc ON fc.formula_id = o.formula_id
        LEFT JOIN productos prod ON prod.id = fc.materia_prima_id
        LEFT JOIN ingredientes ing ON ing.id = fc.materia_prima_id
        WHERE o.estado = 'Completada'
        GROUP BY fc.materia_prima_id, COALESCE(prod.nombre, ing.nombre)
        ORDER BY cantidad_total_gramos DESC
      `;
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/ordenes-produccion/detailed
// Devuelve órdenes de producción con nombre del producto terminado y los componentes que usa
// Soporta filtros opcionales: ?pedido_id=X o ?id=X (una sola orden). Sin filtro devuelve TODAS: no usarlo así en pantallas.
router.get('/detailed', async (req, res) => {
  try {
    const { pedido_id, id } = req.query;
    const soloId = id != null && Number.isInteger(Number(id)) ? Number(id) : null;

    // Construir consulta optimizada con JSON aggregation para evitar N+1
    let query;
    if (pedido_id != null && !isNaN(Number(pedido_id))) {
      // Filtrar por pedido_venta_id si se proporciona
      query = sql`
        SELECT 
          o.id, o.producto_terminado_id, o.cantidad, o.formula_id, o.estado, o.fecha, o.pedido_venta_id,
          p.nombre as producto_nombre,
          COALESCE(
            jsonb_agg(
              jsonb_build_object(
                'materia_prima_id', fc.materia_prima_id,
                'materia_nombre', COALESCE(prod.nombre, ing.nombre),
                'cantidad_por_unidad', fc.cantidad,
                'unidad', fc.unidad,
                'cantidad_total', fc.cantidad * o.cantidad
              )
              ORDER BY fc.id
            ) FILTER (WHERE fc.id IS NOT NULL),
            '[]'::jsonb
          ) as componentes
        FROM ordenes_produccion o
        LEFT JOIN productos p ON p.id = o.producto_terminado_id
        LEFT JOIN formula_componentes fc ON fc.formula_id = o.formula_id
        LEFT JOIN productos prod ON prod.id = fc.materia_prima_id
        LEFT JOIN ingredientes ing ON ing.id = fc.materia_prima_id
        WHERE o.pedido_venta_id = ${Number(pedido_id)}
        GROUP BY o.id, p.nombre
        ORDER BY o.id DESC
      `;
    } else {
      // Una sola orden (?id=) o, sin filtro, todas
      query = sql`
        SELECT 
          o.id, o.producto_terminado_id, o.cantidad, o.formula_id, o.estado, o.fecha, o.pedido_venta_id,
          p.nombre as producto_nombre,
          COALESCE(
            jsonb_agg(
              jsonb_build_object(
                'materia_prima_id', fc.materia_prima_id,
                'materia_nombre', COALESCE(prod.nombre, ing.nombre),
                'cantidad_por_unidad', fc.cantidad,
                'unidad', fc.unidad,
                'cantidad_total', fc.cantidad * o.cantidad
              )
              ORDER BY fc.id
            ) FILTER (WHERE fc.id IS NOT NULL),
            '[]'::jsonb
          ) as componentes
        FROM ordenes_produccion o
        LEFT JOIN productos p ON p.id = o.producto_terminado_id
        LEFT JOIN formula_componentes fc ON fc.formula_id = o.formula_id
        LEFT JOIN productos prod ON prod.id = fc.materia_prima_id
        LEFT JOIN ingredientes ing ON ing.id = fc.materia_prima_id
        WHERE (${soloId}::int IS NULL OR o.id = ${soloId}::int)
        GROUP BY o.id, p.nombre
        ORDER BY o.id DESC
      `;
    }

    const ordenes = await query;

    // Mapear resultado con componentes ya agregados
    const detailed = ordenes.map(ord => ({
      orden: {
        id: ord.id,
        producto_terminado_id: ord.producto_terminado_id,
        cantidad: ord.cantidad,
        formula_id: ord.formula_id,
        estado: ord.estado,
        fecha: ord.fecha,
        pedido_venta_id: ord.pedido_venta_id
      },
      producto_nombre: ord.producto_nombre || null,
      componentes: ord.componentes
    }));

    res.json(detailed);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/', async (req, res) => {
  const error = validarOrden(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const { producto_terminado_id, cantidad, formula_id, estado, pedido_venta_id } = req.body;
    const cerrado = await avisoPedidoCerrado(sql, { pedidoId: Number(pedido_venta_id) || null });
    if (cerrado) return res.status(400).json({ error: cerrado });
    // Cobrar primero (services/cobroPrimero.js): se produce con el pedido pagado o marcado
    const sinCobro = await avisoSinCobro(sql, Number(pedido_venta_id) || null);
    if (sinCobro) return res.status(400).json({ error: sinCobro });
    const result = await sql`
      INSERT INTO ordenes_produccion (producto_terminado_id, cantidad, formula_id, estado, fecha, pedido_venta_id)
      VALUES (${producto_terminado_id}, ${cantidad}, ${formula_id}, ${estado}, NOW(), ${pedido_venta_id || null}) RETURNING *
    `;
    res.status(201).json(result[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Completar una orden de producción: consumir materia prima y guardar producto terminado en almacén destino
// POST /api/ordenes-produccion/:id/completar   Body: { almacen_venta_id }
// Todo o nada en una transacción (services/producirOrden.js, 2026-12-15). Antes los pasos iban sueltos y un doble
// envío descontaba la esencia dos veces. La usa "Varios pagos" y el botón Completar del pedido.
router.post('/:id/completar', async (req, res) => {
  const ordenId = Number(req.params.id);
  const almacenId = Number(req.body?.almacen_venta_id);
  if (!Number.isInteger(ordenId)) return res.status(400).json({ error: 'ID inválido' });
  if (!Number.isInteger(almacenId) || almacenId <= 0)
    return res.status(400).json({ error: 'almacen_venta_id requerido e inválido' });
  try {
    const [[orden], [destino]] = await Promise.all([
      sql`SELECT * FROM ordenes_produccion WHERE id = ${ordenId}`,
      sql`SELECT * FROM almacenes WHERE id = ${almacenId}`,
    ]);
    if (!orden) return res.status(404).json({ error: 'Orden no encontrada' });
    if (orden.estado === 'Completada') return res.status(400).json({ error: 'Orden ya está completada' });
    const cerrado = await avisoPedidoCerrado(sql, { ordenId });
    if (cerrado) return res.status(400).json({ error: cerrado });
    const sinCobro = await avisoSinCobro(sql, await pedidoDeOrden(sql, ordenId));
    if (sinCobro) return res.status(400).json({ error: sinCobro });
    if (!destino) return res.status(404).json({ error: 'Almacén destino no encontrado' });
    if (destino.es_materia_prima === true)
      return res.status(400).json({ error: 'El almacén destino no puede ser marcado como materia prima' });

    const hecha = await producirOrden(sql, orden, almacenId, { permitirSinReceta: true });
    if (!hecha) return res.status(400).json({ error: 'Orden ya está completada' });
    return res.json({ success: true, orden: { ...orden, estado: 'Completada' } });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const result = await sql`SELECT * FROM ordenes_produccion WHERE id = ${req.params.id}`;
    if (result.length === 0) return res.status(404).json({ error: 'No encontrado' });
    res.json(result[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
