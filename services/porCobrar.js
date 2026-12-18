// Pedidos "por cobrar" (2026-12-18, decisión del dueño): un pedido entregado sin pago que el cliente pagará después.
// Antes todo completado sin pago era regalía; ahora la regalía es solo si NO está marcado por cobrar.
// - Columna pedidos_venta.por_cobrar (se crea sola). Se marca al "Completar sin registrar pago" o desde la
//   ventana del pedido. No cambia stock, pagos ni el estado del pedido.
// - Cuando llega el pago se registra como siempre: el pedido pasa a venta; en el cierre del día del pago sale
//   como "Pago de cuenta por cobrar".
let asegurada = null;
function asegurarPorCobrar(sql) {
  if (!asegurada) {
    asegurada = (async () => {
      await sql`ALTER TABLE pedidos_venta ADD COLUMN IF NOT EXISTS por_cobrar BOOLEAN NOT NULL DEFAULT FALSE`;
      await sql`ALTER TABLE pedidos_venta ADD COLUMN IF NOT EXISTS por_cobrar_por TEXT`;
      await sql`ALTER TABLE pedidos_venta ADD COLUMN IF NOT EXISTS por_cobrar_en TIMESTAMP WITHOUT TIME ZONE`;
    })().catch((err) => {
      asegurada = null;
      throw err;
    });
  }
  return asegurada;
}

module.exports = { asegurarPorCobrar };
