// Recargos puestos en los pedidos (pedido_venta_ajustes tipo 'recargo'), para Contabilidad.
//
// - Delivery: el cliente lo paga y sale igual hacia el domiciliario. No suma a "Te quedó".
// - Los demás (bolsa de regalo, etc.) son dinero de la tienda: sí suman.
// Se distinguen por el motivo (la lista del pedido está en el front, src/lib/recargoPedido.ts); el Admin puede corregir uno desde Contabilidad (tabla contab_recargos), porque
// los recargos de un pedido completado ya no se pueden cambiar.

const { RECOMPRA_CTES, ESTADOS_COMPLETADOS } = require('./clientesFrecuentes');

const ES_DELIVERY = /del[iy][vb]|envio|domicili|motorizad|\bmrw\b|\bzoom\b|\btealca\b/;
const dinero = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;

function esRecargoDelivery(motivo) {
  return ES_DELIVERY.test(String(motivo || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase());
}

/** Recargos de los pedidos completados y pagados entre dos fechas (las mismas ventas que cuenta Contabilidad). */
async function recargosDelPeriodo(sql, inicio, fin) {
  const tabla = await sql`SELECT to_regclass('public.pedido_venta_ajustes') AS t`;
  if (!tabla[0]?.t) return { lista: [], delivery: 0, otros: 0 };
  const rows = await sql.query(`
    WITH ${RECOMPRA_CTES}
    SELECT a.id, cr.delivery AS corregido, e.id AS pedido_id, TO_CHAR(e.fecha, 'YYYY-MM-DD') AS fecha, e.nombre AS cliente, a.motivo,
      CASE WHEN a.modo = 'porcentaje' THEN l.subtotal * a.valor / 100 ELSE a.valor END AS monto
    FROM en_periodo e
    JOIN pedido_venta_ajustes a ON a.pedido_venta_id = e.id AND a.tipo = 'recargo'
    LEFT JOIN contab_recargos cr ON cr.ajuste_id = a.id
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(COALESCE(pvp.cantidad, 0) * COALESCE(pvp.precio_venta, prod.precio_venta, 0)), 0) AS subtotal
      FROM pedido_venta_productos pvp LEFT JOIN productos prod ON prod.id = pvp.producto_id
      WHERE pvp.pedido_venta_id = e.id
    ) l
    ORDER BY e.fecha DESC, a.id DESC
  `, [ESTADOS_COMPLETADOS, inicio, fin]);
  const lista = rows.map(({ corregido, ...r }) => ({ ...r, monto: dinero(r.monto), delivery: corregido ?? esRecargoDelivery(r.motivo) }));
  const total = (esDelivery) => dinero(lista.filter((x) => x.delivery === esDelivery).reduce((s, x) => s + x.monto, 0));
  return { lista, delivery: total(true), otros: total(false) };
}

module.exports = { esRecargoDelivery, recargosDelPeriodo };
