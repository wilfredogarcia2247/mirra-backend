// Cobrar primero, producir después (2026-12-21, decisión del dueño).
// La ventana del pedido va en dos partes: 1. Pago (se guarda el pago, sin completar) y 2. Producción
// (se produce y se completa). Reglas que revisa el servidor, no solo la pantalla:
// - Producir (crear o terminar órdenes de un pedido) solo si el pedido está pagado completo o marcado
//   "Por cobrar" o "Regalía". Con pago parcial no se produce.
// - Completar sin un pago nuevo, igual: pagado completo o marcado.
// - Un pedido con pagos no se cancela (se hace una devolución) y ya no se le cambian perfumes, ajustes
//   ni el descuento al mayor (el cupón ya lo revisaba aparte).
// La marca "regalía" de un pedido pendiente es la columna pedidos_venta.regalia (se crea sola). En los
// reportes la regalía sigue siendo "completado sin pago y no por cobrar" (services/porCobrar.js).
const { asegurarPorCobrar } = require('./porCobrar');
const { totalPedidoUsd, pagadoUsd, pagoEnUsd } = require('./cashea');

// Margen para redondeos entre Bs y $ (el panel usa 0,05 al comparar)
const MARGEN_USD = 0.1;

let asegurada = null;
function asegurarRegalia(sql) {
  if (!asegurada) {
    asegurada = (async () => {
      await asegurarPorCobrar(sql);
      await sql`ALTER TABLE pedidos_venta ADD COLUMN IF NOT EXISTS regalia BOOLEAN NOT NULL DEFAULT FALSE`;
    })().catch((err) => {
      asegurada = null;
      throw err;
    });
  }
  return asegurada;
}

/** Cuánto vale el pedido, cuánto se ha pagado (en $) y si está marcado sin pago. */
async function estadoCobro(sql, pedidoId) {
  await asegurarRegalia(sql);
  const [filas, total] = await Promise.all([
    sql`SELECT id, estado, tasa_cambio_monto, COALESCE(por_cobrar, FALSE) AS por_cobrar, COALESCE(regalia, FALSE) AS regalia
        FROM pedidos_venta WHERE id = ${pedidoId}`,
    totalPedidoUsd(pedidoId),
  ]);
  const p = filas[0];
  if (!p) return null;
  const pagado = await pagadoUsd(pedidoId, Number(p.tasa_cambio_monto) || 0);
  const nPagos = await sql`SELECT COUNT(*)::int AS n FROM pagos WHERE pedido_venta_id = ${pedidoId}`;
  return {
    total,
    pagado,
    tiene_pagos: (nPagos[0]?.n || 0) > 0,
    pagado_completo: total > 0 ? pagado >= total - MARGEN_USD : (nPagos[0]?.n || 0) > 0,
    por_cobrar: p.por_cobrar === true,
    regalia: p.regalia === true,
  };
}

