// Cashea (2026-12-12, maqueta aprobada maquetas/estilo-nuevo/panel-cashea-*.html).
// - En el pedido: la inicial que paga el cliente entra a su banco como cualquier pago, y la parte que
//   financia Cashea queda como otro pago en la cuenta "Cashea" (en $, "por cobrar").
// - En Finanzas → Pagos: lo que Cashea debe, por semana (lunes a domingo, según la fecha del pago).
//   "Llegó el depósito" guarda lo que llegó al banco (tabla cashea_depositos). La comisión (lo que el
//   dueño escribe según el reporte de Cashea) se anota como gasto "Comisión de Cashea" en Contabilidad.
//   Lo que no llegó ni es comisión sigue por cobrar (6 cuotas: Cashea adelanta una parte y paga el resto
//   después), así una semana puede quedar "cobrada en parte".
// - La parte financiada de un pedido cancelado no se cuenta como deuda (se muestra con su etiqueta).
// Sin tablas de los programadores tocadas: en pagos solo columnas nuevas (cashea_parte, cashea_cuotas,
// cashea_orden). Toda consulta a cashea_depositos debe filtrar borrado_en IS NULL.
const { neon } = require('@neondatabase/serverless');
const contab = require('./contabilidad');
const { monedaDe, asegurarUsuarioPagos } = require('./pagosLista');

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
 */
async function registrarPagoCashea(pedidoId, datos, usuario) {
  const id = Number(pedidoId);
  if (!Number.isInteger(id) || id <= 0) throw error(400, 'Pedido inválido');
  const d = datos || {};
  const ini = d.inicial || {};
  const cuotas = Number(d.cuotas);
  if (!CUOTAS.includes(cuotas)) throw error(400, 'Elige en cuántas cuotas paga el cliente (3 o 6)');
  const bancoId = Number(ini.banco_id);
  const formaId = Number(ini.forma_pago_id);
  const monto = num(ini.monto);
  const referencia = String(ini.referencia || '').trim().slice(0, 120);
  const orden = String(d.orden || '').trim().slice(0, 60) || null;
  if (!Number.isInteger(bancoId) || bancoId <= 0) throw error(400, 'Elige el banco de la inicial');
  if (!Number.isInteger(formaId) || formaId <= 0) throw error(400, 'Elige la forma de pago de la inicial');
  if (!(monto > 0)) throw error(400, 'Escribe el monto de la inicial');
  if (!referencia) throw error(400, 'Escribe la referencia de la inicial');

  const cuenta = await cuentaCashea();
  if (bancoId === cuenta.banco_id) throw error(400, 'La inicial va al banco donde la pagó el cliente, no a Cashea');

  const ped = (await sql`SELECT id, estado, tasa_cambio_monto FROM pedidos_venta WHERE id = ${id}`)[0];
  if (!ped) throw error(404, 'Pedido no encontrado');
  const estado = String(ped.estado || '').trim().toLowerCase();
  if (estado.startsWith('cancel')) throw error(400, 'El pedido está cancelado');
  if (estado.startsWith('complet')) throw error(400, 'El pedido ya está completado');
  const banco = (await sql`SELECT moneda FROM bancos WHERE id = ${bancoId}`)[0];
  if (!banco) throw error(400, 'Banco no encontrado');

  const tasaPedido = num(ped.tasa_cambio_monto) > 1 ? num(ped.tasa_cambio_monto) : await tasaActivaBs();
  const enBs = monedaDe(banco.moneda) === 'Bs';
  if (enBs && !(tasaPedido > 0)) throw error(400, 'El pedido no tiene tasa de cambio');
  const inicialUsd = dinero(enBs ? monto / tasaPedido : monto);
  const total = await totalPedidoUsd(id);
  const pagado = await pagadoUsd(id, tasaPedido);
  const financiado = dinero(total - pagado - inicialUsd);
  if (!(financiado > 0)) throw error(400, 'La inicial ya cubre el total: regístralo como pago normal');

  let fechaTx = null;
  if (ini.fecha_transaccion) {
    const f = new Date(ini.fecha_transaccion);
    if (!Number.isNaN(f.getTime())) fechaTx = f.toISOString();
  }
  // En Bs la tasa del pago es la del pedido; en $ o USDT, 1 (así todo el sistema lo lee como dólares)
  const inicial = (await sql`
    INSERT INTO pagos (pedido_venta_id, forma_pago_id, banco_id, monto, referencia, fecha_transaccion, fecha, tasa, tasa_simbolo,
      usuario, cashea_parte, cashea_cuotas, cashea_orden)
    VALUES (${id}, ${formaId}, ${bancoId}, ${dinero(monto)}, ${referencia}, ${fechaTx}, NOW(),
      ${enBs ? tasaPedido : 1}, ${enBs ? 'VES' : 'USD'}, ${usuario || null}, 'inicial', ${cuotas}, ${orden})
    RETURNING *`)[0];
  const parteCashea = (await sql`
    INSERT INTO pagos (pedido_venta_id, forma_pago_id, banco_id, monto, referencia, fecha_transaccion, fecha, tasa, tasa_simbolo,
      usuario, cashea_parte, cashea_cuotas, cashea_orden)
    VALUES (${id}, ${cuenta.forma_pago_id}, ${cuenta.banco_id}, ${financiado}, ${orden ? `Orden Cashea ${orden}` : 'Cashea'}, ${fechaTx}, NOW(),
      1, 'USD', ${usuario || null}, 'financiado', ${cuotas}, ${orden})
    RETURNING *`)[0];
  return { inicial, cashea: parteCashea, total, inicial_usd: inicialUsd, financiado };
}

