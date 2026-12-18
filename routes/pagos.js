const express = require('express');
const router = express.Router();
const { neon } = require('@neondatabase/serverless');
const sql = neon(process.env.DATABASE_URL);
const { snapshotPaidOrderCommission } = require('../services/influencerCommissionSnapshots');
const { requierePermiso, tienePermiso } = require('../services/permisos');
const { listarPagos, asegurarUsuarioPagos } = require('../services/pagosLista');
const { usuarioActual } = require('../services/movimientosInventario');
const cashea = require('../services/cashea');
const { corregirPago, correccionesDePedido } = require('../services/corregirPago');

function validarPago(body) {
  if (!body.pedido_venta_id || isNaN(Number(body.pedido_venta_id)))
    return 'ID de pedido de venta requerido';
  if (!body.forma_pago_id || isNaN(Number(body.forma_pago_id)))
    return 'ID de forma de pago requerido';
  if (!body.banco_id || isNaN(Number(body.banco_id))) return 'ID de banco requerido';
  if (!body.monto || isNaN(Number(body.monto))) return 'Monto requerido';
  return null;
}

// Corregir un pago ya anotado (permiso "pagos_editar"; también en pedidos completados). services/corregirPago.js
router.put('/:id/corregir', async (req, res) => {
  try {
    if (!(await tienePermiso(req.user, 'pagos_editar'))) return res.status(403).json({ error: 'No tienes permiso para corregir pagos' });
    const r = await corregirPago(req.params.id, req.body || {}, usuarioActual());
    if (r.pedido_venta_id) {
      try { await snapshotPaidOrderCommission(r.pedido_venta_id, sql); } catch (e) { console.error('Comisión tras corregir pago:', e && e.message); }
    }
    return res.json(r);
  } catch (err) {
    if (err && (err.status === 400 || err.status === 404)) return res.status(err.status).json({ error: err.message });
    console.error('Error corrigiendo pago:', err && err.message ? err.message : err);
    return res.status(500).json({ error: 'Error corrigiendo el pago' });
  }
});

// Historial de correcciones de los pagos de un pedido
router.get('/correcciones/pedido/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'ID inválido' });
  try {
    return res.json(await correccionesDePedido(id));
  } catch (err) {
    console.error('Error leyendo correcciones de pagos:', err && err.message ? err.message : err);
    return res.status(500).json({ error: 'Error leyendo correcciones' });
  }
});

