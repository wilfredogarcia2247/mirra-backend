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
const { totalPedidoUsd, pagadoUsd } = require('./cashea');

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

module.exports = {
  avisoCambioPerfumes, asegurarRegalia, estadoCobro, avisoSinCobro, pedidoDeOrden, avisoConPagos };