// ---------------------------------------------------------------------------
// Por cobrar a Cashea, por semana
// ---------------------------------------------------------------------------
function semanaTexto(lunes) {
  const fmt = (f) => new Date(`${f}T12:00:00Z`).toLocaleDateString('es-VE', { day: 'numeric', month: 'short', timeZone: 'UTC' }).replace('.', '');
  const domingo = contab.sumarDias(lunes, 6);
  return `${fmt(lunes)} al ${fmt(domingo)}`;
}

async function porCobrar() {
  await asegurarCashea();
  const hoy = contab.hoy();
  const lunesHoy = contab.lunesDe(hoy);
  const [pagos, depositos] = await Promise.all([
    sql.query(`
      SELECT p.id, p.pedido_venta_id, p.monto, p.cashea_cuotas, p.cashea_orden,
        to_char((p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date, 'YYYY-MM-DD') AS dia,
        pv.nombre_cliente, pv.estado, pv.tasa_cambio_monto,
        (SELECT json_agg(json_build_object('monto', i.monto, 'moneda', b.moneda))
           FROM pagos i LEFT JOIN bancos b ON b.id = i.banco_id
          WHERE i.pedido_venta_id = p.pedido_venta_id AND i.cashea_parte = 'inicial') AS iniciales
      FROM pagos p
      LEFT JOIN pedidos_venta pv ON pv.id = p.pedido_venta_id
      WHERE p.cashea_parte = 'financiado'
      ORDER BY p.fecha DESC, p.id DESC`),
    sql.query(`
      SELECT d.id, to_char(d.semana, 'YYYY-MM-DD') AS semana, to_char(d.fecha, 'YYYY-MM-DD') AS fecha,
        d.banco_id, b.nombre AS banco, b.moneda, d.monto, d.tasa, d.monto_usd, d.comision_usd, d.referencia, d.usuario,
        u.nombre AS usuario_nombre
      FROM cashea_depositos d
      LEFT JOIN bancos b ON b.id = d.banco_id
      LEFT JOIN usuarios u ON LOWER(u.email) = LOWER(d.usuario)
      WHERE d.borrado_en IS NULL
      ORDER BY d.fecha DESC, d.id DESC`),
  ]);

  const semanas = new Map();
  const semana = (lunes) => {
    if (!semanas.has(lunes)) semanas.set(lunes, { semana: lunes, texto: semanaTexto(lunes), pedidos: [], depositos: [], debia: 0, cancelados: 0 });
    return semanas.get(lunes);
  };
  for (const p of pagos) {
    const s = semana(contab.lunesDe(p.dia));
    const cancelado = String(p.estado || '').trim().toLowerCase().startsWith('cancel');
    const iniciales = Array.isArray(p.iniciales) ? p.iniciales : [];
    const ini = iniciales.reduce((acc, i) => {
      const m = monedaDe(i.moneda);
      acc[m] = (acc[m] || 0) + num(i.monto);
      return acc;
    }, {});
    s.pedidos.push({
      pago_id: p.id,
      pedido_id: p.pedido_venta_id,
      cliente: p.nombre_cliente || null,
      dia: p.dia,
      cuotas: p.cashea_cuotas == null ? null : Number(p.cashea_cuotas),
      orden: p.cashea_orden || null,
      monto: dinero(p.monto),
      inicial: Object.entries(ini).map(([moneda, monto]) => ({ moneda, monto: dinero(monto) })),
      cancelado,
    });
    if (cancelado) s.cancelados += 1;
    else s.debia += num(p.monto);
  }
  for (const d of depositos) {
    const s = semana(d.semana);
    s.depositos.push({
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
      registro: d.usuario ? (d.usuario_nombre || d.usuario) : null,
    });
  }

  const mes = hoy.slice(0, 7);
  let debe = 0;
  let depositadoMes = 0;
  let comisionMes = 0;
  let debiaMes = 0;
  const lista = [...semanas.values()].map((s) => {
    const llego = dinero(s.depositos.reduce((a, d) => a + d.monto_usd, 0));
    const comision = dinero(s.depositos.reduce((a, d) => a + d.comision_usd, 0));
    const debia = dinero(s.debia);
    const pendiente = dinero(Math.max(0, debia - llego - comision));
    const lunesSig = contab.sumarDias(s.semana, 7);
    let estado;
    if (s.semana >= lunesHoy) estado = 'curso';
    else if (pendiente <= 0.009) estado = s.depositos.length ? 'cobrada' : 'sin_deuda';
    else if (s.depositos.length) estado = 'parcial';
    else estado = hoy > contab.sumarDias(lunesSig, 2) ? 'tarde' : 'esperando';
    if (estado !== 'sin_deuda') debe += pendiente;
    for (const d of s.depositos) {
      if (d.fecha.slice(0, 7) === mes) {
        depositadoMes += d.monto_usd;
        comisionMes += d.comision_usd;
        debiaMes += d.monto_usd + d.comision_usd;
      }
    }
    return {
      semana: s.semana,
      hasta: contab.sumarDias(s.semana, 6),
      texto: s.texto,
      estado,
      // Cashea deposita martes o miércoles de la semana siguiente
      llega: { martes: contab.sumarDias(lunesSig, 1), miercoles: contab.sumarDias(lunesSig, 2) },
      debia,
      llego,
      comision,
      pendiente,
      pedidos_cantidad: s.pedidos.filter((p) => !p.cancelado).length,
      cancelados: s.cancelados,
      pedidos: s.pedidos,
      depositos: s.depositos,
    };
  }).sort((a, b) => (a.semana < b.semana ? 1 : -1));

  const conDeuda = lista.filter((s) => s.pendiente > 0.009 && s.estado !== 'curso').length;
  return {
    hoy,
    resumen: {
      debe: dinero(debe),
      semanas_sin_depositar: conDeuda,
      pedidos_por_cobrar: lista.filter((s) => s.pendiente > 0.009).reduce((a, s) => a + s.pedidos_cantidad, 0),
      depositado_mes: dinero(depositadoMes),
      comision_mes: dinero(comisionMes),
      comision_mes_pct: debiaMes > 0 ? Math.round((comisionMes / debiaMes) * 1000) / 10 : null,
    },
    semanas: lista,
  };
}

