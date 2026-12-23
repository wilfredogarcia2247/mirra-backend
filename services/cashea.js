// Cashea (2026-12-12, maqueta aprobada maquetas/estilo-nuevo/panel-cashea-*.html).
// - En el pedido: la inicial que paga el cliente entra a su banco como cualquier pago, y la parte que
//   financia Cashea queda como otro pago en la cuenta "Cashea" (en $, "por cobrar").
// - En Finanzas → Pagos: lo que Cashea debe, por partes (3 cuotas: todo en la semana de la venta; 6 cuotas: la mitad
//   esa semana y la otra mitad 42 días después). "Llegó el depósito" guarda lo que llegó (tabla cashea_depositos,
//   con las partes que cubre) y anota como "Comisión de Cashea" en Contabilidad lo que tocaba − lo que llegó.
// - La parte financiada de un pedido cancelado no se cuenta como deuda (se muestra con su etiqueta).
// Sin tablas de los programadores tocadas: en pagos solo columnas nuevas (cashea_parte, cashea_cuotas,
// cashea_orden). Toda consulta a cashea_depositos debe filtrar borrado_en IS NULL.
const { neon } = require('@neondatabase/serverless');
const contab = require('./contabilidad');
const { monedaDe, asegurarUsuarioPagos } = require('./pagosLista');
const { asegurarPagoJunto } = require('./pagoJunto');

const sql = neon(process.env.DATABASE_URL);
const ZONA = 'America/Caracas';
const CUOTAS = [3, 6];
const FECHA = /^\d{4}-\d{2}-\d{2}$/;

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const dinero = (v) => Math.round((num(v) + Number.EPSILON) * 100) / 100;
const error = (status, mensaje) => Object.assign(new Error(mensaje), { status });

// ---------------------------------------------------------------------------
// Tablas y columnas (se crean solas; los ALTER después del CREATE)
// ---------------------------------------------------------------------------
let asegurado = null;
function asegurarCashea() {
  if (!asegurado) {
    asegurado = (async () => {
      await asegurarUsuarioPagos();
      await sql`ALTER TABLE pagos ADD COLUMN IF NOT EXISTS cashea_parte TEXT`; // 'inicial' | 'financiado'
      await sql`ALTER TABLE pagos ADD COLUMN IF NOT EXISTS cashea_cuotas INTEGER`;
      await sql`ALTER TABLE pagos ADD COLUMN IF NOT EXISTS cashea_orden TEXT`;
      await asegurarPagoJunto(sql);
      await sql`CREATE TABLE IF NOT EXISTS cashea_depositos (
        id SERIAL PRIMARY KEY,
        semana DATE NOT NULL,
        fecha DATE NOT NULL,
        banco_id INTEGER,
        monto NUMERIC(16,2) NOT NULL DEFAULT 0,
        tasa NUMERIC(14,4),
        monto_usd NUMERIC(14,2) NOT NULL DEFAULT 0,
        comision_usd NUMERIC(14,2) NOT NULL DEFAULT 0,
        referencia TEXT,
        gasto_id INTEGER,
        usuario TEXT,
        creado_en TIMESTAMPTZ DEFAULT NOW(),
        borrado_en TIMESTAMPTZ,
        borrado_por TEXT
      )`;
      await sql`CREATE INDEX IF NOT EXISTS cashea_depositos_semana_idx ON cashea_depositos (semana)`;
      await sql`ALTER TABLE cashea_depositos ADD COLUMN IF NOT EXISTS partes JSONB`; // ['pagoId:parte', ...]
      await contab.asegurarContabilidad(sql);
    })().catch((err) => {
      asegurado = null; // se vuelve a intentar la próxima vez
      throw err;
    });
  }
  return asegurado;
}

/**
 * Cuenta "Cashea" (banco en $) y forma de pago "Cashea": se buscan por nombre y, si no existen,
 * se crean la primera vez. Se recuerdan en contab_config (clave 'cashea').
 */
async function cuentaCashea() {
  await asegurarCashea();
  const cfg = await sql`SELECT valor FROM contab_config WHERE clave = 'cashea'`;
  const guardado = cfg[0]?.valor || {};
  if (guardado.banco_id && guardado.forma_pago_id) {
    const ok = await sql`SELECT
      EXISTS (SELECT 1 FROM bancos WHERE id = ${guardado.banco_id}) AS b,
      EXISTS (SELECT 1 FROM formas_pago WHERE id = ${guardado.forma_pago_id}) AS f`;
    if (ok[0]?.b && ok[0]?.f) return { banco_id: Number(guardado.banco_id), forma_pago_id: Number(guardado.forma_pago_id) };
  }
  let banco = (await sql`SELECT id FROM bancos WHERE LOWER(TRIM(nombre)) = 'cashea' ORDER BY id LIMIT 1`)[0];
  if (!banco) banco = (await sql`INSERT INTO bancos (nombre, moneda) VALUES ('Cashea', 'USD') RETURNING id`)[0];
  let forma = (await sql`SELECT id FROM formas_pago WHERE LOWER(TRIM(nombre)) = 'cashea' ORDER BY id LIMIT 1`)[0];
  if (!forma) forma = (await sql`INSERT INTO formas_pago (nombre) VALUES ('Cashea') RETURNING id`)[0];
  const ligado = await sql`SELECT 1 FROM banco_formas_pago WHERE banco_id = ${banco.id} AND forma_pago_id = ${forma.id} LIMIT 1`;
  if (!ligado.length) {
    await sql`INSERT INTO banco_formas_pago (banco_id, forma_pago_id, detalles) VALUES (${banco.id}, ${forma.id}, ${JSON.stringify({ nota: 'Parte que financia Cashea (por cobrar)' })})`;
  }
  const valor = { banco_id: banco.id, forma_pago_id: forma.id };
  await sql`INSERT INTO contab_config (clave, valor, actualizado_en) VALUES ('cashea', ${JSON.stringify(valor)}, NOW())
    ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, actualizado_en = NOW()`;
  return valor;
}