/** Mensaje si el pedido todavía no se puede producir (falta el pago o la marca); null si se puede. */
async function avisoSinCobro(sql, pedidoId) {
  const id = Number(pedidoId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const e = await estadoCobro(sql, id);
  if (!e) return null;
  if (e.pagado_completo || e.por_cobrar || e.regalia) return null;
  if (e.pagado > 0) {
    const falta = Math.max(0, e.total - e.pagado).toFixed(2);
    return `El pedido ${id} tiene pago parcial (faltan $${falta}): registra el resto del pago, o márcalo Por cobrar, para producir.`;
  }
  return `El pedido ${id} no tiene pago: primero registra el pago, o márcalo Por cobrar o Regalía, para producir.`;
}

/** Pedido de una orden de producción (por pedido_venta_id o por la línea ligada). */
async function pedidoDeOrden(sql, ordenId) {
  const r = await sql`
    SELECT COALESCE(
      (SELECT pedido_venta_id FROM ordenes_produccion WHERE id = ${ordenId}),
      (SELECT pedido_venta_id FROM pedido_venta_productos WHERE orden_produccion_id = ${ordenId} LIMIT 1)
    ) AS pedido_id`;
  return Number(r[0]?.pedido_id) || null;
}

/** Mensaje si el pedido ya tiene pagos (entonces no se cambia lo que se cobró); null si no tiene. */
async function avisoConPagos(sql, pedidoId, que = 'cambiar el pedido') {
  const r = await sql`SELECT COUNT(*)::int AS n FROM pagos WHERE pedido_venta_id = ${Number(pedidoId)}`;
  if (!(r[0]?.n > 0)) return null;
  return `El pedido ${pedidoId} ya tiene pagos registrados: no se puede ${que}. Si hace falta, corrige el pago o haz una devolución.`;
}

// Con el pedido pagado y sin producir se pueden cambiar perfumes (decisión del dueño 2026-12-21):
// el total cambia y el pago se cuadra después. Solo se bloquea si se pagó con Cashea.
async function avisoCambioPerfumes(sql, pedidoId) {
  const filas = await sql`SELECT 1 FROM pagos WHERE pedido_venta_id = ${pedidoId} AND cashea_parte IS NOT NULL LIMIT 1`;
  if (filas && filas.length) {
    return `El pedido ${pedidoId} se pagó con Cashea: no se pueden cambiar los perfumes. Si hace falta, corrige el pago primero.`;
  }
  return null;
}

/**
 * Grupo de cobro de TODOS los pedidos pendientes, con 3 consultas (para la lista de Pedidos).
 * Misma regla que avisoSinCobro. Devuelve Map id → { grupo, detalle }:
 *   grupo 'por_producir' (pagado completo, o marcado Por cobrar / Regalía) o 'por_cobrar' (sin pago o parcial);
 *   detalle 'pagado' | 'por_cobrar' | 'regalia' | 'parcial' | 'sin_pago'.
 */
async function gruposCobroPendientes(sql) {
  await asegurarRegalia(sql);
  const pedidos = await sql`
    SELECT pv.id, pv.tasa_cambio_monto, COALESCE(pv.por_cobrar, FALSE) AS por_cobrar, COALESCE(pv.regalia, FALSE) AS regalia,
      COALESCE(pv.descuento_cupon, 0) AS cupon, COALESCE(pv.descuento_mayor, 0) AS mayor,
      COALESCE((SELECT SUM(COALESCE(pvp.cantidad, 0) * COALESCE(pvp.precio_venta, prod.precio_venta, 0))
        FROM pedido_venta_productos pvp LEFT JOIN productos prod ON prod.id = pvp.producto_id
        WHERE pvp.pedido_venta_id = pv.id), 0) AS subtotal
    FROM pedidos_venta pv
    WHERE LOWER(TRIM(COALESCE(pv.estado, ''))) = 'pendiente'`;
  const ids = pedidos.map((p) => Number(p.id));
  const mapa = new Map();
  if (!ids.length) return mapa;
  const [ajustes, pagos] = await Promise.all([
    sql`SELECT pedido_venta_id, tipo, modo, valor FROM pedido_venta_ajustes WHERE pedido_venta_id = ANY(${ids})`,
    sql`SELECT p.pedido_venta_id, p.monto, p.tasa, b.moneda FROM pagos p LEFT JOIN bancos b ON b.id = p.banco_id
        WHERE p.pedido_venta_id = ANY(${ids})`,
  ]);
  const n = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
  for (const p of pedidos) {
    const id = Number(p.id);
    const sub = n(p.subtotal);
    let ajuste = 0;
    for (const a of ajustes) {
      if (Number(a.pedido_venta_id) !== id) continue;
      const monto = String(a.modo || '').toLowerCase() === 'porcentaje' ? sub * n(a.valor) / 100 : n(a.valor);
      const tipo = String(a.tipo || '').toLowerCase();
      if (tipo === 'descuento') ajuste -= monto; else if (tipo === 'recargo') ajuste += monto;
    }
    const total = Math.round(Math.max(0, sub - n(p.cupon) - n(p.mayor) + ajuste) * 100) / 100;
    const suyos = pagos.filter((x) => Number(x.pedido_venta_id) === id);
    const pagado = Math.round(suyos.reduce((s, x) => s + pagoEnUsd(x.monto, x.moneda, x.tasa, p.tasa_cambio_monto), 0) * 100) / 100;
    const completo = total > 0 ? pagado >= total - MARGEN_USD : suyos.length > 0;
    let detalle;
    if (completo) detalle = 'pagado';
    else if (p.por_cobrar) detalle = 'por_cobrar';
    else if (p.regalia) detalle = 'regalia';
    else detalle = pagado > 0 ? 'parcial' : 'sin_pago';
    mapa.set(id, { grupo: ['pagado', 'por_cobrar', 'regalia'].includes(detalle) ? 'por_producir' : 'por_cobrar', detalle });
  }
  return mapa;
}

module.exports = {
  gruposCobroPendientes,
  avisoCambioPerfumes, asegurarRegalia, estadoCobro, avisoSinCobro, pedidoDeOrden, avisoConPagos };