// ---------------------------------------------------------------------------
// Depósitos
// ---------------------------------------------------------------------------
/**
 * datos: { semana (lunes AAAA-MM-DD), fecha, banco_id, monto, tasa, comision_usd, referencia }
 * monto en la moneda del banco (Bs en Provincial); en Bs hace falta la tasa que usó Cashea.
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
  const comision = dinero(d.comision_usd);
  if (comision < 0) throw error(400, 'La comisión no puede ser negativa');

  const datosSemana = (await porCobrar()).semanas.find((s) => s.semana === semana);
  if (!datosSemana || !(datosSemana.pendiente > 0.009)) throw error(400, 'Esa semana no tiene nada por cobrar');
  if (montoUsd + comision > datosSemana.pendiente + 0.05) {
    throw error(400, `Lo que llegó más la comisión ($${(montoUsd + comision).toFixed(2)}) pasa lo que se debe de esa semana ($${datosSemana.pendiente.toFixed(2)})`);
  }
  const mes = fecha.slice(0, 7);
  if (comision > 0 && (await contab.mesCerrado(sql, mes))) {
    throw error(400, `El mes ${mes} está cerrado en Contabilidad. Reábrelo para anotar la comisión.`);
  }

  let gastoId = null;
  if (comision > 0) {
    const cuentaContab = /provincial/i.test(banco.nombre || '') ? 'provincial' : /bancamiga/i.test(banco.nombre || '') ? 'bancamiga' : null;
    const g = await sql`INSERT INTO contab_gastos
      (mes, fecha, clase, categoria, descripcion, estado, monto, moneda, tasa, monto_usd, cuenta, nota, creado_por, actualizado_por)
      VALUES (${mes}, ${fecha}, 'otro', 'cashea', ${`Comisión de Cashea · semana ${datosSemana.texto}`}, 'pagado', ${comision}, 'USD', NULL,
        ${comision}, ${cuentaContab}, 'Se anota sola al marcar "Llegó el depósito" en Pagos', ${usuarioId || null}, ${usuarioId || null})
      RETURNING id`;
    gastoId = g[0].id;
  }
  const r = await sql`INSERT INTO cashea_depositos
    (semana, fecha, banco_id, monto, tasa, monto_usd, comision_usd, referencia, gasto_id, usuario)
    VALUES (${semana}, ${fecha}, ${banco.id}, ${dinero(monto)}, ${enBs ? tasa : null}, ${montoUsd}, ${comision},
      ${String(d.referencia || '').trim().slice(0, 120) || null}, ${gastoId}, ${usuario || null})
    RETURNING *`;
  return r[0];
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
  registrarPagoCashea,
  porCobrar,
  registrarDeposito,
  borrarDeposito,
  depositosEnPeriodo,
  semanaTexto,
};