// ---------------------------------------------------------------------------
// Total del pedido y lo ya pagado (en $)
// ---------------------------------------------------------------------------
async function tasaActivaBs() {
  const r = await sql`SELECT monto FROM tasas_cambio WHERE activo = TRUE ORDER BY id DESC LIMIT 1`;
  return num(r[0]?.monto);
}

/** Total en $ = productos − cupón − descuento al mayor − descuentos + recargos (igual que el resto del sistema). */
async function totalPedidoUsd(pedidoId) {
  const r = await sql`
    WITH l AS (
      SELECT COALESCE(SUM(COALESCE(pvp.cantidad, 0) * COALESCE(pvp.precio_venta, prod.precio_venta, 0)), 0) AS subtotal
      FROM pedido_venta_productos pvp
      LEFT JOIN productos prod ON prod.id = pvp.producto_id
      WHERE pvp.pedido_venta_id = ${pedidoId}
    )
    SELECT l.subtotal,
      COALESCE(pv.descuento_cupon, 0) AS cupon,
      COALESCE(pv.descuento_mayor, 0) AS mayor,
      COALESCE((SELECT SUM(CASE WHEN LOWER(a.modo) = 'porcentaje' THEN l.subtotal * a.valor / 100 ELSE a.valor END)
        FROM pedido_venta_ajustes a WHERE a.pedido_venta_id = pv.id AND LOWER(a.tipo) = 'descuento'), 0) AS descuentos,
      COALESCE((SELECT SUM(CASE WHEN LOWER(a.modo) = 'porcentaje' THEN l.subtotal * a.valor / 100 ELSE a.valor END)
        FROM pedido_venta_ajustes a WHERE a.pedido_venta_id = pv.id AND LOWER(a.tipo) = 'recargo'), 0) AS recargos
    FROM pedidos_venta pv, l
    WHERE pv.id = ${pedidoId}`;
  const x = r[0];
  if (!x) return 0;
  return dinero(Math.max(0, num(x.subtotal) - num(x.cupon) - num(x.mayor) - num(x.descuentos) + num(x.recargos)));
}

/** Un pago en $: en Bs se divide por su tasa (o la del pedido); en $ o USDT es el mismo monto. */
function pagoEnUsd(monto, monedaBanco, tasaPago, tasaPedido) {
  const m = monedaDe(monedaBanco);
  if (m === 'Bs') {
    const t = num(tasaPago) > 1 ? num(tasaPago) : num(tasaPedido) > 1 ? num(tasaPedido) : 0;
    return t > 0 ? num(monto) / t : 0;
  }
  return num(monto);
}

async function pagadoUsd(pedidoId, tasaPedido) {
  const rows = await sql`SELECT p.monto, p.tasa, b.moneda FROM pagos p LEFT JOIN bancos b ON b.id = p.banco_id
    WHERE p.pedido_venta_id = ${pedidoId}`;
  return dinero(rows.reduce((s, p) => s + pagoEnUsd(p.monto, p.moneda, p.tasa, tasaPedido), 0));
}

// ---------------------------------------------------------------------------
// Registrar el pago con Cashea de un pedido
// ---------------------------------------------------------------------------
/**
 * datos: { inicial: { banco_id, forma_pago_id, monto, referencia, fecha_transaccion }, cuotas: 3|6, orden }
 * Guarda dos pagos: la inicial (en su banco) y la parte de Cashea (calculada aquí: total − pagado − inicial).
 * Con { sin_inicial: true } (promoción de Cashea, 2026-12-16) no hay inicial: un solo pago, todo lo financia Cashea.
 * Con { aparte: { banco_id, forma_pago_id, monto, referencia, fecha_transaccion, ajuste_ids } } (2026-12-23) el cliente
 * paga aparte (pago normal, fuera de Cashea) los recargos marcados del pedido (delivery, bolsa...): Cashea no los financia.
 * Con aparte.junto = true lo pagó en la MISMA transferencia que la inicial: inicial.monto es lo que pagó en total; lo de
 * aparte (los recargos marcados) se separa solo y se guarda con el banco, forma y referencia de la inicial, unido a ella.
 */
async function registrarPagoCashea(pedidoId, datos, usuario) {
  return guardarPagoCashea(await prepararPagoCashea(pedidoId, datos), usuario);
}

