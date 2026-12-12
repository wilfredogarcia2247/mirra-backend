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
  // Columnas de Cashea (cashea_parte, cuotas, orden); require aquí para no cruzar los dos archivos al cargar
  const cashea = require('./cashea');
  await cashea.asegurarCashea();
  const banco = Number.isInteger(Number(bancoId)) && Number(bancoId) > 0 ? Number(bancoId) : null;
  // La fecha de pagos se guarda con NOW() (hora UTC sin zona): se pasa a hora de Venezuela
  const filas = await sql.query(`
    SELECT p.id, p.pedido_venta_id, p.monto, p.referencia, p.tasa, p.usuario, p.cashea_parte, p.cashea_cuotas, p.cashea_orden,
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

  const pagos = (filas || []).map((r) => {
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
      // Cashea: 'inicial' (entró al banco) o 'financiado' (lo paga Cashea: va en "Por cobrar a Cashea", no en los bancos)
      cashea: r.cashea_parte || null,
      cashea_cuotas: r.cashea_cuotas == null ? null : Number(r.cashea_cuotas),
      cashea_orden: r.cashea_orden || null,
    };
  });

  // Depósitos de Cashea: aparecen en su banco solo cuando se marcó "Llegó el depósito". No son venta.
  const depositos = await cashea.depositosEnPeriodo(desde, hasta, banco);
  for (const d of depositos) {
    const moneda = monedaDe(d.moneda);
    pagos.push({
      id: `deposito-${d.id}`,
      deposito_id: d.id,
      tipo: 'deposito_cashea',
      fecha: `${d.fecha}T${d.hora || '00:00:00'}`,
      pedido_id: null,
      cliente: `Depósito de Cashea · semana ${cashea.semanaTexto(d.semana)}`,
      pedido_estado: null,
      banco_id: d.banco_id,
      banco: d.banco || 'Sin banco',
      moneda,
      forma: 'Depósito de Cashea',
      referencia: d.referencia || '',
      monto: Number(d.monto) || 0,
      tasa: d.tasa == null ? null : Number(d.tasa),
      usd: Number(d.monto_usd) || 0,
      registro: d.usuario ? (d.usuario_nombre || d.usuario) : null,
      cashea: null,
      cashea_cuotas: null,
      cashea_orden: null,
    });
  }
  pagos.sort((a, b) => (a.fecha < b.fecha ? 1 : a.fecha > b.fecha ? -1 : 0));
  return pagos;
}

module.exports = { asegurarUsuarioPagos, listarPagos, monedaDe };