// Cashea: lo que debe, por semana (Finanzas → Pagos → "Por cobrar a Cashea")
router.get('/cashea', requierePermiso('pagos'), async (req, res) => {
  try {
    const cuenta = await cashea.cuentaCashea();
    res.json({ ...(await cashea.porCobrar()), cuenta });
  } catch (err) {
    console.error('Error en por cobrar a Cashea:', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Error leyendo lo que debe Cashea' });
  }
});

// Cuenta "Cashea" (banco y forma de pago); se crea sola la primera vez. La usa el pedido al pagar con Cashea.
router.get('/cashea/cuenta', async (req, res) => {
  try {
    res.json(await cashea.cuentaCashea());
  } catch (err) {
    console.error('Error en cuenta Cashea:', err);
    res.status(500).json({ error: 'Error preparando la cuenta Cashea' });
  }
});

// Partes de Cashea de un pedido (cobrada / llega ≈ fecha), para verlas en su ventana; lectura para el personal
router.get('/cashea/pedido/:id', async (req, res) => {
  try {
    res.json(await cashea.casheaDePedido(req.params.id));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('Error leyendo Cashea del pedido:', err);
    res.status(500).json({ error: 'Error leyendo Cashea del pedido' });
  }
});

// "Llegó el depósito" y deshacerlo: anotan o quitan la comisión en Contabilidad, por eso solo con ese permiso
router.post('/cashea/depositos', requierePermiso('contabilidad'), async (req, res) => {
  try {
    const dep = await cashea.registrarDeposito(req.body, usuarioActual(), Number(req.user?.id) || null);
    res.status(201).json(dep);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('Error registrando depósito de Cashea:', err);
    res.status(500).json({ error: 'Error registrando el depósito' });
  }
});

router.delete('/cashea/depositos/:id', requierePermiso('contabilidad'), async (req, res) => {
  try {
    res.json(await cashea.borrarDeposito(req.params.id, usuarioActual(), Number(req.user?.id) || null));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('Error deshaciendo depósito de Cashea:', err);
    res.status(500).json({ error: 'Error deshaciendo el depósito' });
  }
});

// Pantalla Finanzas → Pagos: pagos de un período (días en hora de Venezuela), opcionalmente de un banco.
// GET /api/pagos/lista?desde=2026-12-01&hasta=2026-12-31&banco_id=22
router.get('/lista', requierePermiso('pagos'), async (req, res) => {
  try {
    const pagos = await listarPagos({ desde: req.query.desde, hasta: req.query.hasta, bancoId: req.query.banco_id });
    res.json(pagos);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ?pedidos=1,2,3 → solo los pagos de esos pedidos (la lista de Pedidos pide los de su página
// cada 15 s; traer todos los pagos de la historia en cada vuelta era lo que más gastaba en Neon).
// Sin ?pedidos responde igual que siempre (todos).
const MAX_PEDIDOS_FILTRO = 500;
function leerPedidosFiltro(valor) {
  if (valor == null) return null;
  const ids = String(valor)
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return [...new Set(ids)].slice(0, MAX_PEDIDOS_FILTRO);
}

router.get('/', async (req, res) => {
  try {
    const pedidosFiltro = leerPedidosFiltro(req.query.pedidos);
    if (pedidosFiltro && pedidosFiltro.length === 0) return res.json([]);
    // Devolver pagos enriquecidos con banco y forma de pago
    const result = await sql`
      SELECT p.*, b.nombre AS banco_nombre, b.moneda AS banco_moneda,
             f.nombre AS forma_nombre, bf.detalles AS forma_detalles
      FROM pagos p
      LEFT JOIN bancos b ON b.id = p.banco_id
      LEFT JOIN formas_pago f ON f.id = p.forma_pago_id
      LEFT JOIN banco_formas_pago bf ON bf.banco_id = p.banco_id AND bf.forma_pago_id = p.forma_pago_id
      ${pedidosFiltro ? sql`WHERE p.pedido_venta_id = ANY(${pedidosFiltro}::int[])` : sql``}
      ORDER BY p.fecha DESC
    `;
    const enriched = (result || []).map((r) => ({
      id: r.id,
      pedido_venta_id: r.pedido_venta_id,
      forma_pago_id: r.forma_pago_id,
      banco_id: r.banco_id,
      monto: r.monto,
      referencia: r.referencia,
      fecha_transaccion: r.fecha_transaccion,
      fecha: r.fecha,
      tasa: r.tasa,
      tasa_simbolo: r.tasa_simbolo,
      cashea_parte: r.cashea_parte || null,
      cashea_cuotas: r.cashea_cuotas ?? null,
      cashea_orden: r.cashea_orden || null,
      banco: r.banco_id ? { id: r.banco_id, nombre: r.banco_nombre, moneda: r.banco_moneda } : null,
      forma_pago: r.forma_pago_id
        ? { id: r.forma_pago_id, nombre: r.forma_nombre, detalles: r.forma_detalles }
        : null,
    }));
    res.json(enriched);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/resumen-metodo-moneda', requierePermiso('rep_ventas_metodo'), async (req, res) => {
  try {
    const fechaInicio = typeof req.query.fecha_inicio === 'string' ? req.query.fecha_inicio.trim() : '';
    const fechaFin = typeof req.query.fecha_fin === 'string' ? req.query.fecha_fin.trim() : '';

    const baseSelect = sql`
      SELECT
        COALESCE(f.nombre, 'Metodo no definido') AS metodo,
        COALESCE(NULLIF(TRIM(p.tasa_simbolo), ''), NULLIF(TRIM(b.moneda), ''), 'SIN_MONEDA') AS moneda,
        COUNT(*)::int AS cantidad,
        COALESCE(SUM(COALESCE(p.monto, 0)), 0) AS monto
      FROM pagos p
      LEFT JOIN formas_pago f ON f.id = p.forma_pago_id
      LEFT JOIN bancos b ON b.id = p.banco_id
    `;

    let rows;
    if (fechaInicio && fechaFin) {
      rows = await sql` ${baseSelect} WHERE DATE(COALESCE(p.fecha_transaccion, p.fecha)) >= DATE(${fechaInicio}) AND DATE(COALESCE(p.fecha_transaccion, p.fecha)) <= DATE(${fechaFin}) GROUP BY COALESCE(f.nombre, 'Metodo no definido'), COALESCE(NULLIF(TRIM(p.tasa_simbolo), ''), NULLIF(TRIM(b.moneda), ''), 'SIN_MONEDA') ORDER BY COALESCE(SUM(COALESCE(p.monto, 0)), 0) DESC, COALESCE(f.nombre, 'Metodo no definido') ASC`;
    } else if (fechaInicio) {
      rows = await sql` ${baseSelect} WHERE DATE(COALESCE(p.fecha_transaccion, p.fecha)) >= DATE(${fechaInicio}) GROUP BY COALESCE(f.nombre, 'Metodo no definido'), COALESCE(NULLIF(TRIM(p.tasa_simbolo), ''), NULLIF(TRIM(b.moneda), ''), 'SIN_MONEDA') ORDER BY COALESCE(SUM(COALESCE(p.monto, 0)), 0) DESC, COALESCE(f.nombre, 'Metodo no definido') ASC`;
    } else if (fechaFin) {
      rows = await sql` ${baseSelect} WHERE DATE(COALESCE(p.fecha_transaccion, p.fecha)) <= DATE(${fechaFin}) GROUP BY COALESCE(f.nombre, 'Metodo no definido'), COALESCE(NULLIF(TRIM(p.tasa_simbolo), ''), NULLIF(TRIM(b.moneda), ''), 'SIN_MONEDA') ORDER BY COALESCE(SUM(COALESCE(p.monto, 0)), 0) DESC, COALESCE(f.nombre, 'Metodo no definido') ASC`;
    } else {
      rows = await sql` ${baseSelect} GROUP BY COALESCE(f.nombre, 'Metodo no definido'), COALESCE(NULLIF(TRIM(p.tasa_simbolo), ''), NULLIF(TRIM(b.moneda), ''), 'SIN_MONEDA') ORDER BY COALESCE(SUM(COALESCE(p.monto, 0)), 0) DESC, COALESCE(f.nombre, 'Metodo no definido') ASC`;
    }

    const byMethod = {};
    for (const row of rows || []) {
      const metodo = row.metodo;
      if (!byMethod[metodo]) {
        byMethod[metodo] = { metodo, monto_total: 0, cantidad_total: 0, monedas: [] };
      }
      const monto = Number(row.monto || 0);
      const cantidad = Number(row.cantidad || 0);
      byMethod[metodo].monto_total += monto;
      byMethod[metodo].cantidad_total += cantidad;
      byMethod[metodo].monedas.push({
        moneda: row.moneda,
        monto,
        cantidad,
      });
    }

    const data = Object.values(byMethod)
      .map((item) => ({
        ...item,
        monedas: item.monedas.sort((a, b) => b.monto - a.monto),
      }))
      .sort((a, b) => b.monto_total - a.monto_total);

    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/', async (req, res) => {
  const error = validarPago(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const { pedido_venta_id, forma_pago_id, banco_id, monto } = req.body;
    // Determinar tasa y simbolo: priorizar moneda del banco y su tasa activa,
    // fallback a detalles específicos por banco+forma y finalmente a cualquier tasa activa
    let tasaVal = null;
    let tasaSimbolo = null;
    try {
      if (banco_id != null) {
        try {
          const bancoRow = await sql`SELECT moneda FROM bancos WHERE id = ${banco_id}`;
          const moneda = bancoRow && bancoRow[0] && bancoRow[0].moneda ? bancoRow[0].moneda : null;
          if (moneda) {
            const tasaRow =
              await sql`SELECT monto FROM tasas_cambio WHERE simbolo = ${moneda} LIMIT 1`;
            if (tasaRow && tasaRow[0]) {
              tasaVal = tasaRow[0].monto;
              tasaSimbolo = moneda;
            }
          }
        } catch (e) {}

        // Si no se obtuvo tasa desde la moneda del banco, verificar detalles por banco+forma
        if (tasaVal == null && forma_pago_id != null) {
          try {
            const bf =
              await sql`SELECT detalles FROM banco_formas_pago WHERE banco_id = ${banco_id} AND forma_pago_id = ${forma_pago_id} LIMIT 1`;
            if (bf && bf[0] && bf[0].detalles) {
              const det = bf[0].detalles;
              if (det.tasa != null) tasaVal = det.tasa;
              if (det.tasa_simbolo && !tasaSimbolo) tasaSimbolo = det.tasa_simbolo;
              else if (det.simbolo && !tasaSimbolo) tasaSimbolo = det.simbolo;
            }
          } catch (e) {}
        }
      }
    } catch (e) {}

    // Fallback a cualquier tasa activa si aún no tenemos una
    if (tasaVal == null) {
      try {
        const anyT = await sql`SELECT monto, simbolo FROM tasas_cambio WHERE activo = TRUE LIMIT 1`;
        if (anyT && anyT[0]) {
          tasaVal = anyT[0].monto;
          tasaSimbolo = anyT[0].simbolo;
        }
      } catch (e) {}
    }

    await asegurarUsuarioPagos(); // quién registra el pago (pantalla Pagos)
    const result =
      await sql`INSERT INTO pagos (pedido_venta_id, forma_pago_id, banco_id, monto, referencia, fecha_transaccion, fecha, tasa, tasa_simbolo, usuario) VALUES (${pedido_venta_id}, ${forma_pago_id}, ${banco_id}, ${monto}, ${
        req.body.referencia || null
      }, ${req.body.fecha_transaccion || null}, NOW(), ${tasaVal || null}, ${
        tasaSimbolo || null
      }, ${usuarioActual()}) RETURNING *`;
    await snapshotPaidOrderCommission(pedido_venta_id, sql);
    res.status(201).json(result[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