/** Revisa los datos y calcula los montos, sin guardar nada (para avisar antes de producir). */
async function prepararPagoCashea(pedidoId, datos) {
  const id = Number(pedidoId);
  if (!Number.isInteger(id) || id <= 0) throw error(400, 'Pedido inválido');
  const d = datos || {};
  const sinInicial = d.sin_inicial === true; // a propósito: si solo falta la inicial, se avisa
  const ini = (!sinInicial && d.inicial) || {};
  const cuotas = Number(d.cuotas);
  if (!CUOTAS.includes(cuotas)) throw error(400, 'Elige en cuántas cuotas paga el cliente (3 o 6)');
  const bancoId = Number(ini.banco_id);
  const formaId = Number(ini.forma_pago_id);
  let monto = num(ini.monto);
  const referencia = String(ini.referencia || '').trim().slice(0, 120);
  const orden = String(d.orden || '').trim().slice(0, 60) || null;
  if (!sinInicial) {
    if (!Number.isInteger(bancoId) || bancoId <= 0) throw error(400, 'Elige el banco de la inicial');
    if (!Number.isInteger(formaId) || formaId <= 0) throw error(400, 'Elige la forma de pago de la inicial');
    if (!(monto > 0)) throw error(400, 'Escribe el monto de la inicial');
    if (!referencia) throw error(400, 'Escribe la referencia de la inicial');
  }

  const [cuenta, pedRows, bancoRows, total] = await Promise.all([
    cuentaCashea(),
    sql`SELECT id, estado, tasa_cambio_monto FROM pedidos_venta WHERE id = ${id}`,
    sinInicial ? [] : sql`SELECT moneda FROM bancos WHERE id = ${bancoId}`,
    totalPedidoUsd(id),
  ]);
  if (!sinInicial && bancoId === cuenta.banco_id) throw error(400, 'La inicial va al banco donde la pagó el cliente, no a Cashea');
  const junto = !!(d.aparte && d.aparte.junto === true);
  if (junto && sinInicial) throw error(400, 'Sin inicial no hay pago con el que juntar lo de aparte');
  const aparte = await prepararAparte(id, junto
    ? { ...d.aparte, banco_id: bancoId, forma_pago_id: formaId, referencia, fecha_transaccion: ini.fecha_transaccion, monto: 1 }
    : d.aparte, cuenta);
  if (aparte) aparte.junto = junto;

  const ped = pedRows[0];
  if (!ped) throw error(404, 'Pedido no encontrado');
  const estado = String(ped.estado || '').trim().toLowerCase();
  if (estado.startsWith('cancel')) throw error(400, 'El pedido está cancelado');
  if (estado.startsWith('complet')) throw error(400, 'El pedido ya está completado');
  const banco = bancoRows[0];
  if (!sinInicial && !banco) throw error(400, 'Banco no encontrado');

  const tasaPedido = num(ped.tasa_cambio_monto) > 1 ? num(ped.tasa_cambio_monto) : await tasaActivaBs();
  const enBs = !sinInicial && monedaDe(banco.moneda) === 'Bs';
  if (enBs && !(tasaPedido > 0)) throw error(400, 'El pedido no tiene tasa de cambio');
  if (aparte && aparte.junto) {
    // Lo de aparte sale del mismo pago: los recargos marcados en la moneda de ese banco; el resto es la inicial
    aparte.monto = enBs ? dinero(aparte.recargosUsd * tasaPedido) : aparte.recargosUsd;
    monto = dinero(monto - aparte.monto);
    if (!(monto > 0)) throw error(400, 'Lo que pagó no alcanza para lo de aparte: escribe el monto completo del pago (inicial + aparte)');
  }
  const inicialUsd = dinero(enBs ? monto / tasaPedido : monto);
  const pagado = await pagadoUsd(id, tasaPedido);
  const aparteUsd = aparte ? dinero(aparte.enBs ? aparte.monto / tasaPedido : aparte.monto) : 0;
  if (aparte) {
    if (aparte.enBs && !(tasaPedido > 0)) throw error(400, 'El pedido no tiene tasa de cambio');
    if (aparteUsd > dinero(aparte.recargosUsd + 0.5)) {
      throw error(400, `Lo que paga aparte (${aparteUsd.toFixed(2)} $) es más que los recargos marcados (${aparte.recargosUsd.toFixed(2)} $)`);
    }
  }
  const financiado = dinero(total - pagado - inicialUsd - aparteUsd);
  if (!(financiado > 0)) throw error(400, sinInicial ? 'El pedido ya está pagado: no queda nada para Cashea' : 'La inicial ya cubre el total: regístralo como pago normal');

  let fechaTx = null;
  if (ini.fecha_transaccion) {
    const f = new Date(ini.fecha_transaccion);
    if (!Number.isNaN(f.getTime())) fechaTx = f.toISOString();
  }
  return { id, sinInicial, formaId, bancoId, monto, referencia, fechaTx, enBs, tasaPedido, cuotas, orden, cuenta, financiado, total, inicialUsd, aparte, aparteUsd };
}

