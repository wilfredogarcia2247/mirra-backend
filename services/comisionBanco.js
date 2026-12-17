// Comisión que Bancamiga descuenta al instante de cada pago móvil que entra (decisión del dueño 2026-12-16:
// 1,5 %, solo pago móvil, desde el 1 de diciembre de 2026). Los pagos se guardan completos, así que Contabilidad
// resta esta comisión sola, en el mes en que entró el pago. No toca pagos ni pedidos.
//
// - Cuentan también los pagos de pedidos pendientes o cancelados: el banco cobra igual al caer el dinero.
// - La inicial de Cashea cuenta si entró por pago móvil a Bancamiga; la parte financiada no (va en la cuenta Cashea).
// - Pagos viejos de Cashea (antes de la pestaña Cashea del 12-12): se anotaban como UN pago móvil por el total del
//   pedido con "Cashea" en la referencia, pero casi todo lo pagó Cashea, no entró por pago móvil. No cuentan
//   (decisión del dueño 2026-12-17; la parte de inicial que traían, poca, queda fuera también).
// - El porcentaje se guarda por tramos en contab_config (clave 'comision_bancamiga'): [{ desde, pct }]. Cambiarlo
//   desde una fecha no altera lo anterior.
const { asegurarUsuarioPagos, monedaDe } = require('./pagosLista');

const CLAVE = 'comision_bancamiga';
const DESDE = '2026-12-01';
const INICIAL = [{ desde: DESDE, pct: 1.5 }];
const ZONA = 'America/Caracas';

const num = (v) => Number(v || 0);
const dinero = (v) => Math.round((num(v) + Number.EPSILON) * 100) / 100;

function tramosDe(cfg) {
  const t = cfg?.[CLAVE]?.tramos;
  const lista = Array.isArray(t) && t.length ? t : INICIAL;
  return lista.map((x) => ({ desde: String(x.desde), pct: num(x.pct) })).sort((a, b) => (a.desde < b.desde ? -1 : 1));
}

/** Porcentaje que regía un día (AAAA-MM-DD); 0 antes del primer tramo. */
function pctDelDia(tramos, dia) {
  let pct = 0;
  for (const t of tramos) if (t.desde <= dia) pct = t.pct;
  return pct;
}

/** Suma la comisión de una lista de pagos { dia, monto, moneda, tasa, tasa_pedido }. */
function calcular(pagos, tramos) {
  let bs = 0;
  let usd = 0;
  let recibido = 0;
  let cantidad = 0;
  let sinTasa = 0;
  for (const p of pagos) {
    const pct = pctDelDia(tramos, p.dia);
    if (!(pct > 0)) continue;
    const monto = num(p.monto);
    cantidad += 1;
    if (monedaDe(p.moneda) === 'Bs') {
      // La tasa del pago; si no sirve, la del pedido (igual que Finanzas → Pagos)
      const tasa = num(p.tasa) > 1 ? num(p.tasa) : num(p.tasa_pedido) > 1 ? num(p.tasa_pedido) : 0;
      recibido += monto;
      bs += (monto * pct) / 100;
      if (tasa > 0) usd += (monto * pct) / 100 / tasa;
      else sinTasa += 1;
    } else usd += (monto * pct) / 100;
  }
  return { total: dinero(usd), bs: dinero(bs), recibido_bs: dinero(recibido), pagos: cantidad, sin_tasa: sinTasa };
}

/** Comisión del período (días de Venezuela, ambos incluidos). */
async function comisionBanco(sql, cfg, inicio, fin) {
  const tramos = tramosDe(cfg);
  const vigente = pctDelDia(tramos, fin);
  const vacio = { total: 0, bs: 0, recibido_bs: 0, pagos: 0, sin_tasa: 0, pct: vigente };
  if (fin < tramos[0].desde) return vacio;
  await asegurarUsuarioPagos();
  const rows = await sql.query(`
    SELECT p.monto, p.tasa, b.moneda, pv.tasa_cambio_monto AS tasa_pedido,
      to_char(p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}', 'YYYY-MM-DD') AS dia
    FROM pagos p
    JOIN bancos b ON b.id = p.banco_id
    JOIN formas_pago f ON f.id = p.forma_pago_id
    LEFT JOIN pedidos_venta pv ON pv.id = p.pedido_venta_id
    WHERE (p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date BETWEEN $1::date AND $2::date
      AND b.nombre ILIKE '%bancamiga%'
      AND translate(LOWER(f.nombre), 'ó', 'o') ~ 'pago[[:space:]]*movil'
      AND COALESCE(p.monto, 0) > 0
      AND NOT (p.cashea_parte IS NULL AND COALESCE(p.referencia, '') ILIKE '%cashea%')
  `, [inicio, fin]);
  return { ...calcular(rows, tramos), pct: vigente };
}

/** Nuevo porcentaje desde una fecha: lo anterior a esa fecha queda igual. */
async function guardarPorcentaje(sql, cfg, pct, desde) {
  const tramos = [...tramosDe(cfg).filter((t) => t.desde < desde), { desde, pct }];
  await sql`INSERT INTO contab_config (clave, valor) VALUES (${CLAVE}, ${JSON.stringify({ tramos })}::jsonb)
    ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, actualizado_en = NOW()`;
  return tramos;
}

module.exports = { DESDE, tramosDe, pctDelDia, calcular, comisionBanco, guardarPorcentaje };
