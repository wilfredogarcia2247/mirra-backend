// Pantalla Finanzas → Pagos (2026-12-12): cada pago registrado, por banco y período.
// También guarda quién registra cada pago (columna pagos.usuario, el correo de la sesión).
const { neon } = require('@neondatabase/serverless');

const sql = neon(process.env.DATABASE_URL);
const ZONA = 'America/Caracas';

// Columna "usuario" en pagos: se crea sola (patrón asegurar* del proyecto). Los pagos viejos quedan sin dato.
let asegurada = null;
function asegurarUsuarioPagos() {
  if (!asegurada) {
    asegurada = sql`ALTER TABLE pagos ADD COLUMN IF NOT EXISTS usuario TEXT`.catch((err) => {
      asegurada = null; // se vuelve a intentar la próxima vez
      throw err;
    });
  }
  return asegurada;
}

// Moneda para mostrar: los bancos guardan "BS", "VES", "USD", "USDT"...
function monedaDe(moneda) {
  const m = String(moneda || '').trim().toUpperCase();
  if (/^(BS|VES|VEF)/.test(m)) return 'Bs';
  if (m === 'USDT') return 'USDT';
  if (m === 'USD' || m === '$') return '$';
  return m || '$';
}

const FECHA = /^\d{4}-\d{2}-\d{2}$/;

// desde / hasta: días (AAAA-MM-DD) en hora de Venezuela, ambos incluidos.
async function listarPagos({ desde, hasta, bancoId = null }) {
  if (!FECHA.test(String(desde || '')) || !FECHA.test(String(hasta || ''))) {
    const e = new Error('Fechas inválidas (usa AAAA-MM-DD)');
    e.status = 400;
    throw e;
  }
  await asegurarUsuarioPagos();
  const banco = Number.isInteger(Number(bancoId)) && Number(bancoId) > 0 ? Number(bancoId) : null;
  // La fecha de pagos se guarda con NOW() (hora UTC sin zona): se pasa a hora de Venezuela
  const filas = await sql.query(`
    SELECT p.id, p.pedido_venta_id, p.monto, p.referencia, p.tasa, p.usuario,
           to_char(p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}', 'YYYY-MM-DD"T"HH24:MI:SS') AS fecha,
           p.banco_id, b.nombre AS banco_nombre, b.moneda AS banco_moneda,
           p.forma_pago_id, f.nombre AS forma_nombre,
           pv.nombre_cliente, pv.estado AS pedido_estado, pv.tasa_cambio_monto AS pedido_tasa,
           u.nombre AS usuario_nombre
    FROM pagos p
    LEFT JOIN bancos b ON b.id = p.banco_id
    LEFT JOIN formas_pago f ON f.id = p.forma_pago_id
    LEFT JOIN pedidos_venta pv ON pv.id = p.pedido_venta_id
    LEFT JOIN usuarios u ON LOWER(u.email) = LOWER(p.usuario)
    WHERE (p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date BETWEEN $1::date AND $2::date
      AND ($3::int IS NULL OR p.banco_id = $3::int)
    ORDER BY p.fecha DESC, p.id DESC
    LIMIT 5000`, [desde, hasta, banco]);

  return (filas || []).map((r) => {
    const moneda = monedaDe(r.banco_moneda);
    const monto = Number(r.monto) || 0;
    const tasaPago = Number(r.tasa);
    const tasaPedido = Number(r.pedido_tasa);
    // Tasa para pasar bolívares a dólares: la del pago; si no sirve, la del pedido
    const tasa = moneda === 'Bs' ? (tasaPago > 1 ? tasaPago : tasaPedido > 1 ? tasaPedido : null) : null;
    // En dólares o USDT es el mismo monto; en una moneda desconocida no se adivina
    const usd = moneda === 'Bs' ? (tasa ? Math.round((monto / tasa) * 100) / 100 : null)
      : (moneda === '$' || moneda === 'USDT') ? monto : null;
    return {
      id: r.id,
      fecha: r.fecha,
      pedido_id: r.pedido_venta_id,
      cliente: r.nombre_cliente || null,
      pedido_estado: r.pedido_estado || null,
      banco_id: r.banco_id,
      banco: r.banco_nombre || 'Sin banco',
      moneda,
      forma: r.forma_nombre || 'Sin forma de pago',
      referencia: r.referencia || '',
      monto,
      tasa,
      usd,
      registro: r.usuario ? (r.usuario_nombre || r.usuario) : null,
    };
  });
}

module.exports = { asegurarUsuarioPagos, listarPagos, monedaDe };
