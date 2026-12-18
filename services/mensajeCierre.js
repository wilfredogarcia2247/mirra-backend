// Datos para "Copiar cierre para WhatsApp" (2026-12-18): el mismo mensaje que la tienda armaba a mano.
// El texto lo arma el front (src/lib/mensajeCierre.ts); aquí solo se juntan los números del día.
//   - Tasa del día: la más usada en los pagos en Bs de ese día (si no hay, la de los pedidos; si no, la activa).
//   - Cobros por medio: del cuadre (services/cuadreDiario.js).
//   - Adicionales: recargos que no son delivery de los pedidos vendidos (bolsas, llaveros…). Unidades: el número
//     al principio del motivo ("2 bolsas de regalo") o 1 por recargo.
//   - Gastos: envíos MRW / Zoom anotados en Contabilidad ese día + deliverys de los pedidos (cuadre).
//   - Por cobrar: entregados hoy por cobrar (cierre), pagos de hoy de cuentas por cobrar y lo que queda pendiente.
const { esRecargoDelivery } = require('./recargosPedido');
const { ESTADOS_COMPLETADOS } = require('./clientesFrecuentes');
const { monedaDe } = require('./pagosLista');
const { asegurarPorCobrar } = require('./porCobrar');

const ZONA = 'America/Caracas';
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const dinero = (v) => Math.round((num(v) + Number.EPSILON) * 100) / 100;
const sinAcentos = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function moda(valores) {
  const cuenta = new Map();
  for (const v of valores) if (v > 1) cuenta.set(v, (cuenta.get(v) || 0) + 1);
  let mejor = null;
  for (const [v, n] of cuenta) if (!mejor || n > mejor[1]) mejor = [v, n];
  return mejor ? mejor[0] : null;
}

function cobrosPorTipo(medios) {
  const r = { punto_bs: 0, pago_movil_bs: 0, efectivo_bs: 0, otros_bs: 0, cashea_usd: 0, efectivo_usd: 0, binance_usd: 0, otros_usd: 0, total_bs: 0 };
  for (const m of medios || []) {
    const n = sinAcentos(m.medio);
    if (m.moneda === 'Bs') {
      r.total_bs += num(m.monto);
      if (n.startsWith('punto')) r.punto_bs += num(m.monto);
      else if (n.startsWith('pago movil')) r.pago_movil_bs += num(m.monto);
      else if (n.startsWith('efectivo')) r.efectivo_bs += num(m.monto);
      else r.otros_bs += num(m.monto);
    } else if (n.startsWith('cashea (lo que financia')) r.cashea_usd += num(m.usd);
    else if (n.includes('binance')) r.binance_usd += num(m.usd);
    else if (n.startsWith('efectivo')) r.efectivo_usd += num(m.usd);
    else r.otros_usd += num(m.usd);
  }
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, dinero(v)]));
}

function adicionalesDe(pedidos, tasaDia) {
  const r = { bolsas: { uds: 0, bs: 0 }, llaveros: { uds: 0, bs: 0 }, otros: { uds: 0, bs: 0 } };
  for (const p of pedidos || []) {
    for (const a of p.ajustes || []) {
      if (a.tipo !== 'recargo' || esRecargoDelivery(a.motivo)) continue;
      const motivo = sinAcentos(a.motivo);
      const cantidad = Number((motivo.match(/^\s*(\d{1,3})\b/) || [])[1]) || 1;
      const bs = a.monto_bs != null ? num(a.monto_bs) : num(a.monto_usd) * (num(p.tasa_cambio) || tasaDia || 0);
      const g = /bols/.test(motivo) ? r.bolsas : /llaver/.test(motivo) ? r.llaveros : r.otros;
      g.uds += cantidad;
      g.bs += bs;
    }
  }
  for (const g of Object.values(r)) g.bs = dinero(g.bs);
  return r;
}

/** Total en $ de varios pedidos (productos − cupón − mayor − descuentos + recargos), como el resto del sistema. */
async function totalesPedidos(sql, ids) {
  if (!ids.length) return new Map();
  const rows = await sql.query(`
    SELECT pv.id,
      GREATEST(0, l.subtotal - COALESCE(pv.descuento_cupon, 0) - COALESCE(pv.descuento_mayor, 0)
        - COALESCE((SELECT SUM(CASE WHEN LOWER(a.modo) = 'porcentaje' THEN l.subtotal * a.valor / 100 ELSE a.valor END)
            FROM pedido_venta_ajustes a WHERE a.pedido_venta_id = pv.id AND LOWER(a.tipo) = 'descuento'), 0)
        + COALESCE((SELECT SUM(CASE WHEN LOWER(a.modo) = 'porcentaje' THEN l.subtotal * a.valor / 100 ELSE a.valor END)
            FROM pedido_venta_ajustes a WHERE a.pedido_venta_id = pv.id AND LOWER(a.tipo) = 'recargo'), 0)) AS total
    FROM pedidos_venta pv
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(COALESCE(pvp.cantidad, 0) * COALESCE(pvp.precio_venta, prod.precio_venta, 0)), 0) AS subtotal
      FROM pedido_venta_productos pvp LEFT JOIN productos prod ON prod.id = pvp.producto_id
      WHERE pvp.pedido_venta_id = pv.id
    ) l
    WHERE pv.id = ANY($1::int[])`, [ids]);
  return new Map(rows.map((r) => [Number(r.id), dinero(r.total)]));
}