/** Recargos que el cliente paga aparte: revisa el pago y suma en $ los recargos marcados de ESTE pedido. */
async function prepararAparte(pedidoId, a, cuenta) {
  if (!a) return null;
  const ids = [...new Set((Array.isArray(a.ajuste_ids) ? a.ajuste_ids : []).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) throw error(400, 'Marca qué recargos paga aparte');
  const bancoId = Number(a.banco_id);
  const formaId = Number(a.forma_pago_id);
  const monto = num(a.monto);
  const referencia = String(a.referencia || '').trim().slice(0, 120);
  if (!Number.isInteger(bancoId) || bancoId <= 0) throw error(400, 'Elige el banco de lo que paga aparte');
  if (bancoId === cuenta.banco_id) throw error(400, 'Lo que paga aparte va al banco donde lo pagó el cliente, no a Cashea');
  if (!Number.isInteger(formaId) || formaId <= 0) throw error(400, 'Elige la forma de pago de lo que paga aparte');
  if (!(monto > 0)) throw error(400, 'Escribe el monto de lo que paga aparte');
  const [bancoRows, formaRows, recargos] = await Promise.all([
    sql`SELECT moneda FROM bancos WHERE id = ${bancoId}`,
    sql`SELECT nombre FROM formas_pago WHERE id = ${formaId}`,
    sql`
      WITH l AS (
        SELECT COALESCE(SUM(COALESCE(pvp.cantidad, 0) * COALESCE(pvp.precio_venta, prod.precio_venta, 0)), 0) AS subtotal
        FROM pedido_venta_productos pvp LEFT JOIN productos prod ON prod.id = pvp.producto_id
        WHERE pvp.pedido_venta_id = ${pedidoId}
      )
      SELECT a.id, CASE WHEN LOWER(a.modo) = 'porcentaje' THEN l.subtotal * a.valor / 100 ELSE a.valor END AS usd
      FROM pedido_venta_ajustes a, l
      WHERE a.pedido_venta_id = ${pedidoId} AND LOWER(a.tipo) = 'recargo' AND a.id = ANY(${ids})`,
  ]);
  if (!bancoRows[0]) throw error(400, 'Banco no encontrado');
  if (!formaRows[0]) throw error(400, 'Forma de pago no encontrada');
  if (recargos.length !== ids.length) throw error(400, 'Algún recargo marcado ya no está en el pedido: vuelve a abrir el pago');
  const esEfectivo = /efect/i.test(String(formaRows[0].nombre || ''));
  if (!esEfectivo && !referencia) throw error(400, 'Escribe la referencia de lo que paga aparte');
  let fechaTx = null;
  if (a.fecha_transaccion) {
    const f = new Date(a.fecha_transaccion);
    if (!Number.isNaN(f.getTime())) fechaTx = f.toISOString();
  }
  return {
    bancoId, formaId, monto, referencia: referencia || null, fechaTx, ajusteIds: ids,
    enBs: monedaDe(bancoRows[0].moneda) === 'Bs',
    recargosUsd: dinero(recargos.reduce((s, r) => s + num(r.usd), 0)),
  };
}

/** Guarda los dos pagos juntos: quedan los dos o ninguno (sin inicial, solo el de Cashea). */
async function guardarPagoCashea(datos, usuario) {
  const { id, sinInicial, formaId, bancoId, monto, referencia, fechaTx, enBs, tasaPedido, cuotas, orden, cuenta, financiado, total, inicialUsd, aparte, aparteUsd } = datos;
  // En Bs la tasa del pago es la del pedido; en $ o USDT, 1 (así todo el sistema lo lee como dólares)
  const consultas = [];
  // Lo que paga aparte (recargos): un pago normal, sin marca de Cashea (si fue junto con la inicial, va después de ella)
  if (aparte && !aparte.junto) consultas.push(sql`
    INSERT INTO pagos (pedido_venta_id, forma_pago_id, banco_id, monto, referencia, fecha_transaccion, fecha, tasa, tasa_simbolo, usuario)
    VALUES (${id}, ${aparte.formaId}, ${aparte.bancoId}, ${dinero(aparte.monto)}, ${aparte.referencia}, ${aparte.fechaTx}, NOW(),
      ${aparte.enBs ? tasaPedido : 1}, ${aparte.enBs ? 'VES' : 'USD'}, ${usuario || null})
    RETURNING *`);
  if (!sinInicial) consultas.push(sql`
    INSERT INTO pagos (pedido_venta_id, forma_pago_id, banco_id, monto, referencia, fecha_transaccion, fecha, tasa, tasa_simbolo,
      usuario, cashea_parte, cashea_cuotas, cashea_orden)
    VALUES (${id}, ${formaId}, ${bancoId}, ${dinero(monto)}, ${referencia}, ${fechaTx}, NOW(),
      ${enBs ? tasaPedido : 1}, ${enBs ? 'VES' : 'USD'}, ${usuario || null}, 'inicial', ${cuotas}, ${orden})
    RETURNING *`);
  if (aparte && aparte.junto) consultas.push(sql`
    INSERT INTO pagos (pedido_venta_id, forma_pago_id, banco_id, monto, referencia, fecha_transaccion, fecha, tasa, tasa_simbolo, usuario, pago_junto_id)
    VALUES (${id}, ${aparte.formaId}, ${aparte.bancoId}, ${dinero(aparte.monto)}, ${aparte.referencia}, ${aparte.fechaTx}, NOW(),
      ${aparte.enBs ? tasaPedido : 1}, ${aparte.enBs ? 'VES' : 'USD'}, ${usuario || null}, (SELECT MAX(i.id) FROM pagos i WHERE i.pedido_venta_id = ${id} AND i.cashea_parte = 'inicial'))
    RETURNING *`);
  consultas.push(sql`
    INSERT INTO pagos (pedido_venta_id, forma_pago_id, banco_id, monto, referencia, fecha_transaccion, fecha, tasa, tasa_simbolo,
      usuario, cashea_parte, cashea_cuotas, cashea_orden)
    VALUES (${id}, ${cuenta.forma_pago_id}, ${cuenta.banco_id}, ${financiado}, ${orden ? `Orden Cashea ${orden}` : 'Cashea'}, ${fechaTx}, NOW(),
      1, 'USD', ${usuario || null}, 'financiado', ${cuotas}, ${orden})
    RETURNING *`);
  const filas = await sql.transaction(consultas);
  const parteCashea = filas[filas.length - 1][0];
  const pagoAparte = !aparte ? null : aparte.junto ? filas[1][0] : filas[0][0];
  const inicial = sinInicial ? null : filas[aparte && !aparte.junto ? 1 : 0][0];
  return { inicial, cashea: parteCashea, aparte: pagoAparte, aparte_usd: aparteUsd || 0, total, inicial_usd: inicialUsd, financiado };
}

// ---------------------------------------------------------------------------
// Por cobrar a Cashea, por partes (modelo Express, condiciones de Cashea 2026-12):
// - 3 cuotas: Cashea adelanta todo lo financiado en el depósito de la semana de la venta.
// - 6 cuotas: el primer adelanto es de 3 cuotas (la mitad) y el resto llega 42 días después (3 cuotas).
// Cada parte se cobra en la semana (lunes a domingo) que le toca; Cashea deposita mar/mié de la semana siguiente.
// "Debería llegar ≈" usa las tarifas (servicio 5 % de la venta + adelanto 4 % de lo financiado, en la 1.ª parte);
// es solo referencia: la comisión que se anota es lo que tocaba − lo que llegó de verdad.
// ---------------------------------------------------------------------------
const DIAS_SEGUNDA_PARTE = 42;
const TARIFAS = { servicio_pct: 5, adelanto_pct: 4 };

function semanaTexto(lunes) {
  const fmt = (f) => new Date(`${f}T12:00:00Z`).toLocaleDateString('es-VE', { day: 'numeric', month: 'short', timeZone: 'UTC' }).replace('.', '');
  const domingo = contab.sumarDias(lunes, 6);
  return `${fmt(lunes)} al ${fmt(domingo)}`;
}

/** Miércoles de la semana siguiente: el último día en que Cashea suele depositar lo de esa semana. */
const llegaHasta = (lunes) => contab.sumarDias(lunes, 9);

async function tarifas() {
  const r = await sql`SELECT valor FROM contab_config WHERE clave = 'cashea'`;
  const t = r[0]?.valor?.tarifas || {};
  return {
    servicio_pct: Number.isFinite(Number(t.servicio_pct)) ? Number(t.servicio_pct) : TARIFAS.servicio_pct,
    adelanto_pct: Number.isFinite(Number(t.adelanto_pct)) ? Number(t.adelanto_pct) : TARIFAS.adelanto_pct,
  };
}

/** Divide la parte financiada de un pedido en las partes que deposita Cashea. */
function partesDe(p, tar) {
  const financiado = dinero(p.monto);
  const cuotas = Number(p.cashea_cuotas) || 3;
  const venta = dinero(financiado + num(p.inicial_usd));
  const comisionEstimada = dinero((venta * tar.servicio_pct) / 100 + (financiado * tar.adelanto_pct) / 100);
  const semana1 = contab.lunesDe(p.dia);
  if (cuotas === 6) {
    const uno = dinero(financiado / 2);
    const dos = dinero(financiado - uno);
    return [
      { parte: 1, de: 2, semana: semana1, monto: uno, esperado: dinero(Math.max(0, uno - comisionEstimada)) },
      { parte: 2, de: 2, semana: contab.lunesDe(contab.sumarDias(p.dia, DIAS_SEGUNDA_PARTE)), monto: dos, esperado: dos },
    ];
  }
  return [{ parte: 1, de: 1, semana: semana1, monto: financiado, esperado: dinero(Math.max(0, financiado - comisionEstimada)) }];
}

const clave = (pagoId, parte) => `${pagoId}:${parte}`;

/** Todas las partes (con su estado) y los depósitos guardados. */
async function cargarPartes(pedidoId = null) {
  await asegurarCashea();
  const tar = await tarifas();
  const [pagos, depositos] = await Promise.all([
    sql.query(`
      SELECT p.id, p.pedido_venta_id, p.monto, p.cashea_cuotas, p.cashea_orden,
        to_char((p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date, 'YYYY-MM-DD') AS dia,
        pv.nombre_cliente, pv.estado, pv.tasa_cambio_monto,
        (SELECT json_agg(json_build_object('monto', i.monto, 'moneda', b.moneda, 'tasa', i.tasa))
           FROM pagos i LEFT JOIN bancos b ON b.id = i.banco_id
          WHERE i.pedido_venta_id = p.pedido_venta_id AND i.cashea_parte = 'inicial') AS iniciales,
        (SELECT json_agg(json_build_object('monto', o.monto, 'moneda', b.moneda, 'tasa', o.tasa))
           FROM pagos o LEFT JOIN bancos b ON b.id = o.banco_id
          WHERE o.pedido_venta_id = p.pedido_venta_id AND o.cashea_parte IS NULL) AS otros_pagos
      FROM pagos p
      LEFT JOIN pedidos_venta pv ON pv.id = p.pedido_venta_id
      WHERE p.cashea_parte = 'financiado' AND ($1::int IS NULL OR p.pedido_venta_id = $1::int)
      ORDER BY p.fecha DESC, p.id DESC`, [pedidoId]),
    sql.query(`
      SELECT d.id, to_char(d.semana, 'YYYY-MM-DD') AS semana, to_char(d.fecha, 'YYYY-MM-DD') AS fecha,
        d.banco_id, b.nombre AS banco, b.moneda, d.monto, d.tasa, d.monto_usd, d.comision_usd, d.referencia, d.usuario,
        d.partes, u.nombre AS usuario_nombre
      FROM cashea_depositos d
      LEFT JOIN bancos b ON b.id = d.banco_id
      LEFT JOIN usuarios u ON LOWER(u.email) = LOWER(d.usuario)
      WHERE d.borrado_en IS NULL
      ORDER BY d.fecha DESC, d.id DESC`),
  ]);

  // Qué depósito cobró cada parte
  const cobradaPor = new Map();
  for (const d of depositos) {
    for (const k of Array.isArray(d.partes) ? d.partes : []) {
      if (!cobradaPor.has(String(k))) cobradaPor.set(String(k), { deposito_id: d.id, fecha: d.fecha });
    }
  }

  const partes = [];
  for (const p of pagos) {
    const iniciales = Array.isArray(p.iniciales) ? p.iniciales : [];
    const ini = {};
    let inicialUsd = 0;
    for (const i of iniciales) {
      const m = monedaDe(i.moneda);
      ini[m] = (ini[m] || 0) + num(i.monto);
      inicialUsd += pagoEnUsd(i.monto, i.moneda, i.tasa, p.tasa_cambio_monto);
    }
    // Total del pedido = lo financiado + la inicial + otros pagos que tenía antes
    const otrosUsd = (Array.isArray(p.otros_pagos) ? p.otros_pagos : [])
      .reduce((s, o) => s + pagoEnUsd(o.monto, o.moneda, o.tasa, p.tasa_cambio_monto), 0);
    const pedidoTotal = dinero(num(p.monto) + inicialUsd + otrosUsd);
    const cancelado = String(p.estado || '').trim().toLowerCase().startsWith('cancel');
    for (const t of partesDe({ ...p, inicial_usd: inicialUsd }, tar)) {
      const k = clave(p.id, t.parte);
      const cobro = cobradaPor.get(k) || null;
      partes.push({
        clave: k,
        pago_id: p.id,
        pedido_id: p.pedido_venta_id,
        cliente: p.nombre_cliente || null,
        dia: p.dia,
        cuotas: p.cashea_cuotas == null ? null : Number(p.cashea_cuotas),
        orden: p.cashea_orden || null,
        financiado: dinero(p.monto),
        inicial_usd: dinero(inicialUsd),
        pedido_total: pedidoTotal,
        inicial: Object.entries(ini).map(([moneda, monto]) => ({ moneda, monto: dinero(monto) })),
        cancelado,
        ...t,
        llega_hasta: llegaHasta(t.semana),
        cobrada: cobro ? cobro.fecha : null,
        deposito_id: cobro ? cobro.deposito_id : null,
      });
    }
  }
  return { partes, depositos, tarifas: tar };
}

async function porCobrar() {
  const { partes, depositos, tarifas: tar } = await cargarPartes();
  const hoy = contab.hoy();
  const lunesHoy = contab.lunesDe(hoy);

  const semanas = new Map();
  const semana = (lunes) => {
    if (!semanas.has(lunes)) semanas.set(lunes, { semana: lunes, partes: [], depositos: [] });
    return semanas.get(lunes);
  };
  for (const t of partes) semana(t.semana).partes.push(t);
  for (const d of depositos) {
    semana(d.semana).depositos.push({
      id: d.id,
      fecha: d.fecha,
      banco_id: d.banco_id,
      banco: d.banco || null,
      moneda: monedaDe(d.moneda),
      monto: dinero(d.monto),
      tasa: d.tasa == null ? null : num(d.tasa),
      monto_usd: dinero(d.monto_usd),
      comision_usd: dinero(d.comision_usd),
      referencia: d.referencia || '',
      partes: Array.isArray(d.partes) ? d.partes.length : 0,
      registro: d.usuario ? (d.usuario_nombre || d.usuario) : null,
    });
  }

  const mes = hoy.slice(0, 7);
  let vencido = 0;
  let porLlegar = 0;
  let proxima = null;
  let depositadoMes = 0;
  let comisionMes = 0;
  let debiaMes = 0;
  const lista = [...semanas.values()].map((s) => {
    const activas = s.partes.filter((t) => !t.cancelado);
    const pendientes = activas.filter((t) => !t.cobrada);
    const debia = dinero(activas.reduce((a, t) => a + t.monto, 0));
    const pendiente = dinero(pendientes.reduce((a, t) => a + t.monto, 0));
    const esperado = dinero(pendientes.reduce((a, t) => a + t.esperado, 0));
    const cobradas = activas.filter((t) => t.cobrada);
    let estado;
    if (pendiente > 0.009 && s.semana > lunesHoy) estado = 'proxima';
    else if (pendiente > 0.009 && s.semana === lunesHoy) estado = 'curso';
    else if (pendiente <= 0.009) estado = cobradas.length || s.depositos.length ? 'cobrada' : 'sin_deuda';
    else if (cobradas.length) estado = 'parcial';
    else estado = hoy > llegaHasta(s.semana) ? 'tarde' : 'esperando';
    if (estado === 'proxima' || estado === 'curso') {
      porLlegar += pendiente;
      const f = llegaHasta(s.semana);
      if (!proxima || f < proxima) proxima = f;
    } else if (estado !== 'sin_deuda') {
      vencido += pendiente;
    }
    for (const d of s.depositos) {
      if (d.fecha.slice(0, 7) === mes) {
        depositadoMes += d.monto_usd;
        comisionMes += d.comision_usd;
        debiaMes += d.monto_usd + d.comision_usd;
      }
    }
    const fechasCobro = cobradas.map((t) => t.cobrada).sort();
    return {
      semana: s.semana,
      hasta: contab.sumarDias(s.semana, 6),
      texto: semanaTexto(s.semana),
      estado,
      llega: { martes: contab.sumarDias(s.semana, 8), miercoles: llegaHasta(s.semana) },
      debia,
      pendiente,
      esperado,
      llego: dinero(s.depositos.reduce((a, d) => a + d.monto_usd, 0)),
      comision: dinero(s.depositos.reduce((a, d) => a + d.comision_usd, 0)),
      cobrada_el: fechasCobro.length ? fechasCobro[fechasCobro.length - 1] : null,
      pedidos_cantidad: new Set(activas.map((t) => t.pedido_id)).size,
      cancelados: new Set(s.partes.filter((t) => t.cancelado).map((t) => t.pedido_id)).size,
      segundas: activas.filter((t) => t.parte === 2).length,
      partes: s.partes.sort((a, b) => (a.dia < b.dia ? 1 : a.dia > b.dia ? -1 : b.pago_id - a.pago_id)),
      depositos: s.depositos,
    };
  }).sort((a, b) => (a.semana < b.semana ? 1 : -1));

  return {
    hoy,
    tarifas: tar,
    resumen: {
      debe: dinero(vencido + porLlegar),
      vencido: dinero(vencido),
      por_llegar: dinero(porLlegar),
      proxima_llegada: proxima,
      semanas_sin_depositar: lista.filter((s) => ['esperando', 'tarde', 'parcial'].includes(s.estado)).length,
      pedidos_por_cobrar: new Set(partes.filter((t) => !t.cancelado && !t.cobrada).map((t) => t.pedido_id)).size,
      depositado_mes: dinero(depositadoMes),
      comision_mes: dinero(comisionMes),
      comision_mes_pct: debiaMes > 0 ? Math.round((comisionMes / debiaMes) * 1000) / 10 : null,
    },
    semanas: lista,
  };
}

/** Las partes de Cashea de un pedido (para verlas en su ventana). */
async function casheaDePedido(pedidoId) {
  const id = Number(pedidoId);
  if (!Number.isInteger(id) || id <= 0) throw error(400, 'Pedido inválido');
  const { partes } = await cargarPartes(id);
  const hoy = contab.hoy();
  return partes
    .sort((a, b) => a.pago_id - b.pago_id || a.parte - b.parte)
    .map((t) => ({
      parte: t.parte,
      de: t.de,
      cuotas: t.cuotas,
      orden: t.orden,
      monto: t.monto,
      semana: t.semana,
      llega_hasta: t.llega_hasta,
      cobrada: t.cobrada,
      cancelado: t.cancelado,
      estado: t.cancelado ? 'cancelado' : t.cobrada ? 'cobrada' : hoy > t.llega_hasta ? 'atrasada' : 'por_llegar',
    }));
}

// ---------------------------------------------------------------------------
// Depósitos
// ---------------------------------------------------------------------------
/**
 * datos: { semana (lunes AAAA-MM-DD), fecha, banco_id, monto, tasa, referencia, partes: ['pagoId:parte', ...] }
 * monto en la moneda del banco (Bs en Provincial); en Bs hace falta la tasa que usó Cashea.
 * Sin partes: todas las que faltan de esa semana. Comisión = lo que tocaba de esas partes − lo que llegó.
 */
async function registrarDeposito(datos, usuario, usuarioId) {
  await asegurarCashea();
  const d = datos || {};
  const semana = String(d.semana || '');
  const fecha = String(d.fecha || '');
  if (!FECHA.test(semana) || contab.lunesDe(semana) !== semana) throw error(400, 'Semana inválida');
  if (!FECHA.test(fecha)) throw error(400, 'Fecha del depósito inválida');
  if (fecha > contab.hoy()) throw error(400, 'La fecha del depósito no puede ser futura');
  const bancoId = Number(d.banco_id);
  const banco = Number.isInteger(bancoId) && bancoId > 0 ? (await sql`SELECT id, nombre, moneda FROM bancos WHERE id = ${bancoId}`)[0] : null;
  if (!banco) throw error(400, 'Elige el banco donde llegó el depósito');
  const cuenta = await cuentaCashea();
  if (banco.id === cuenta.banco_id) throw error(400, 'Elige el banco donde llegó el dinero');
  const monto = num(d.monto);
  if (!(monto > 0)) throw error(400, 'Escribe cuánto llegó');
  const enBs = monedaDe(banco.moneda) === 'Bs';
  const tasa = num(d.tasa);
  if (enBs && !(tasa > 0)) throw error(400, 'Escribe la tasa que usó Cashea');
  const montoUsd = dinero(enBs ? monto / tasa : monto);

  const { partes } = await cargarPartes();
  const libres = new Map(partes.filter((t) => !t.cancelado && !t.cobrada).map((t) => [t.clave, t]));
  const pedidas = Array.isArray(d.partes) && d.partes.length
    ? [...new Set(d.partes.map(String))]
    : partes.filter((t) => t.semana === semana && libres.has(t.clave)).map((t) => t.clave);
  if (!pedidas.length) throw error(400, 'Esa semana no tiene nada por cobrar');
  const incluidas = pedidas.map((k) => libres.get(k));
  if (incluidas.some((t) => !t)) throw error(400, 'Alguna parte ya está cobrada o su pedido se canceló. Recarga la pantalla.');
  const tocaba = dinero(incluidas.reduce((a, t) => a + t.monto, 0));
  if (montoUsd > tocaba + 0.05) {
    throw error(400, `Llegó $${montoUsd.toFixed(2)} y lo que tocaba de las partes elegidas es $${tocaba.toFixed(2)}. Marca también las partes que vinieron en este depósito.`);
  }
  const comision = dinero(Math.max(0, tocaba - montoUsd));
  const mes = fecha.slice(0, 7);
  if (comision > 0 && (await contab.mesCerrado(sql, mes))) {
    throw error(400, `El mes ${mes} está cerrado en Contabilidad. Reábrelo para anotar la comisión.`);
  }

  let gastoId = null;
  if (comision > 0) {
    const cuentaContab = /provincial/i.test(banco.nombre || '') ? 'provincial' : /bancamiga/i.test(banco.nombre || '') ? 'bancamiga' : null;
    const g = await sql`INSERT INTO contab_gastos
      (mes, fecha, clase, categoria, descripcion, estado, monto, moneda, tasa, monto_usd, cuenta, nota, creado_por, actualizado_por)
      VALUES (${mes}, ${fecha}, 'otro', 'cashea', ${`Comisión de Cashea · semana ${semanaTexto(semana)}`}, 'pagado', ${comision}, 'USD', NULL,
        ${comision}, ${cuentaContab}, 'Se anota sola al marcar "Llegó el depósito" en Pagos (lo que tocaba − lo que llegó)', ${usuarioId || null}, ${usuarioId || null})
      RETURNING id`;
    gastoId = g[0].id;
  }
  const r = await sql`INSERT INTO cashea_depositos
    (semana, fecha, banco_id, monto, tasa, monto_usd, comision_usd, referencia, gasto_id, usuario, partes)
    VALUES (${semana}, ${fecha}, ${banco.id}, ${dinero(monto)}, ${enBs ? tasa : null}, ${montoUsd}, ${comision},
      ${String(d.referencia || '').trim().slice(0, 120) || null}, ${gastoId}, ${usuario || null}, ${JSON.stringify(pedidas)})
    RETURNING *`;
  return { ...r[0], tocaba };
}

/** Deshacer un depósito: queda guardado como borrado y su comisión sale de Contabilidad. */
async function borrarDeposito(id, usuario, usuarioId) {
  await asegurarCashea();
  const dep = (await sql`SELECT id, gasto_id, to_char(fecha, 'YYYY-MM') AS mes FROM cashea_depositos WHERE id = ${Number(id)} AND borrado_en IS NULL`)[0];
  if (!dep) throw error(404, 'Depósito no encontrado');
  if (dep.gasto_id && (await contab.mesCerrado(sql, dep.mes))) {
    throw error(400, `El mes ${dep.mes} está cerrado en Contabilidad. Reábrelo para deshacer este depósito.`);
  }
  if (dep.gasto_id) {
    await sql`UPDATE contab_gastos SET borrado_en = NOW(), borrado_por = ${usuarioId || null}
      WHERE id = ${dep.gasto_id} AND borrado_en IS NULL`;
  }
  await sql`UPDATE cashea_depositos SET borrado_en = NOW(), borrado_por = ${usuario || null} WHERE id = ${dep.id}`;
  return { ok: true };
}

/** Depósitos de un período, para mostrarlos en la lista de su banco (Finanzas → Pagos). */
async function depositosEnPeriodo(desde, hasta, bancoId) {
  await asegurarCashea();
  return sql.query(`
    SELECT d.id, to_char(d.fecha, 'YYYY-MM-DD') AS fecha, to_char(d.creado_en AT TIME ZONE '${ZONA}', 'HH24:MI:SS') AS hora,
      to_char(d.semana, 'YYYY-MM-DD') AS semana, d.banco_id, b.nombre AS banco, b.moneda, d.monto, d.tasa, d.monto_usd,
      d.referencia, d.usuario, u.nombre AS usuario_nombre
    FROM cashea_depositos d
    LEFT JOIN bancos b ON b.id = d.banco_id
    LEFT JOIN usuarios u ON LOWER(u.email) = LOWER(d.usuario)
    WHERE d.borrado_en IS NULL AND d.fecha BETWEEN $1::date AND $2::date
      AND ($3::int IS NULL OR d.banco_id = $3::int)`, [desde, hasta, bancoId]);
}

module.exports = {
  CUOTAS,
  asegurarCashea,
  cuentaCashea,
  totalPedidoUsd,
  pagadoUsd,
  pagoEnUsd,
  registrarPagoCashea,
  prepararPagoCashea,
  guardarPagoCashea,
  porCobrar,
  casheaDePedido,
  tarifas,
  registrarDeposito,
  borrarDeposito,
  depositosEnPeriodo,
  semanaTexto,
  pagoEnUsd,
};