async function datosMensajeCierre(sql, fecha, close, cuadre) {
  await asegurarPorCobrar(sql);

  // Tasa del día
  const tasasPagos = await sql.query(`
    SELECT p.tasa FROM pagos p JOIN bancos b ON b.id = p.banco_id
    WHERE (p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date = $1::date AND COALESCE(p.monto, 0) > 0
      AND UPPER(COALESCE(b.moneda, '')) IN ('BS', 'VES', 'VEF')`, [fecha]);
  const tasaDia = moda(tasasPagos.map((r) => num(r.tasa)))
    || moda((close?.pedidos || []).map((p) => num(p.tasa_cambio)))
    || num(cuadre?.tasa_activa) || null;

  const cobros = cobrosPorTipo(cuadre?.medios);

  // Envíos MRW / Zoom anotados en Contabilidad ese día
  let enviosBs = 0;
  const hayGastos = (await sql`SELECT to_regclass('public.contab_gastos') AS t`)[0]?.t;
  if (hayGastos) {
    const g = await sql`
      SELECT COALESCE(SUM(CASE WHEN moneda = 'BS' THEN monto ELSE monto_usd * ${tasaDia || 0} END), 0) AS bs
      FROM contab_gastos WHERE categoria = 'mrw' AND fecha = ${fecha}::date AND borrado_en IS NULL`;
    enviosBs = dinero(g[0]?.bs);
  }

  // Pagos de hoy a cuentas por cobrar (pedidos por cobrar completados antes de hoy)
  const pagosPC = await sql.query(`
    SELECT p.pedido_venta_id, p.monto, p.tasa, b.moneda, pv.tasa_cambio_monto
    FROM pagos p
    JOIN pedidos_venta pv ON pv.id = p.pedido_venta_id
    LEFT JOIN bancos b ON b.id = p.banco_id
    WHERE (p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date = $1::date AND COALESCE(p.monto, 0) > 0
      AND COALESCE(pv.por_cobrar, FALSE)
      AND pv.completado_en < $1::date`, [fecha]);
  let pagosPCUsd = 0;
  for (const p of pagosPC) {
    const t = num(p.tasa) > 1 ? num(p.tasa) : num(p.tasa_cambio_monto);
    pagosPCUsd += monedaDe(p.moneda) === 'Bs' ? (t > 1 ? num(p.monto) / t : 0) : num(p.monto);
  }

  // Lo que queda por cobrar en total (pedidos por cobrar completados que aún no pagan todo)
  const abiertos = await sql.query(`
    SELECT pv.id, pv.tasa_cambio_monto,
      COALESCE((SELECT json_agg(json_build_object('monto', p.monto, 'tasa', p.tasa, 'moneda', b.moneda))
        FROM pagos p LEFT JOIN bancos b ON b.id = p.banco_id
        WHERE p.pedido_venta_id = pv.id AND COALESCE(p.monto, 0) > 0), '[]') AS pagos
    FROM pedidos_venta pv
    WHERE COALESCE(pv.por_cobrar, FALSE) AND LOWER(TRIM(COALESCE(pv.estado, ''))) = ANY($1)`, [ESTADOS_COMPLETADOS]);
  const totales = await totalesPedidos(sql, abiertos.map((r) => Number(r.id)));
  let pendienteUsd = 0;
  let pendientePedidos = 0;
  for (const r of abiertos) {
    const pagado = (r.pagos || []).reduce((s, p) => {
      const t = num(p.tasa) > 1 ? num(p.tasa) : num(r.tasa_cambio_monto);
      return s + (monedaDe(p.moneda) === 'Bs' ? (t > 1 ? num(p.monto) / t : 0) : num(p.monto));
    }, 0);
    const falta = (totales.get(Number(r.id)) || 0) - pagado;
    if (falta > 0.5) {
      pendienteUsd += falta;
      pendientePedidos += 1;
    }
  }

  return {
    tasa_dia: tasaDia,
    cobros,
    adicionales: adicionalesDe(close?.pedidos, tasaDia),
    gastos: { envios_bs: enviosBs, delivery_bs: dinero(cuadre?.delivery_bs) },
    pagos_por_cobrar: { cantidad: pagosPC.length, usd: dinero(pagosPCUsd) },
    por_cobrar_pendiente: { pedidos: pendientePedidos, usd: dinero(pendienteUsd) },
  };
}

module.exports = { datosMensajeCierre, cobrosPorTipo, adicionalesDe };
