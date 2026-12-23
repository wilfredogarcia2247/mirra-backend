// Corregir un pago ya anotado (2026-12-18, decisión del dueño): permiso nuevo "pagos_editar" (Corregir pagos),
// también en pedidos completados. Se cambia banco, forma de pago, referencia, monto y día; NO se borran pagos.
// Cada corrección guarda un motivo y cómo estaba antes y después en `pagos_correcciones` (se crea sola).
//
// - La parte que financió Cashea solo admite cambiar el DÍA (2026-12-21, decisión del dueño): de ese día salen la semana
//   del depósito y la 2.ª parte. Al cambiar el día de la inicial, la parte financiada del mismo pedido se mueve con ella.
//   Si esa parte ya está en un depósito marcado ("Llegó el depósito"), no se mueve: hay que deshacer el depósito primero.
// - La cuenta "Cashea" no se puede elegir (es solo para lo financiado).
// - Si el banco nuevo es de otra moneda, el monto se escribe en la moneda nueva y la tasa se ajusta:
//   a $ → tasa 1; a Bs → la tasa que ya tenía el pago (si era de Bs), si no la del pedido, si no la activa.
// - El día se cambia conservando la hora (en hora de Venezuela); `pagos.fecha` se guarda en UTC sin zona.
// - Pagos unidos (2026-12-23, `pago_junto_id`: inicial de Cashea + delivery en una sola transferencia): si cambia el
//   banco, la forma, la referencia o el día de uno, el otro cambia igual (su monto se queda; si cambia la moneda, se
//   pasa con su valor en $).
const { neon } = require('@neondatabase/serverless');
const { monedaDe, asegurarUsuarioPagos } = require('./pagosLista');
const { asegurarPagoJunto } = require('./pagoJunto');

const sql = neon(process.env.DATABASE_URL);
const ZONA = 'America/Caracas';
const FECHA = /^\d{4}-\d{2}-\d{2}$/;

function falla(mensaje, status = 400) {
  return Object.assign(new Error(mensaje), { status });
}

let tablaLista = false;
async function asegurarCorrecciones() {
  if (tablaLista) return;
  await sql`CREATE TABLE IF NOT EXISTS pagos_correcciones (
    id SERIAL PRIMARY KEY,
    pago_id INTEGER NOT NULL,
    pedido_venta_id INTEGER,
    antes JSONB NOT NULL,
    despues JSONB NOT NULL,
    motivo TEXT NOT NULL,
    usuario TEXT,
    creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`CREATE INDEX IF NOT EXISTS pagos_correcciones_pago ON pagos_correcciones (pago_id)`;
  tablaLista = true;
}

async function leerPago(pagoId) {
  const filas = await sql.query(`
    SELECT p.id, p.pedido_venta_id, p.banco_id, p.forma_pago_id, p.monto, p.referencia, p.tasa, p.tasa_simbolo,
      p.cashea_parte, b.nombre AS banco_nombre, b.moneda AS banco_moneda, f.nombre AS forma_nombre,
      pv.tasa_cambio_monto AS pedido_tasa,
      to_char((p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date, 'YYYY-MM-DD') AS dia
    FROM pagos p
    LEFT JOIN bancos b ON b.id = p.banco_id
    LEFT JOIN formas_pago f ON f.id = p.forma_pago_id
    LEFT JOIN pedidos_venta pv ON pv.id = p.pedido_venta_id
    WHERE p.id = $1`, [pagoId]);
  return filas[0] || null;
}

/** Lo que se guarda en el historial: lo que se ve, con nombres. */
const foto = (p) => ({
  banco_id: p.banco_id, banco: p.banco_nombre || null,
  forma_pago_id: p.forma_pago_id, forma: p.forma_nombre || null,
  monto: Number(p.monto), moneda: monedaDe(p.banco_moneda || p.tasa_simbolo),
  referencia: p.referencia || '', dia: p.dia,
});

/** Número escrito por la persona: "1.234,56", "1234,56" o 1234.56 */
function leerMonto(v) {
  if (typeof v === 'number') return v;
  const s = String(v ?? '').trim().replace(/\s/g, '');
  if (!s) return NaN;
  if (s.includes(',')) return Number(s.replace(/\./g, '').replace(',', '.'));
  return Number(s);
}

/** SET de fecha y fecha_transaccion a otro día conservando la hora (en hora de Venezuela). `p` = parámetro del día. */
const moverDia = (p) => `
        fecha = ((${p}::date + (fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::time) AT TIME ZONE '${ZONA}') AT TIME ZONE 'UTC',
        fecha_transaccion = CASE WHEN fecha_transaccion IS NULL THEN NULL
          ELSE ((${p}::date + (fecha_transaccion AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::time) AT TIME ZONE '${ZONA}') AT TIME ZONE 'UTC' END`;

/** Partes financiadas por Cashea de un pedido (con los datos de `leerPago`). */
async function financiadosDe(pedidoId) {
  const filas = await sql`SELECT id FROM pagos WHERE pedido_venta_id = ${pedidoId} AND cashea_parte = 'financiado' ORDER BY id`;
  return (await Promise.all(filas.map((f) => leerPago(f.id)))).filter(Boolean);
}

/** El otro pago del mismo pago del cliente (unido con pago_junto_id), con los datos de `leerPago`. */
async function unidosDe(pagoId) {
  await asegurarPagoJunto(sql);
  const filas = await sql`SELECT id FROM pagos WHERE id <> ${pagoId}
    AND (pago_junto_id = ${pagoId} OR id = (SELECT pago_junto_id FROM pagos WHERE id = ${pagoId}))`;
  return (await Promise.all(filas.map((f) => leerPago(f.id)))).filter(Boolean);
}

/** No se mueve una parte que ya está en un depósito de Cashea marcado como llegado. */
async function exigirSinDeposito(pagoIds) {
  const [{ hay }] = await sql`SELECT to_regclass('cashea_depositos') IS NOT NULL AS hay`;
  if (!hay) return;
  const ids = pagoIds.map(String);
  const filas = await sql`
    SELECT d.id, to_char(d.fecha, 'DD/MM/YYYY') AS fecha FROM cashea_depositos d
    WHERE d.borrado_en IS NULL AND EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(COALESCE(d.partes, '[]'::jsonb)) k WHERE split_part(k, ':', 1) = ANY(${ids})
    ) LIMIT 1`;
  if (filas.length) {
    throw falla(`La parte de Cashea ya está en el depósito del ${filas[0].fecha}. Deshaz ese depósito en Finanzas → Pagos → Por cobrar a Cashea y vuelve a corregir.`, 409);
  }
}

/** Parte financiada por Cashea: solo se cambia el día (de él salen la semana del depósito y la 2.ª parte). */
async function corregirDiaFinanciado(antes, body, motivo, usuario) {
  const dia = String(body?.dia ?? '').trim();
  if (!FECHA.test(dia)) throw falla('Día inválido');
  const [{ hoy }] = await sql.query(`SELECT to_char((NOW() AT TIME ZONE '${ZONA}')::date, 'YYYY-MM-DD') AS hoy`);
  if (dia > hoy) throw falla('El día del pago no puede ser después de hoy');
  if (dia === antes.dia) throw falla('No cambiaste nada (en la parte de Cashea solo se cambia el día)');
  await exigirSinDeposito([antes.id]);
  const despues = { ...foto(antes), dia };
  await sql.transaction([
    sql.query(`UPDATE pagos SET ${moverDia('$2')} WHERE id = $1`, [antes.id, dia]),
    sql`INSERT INTO pagos_correcciones (pago_id, pedido_venta_id, antes, despues, motivo, usuario)
      VALUES (${antes.id}, ${antes.pedido_venta_id}, ${JSON.stringify(foto(antes))}::jsonb, ${JSON.stringify(despues)}::jsonb, ${motivo}, ${usuario || null})`,
  ]);
  return { ok: true, pago_id: antes.id, pedido_venta_id: antes.pedido_venta_id, antes: foto(antes), despues, cashea_movidos: [] };
}

async function corregirPago(pagoId, body, usuario) {
  const id = Number(pagoId);
  if (!Number.isInteger(id) || id < 1) throw falla('Pago inválido');
  await asegurarUsuarioPagos();
  await asegurarCorrecciones();
  const antes = await leerPago(id);
  if (!antes) throw falla('Pago no encontrado', 404);

  const motivo = String(body?.motivo ?? '').trim();
  if (motivo.length < 3) throw falla('Escribe el motivo de la corrección');
  if (motivo.length > 300) throw falla('El motivo es muy largo (máximo 300 letras)');

  if (antes.cashea_parte === 'financiado') return corregirDiaFinanciado(antes, body, motivo, usuario);

  const bancoId = Number(body?.banco_id);
  const formaId = Number(body?.forma_pago_id);
  if (!Number.isInteger(bancoId)) throw falla('Elige el banco');
  if (!Number.isInteger(formaId)) throw falla('Elige la forma de pago');
  const [banco] = await sql`SELECT id, nombre, moneda FROM bancos WHERE id = ${bancoId}`;
  if (!banco) throw falla('Ese banco no existe');
  if (/cashea/i.test(banco.nombre || '')) throw falla('La cuenta Cashea es solo para lo que financia Cashea');
  const [forma] = await sql`SELECT id, nombre FROM formas_pago WHERE id = ${formaId}`;
  if (!forma) throw falla('Esa forma de pago no existe');

  const monto = Math.round(leerMonto(body?.monto) * 100) / 100;
  if (!Number.isFinite(monto) || monto <= 0) throw falla('Escribe un monto mayor que 0');
  const referencia = String(body?.referencia ?? '').trim();
  if (referencia.length > 100) throw falla('La referencia es muy larga');
  const dia = String(body?.dia ?? antes.dia ?? '').trim();
  if (!FECHA.test(dia)) throw falla('Día inválido');
  const [{ hoy }] = await sql.query(`SELECT to_char((NOW() AT TIME ZONE '${ZONA}')::date, 'YYYY-MM-DD') AS hoy`);
  if (dia > hoy) throw falla('El día del pago no puede ser después de hoy');

  // Tasa según la moneda del banco nuevo
  const monedaAntes = monedaDe(antes.banco_moneda || antes.tasa_simbolo);
  const monedaNueva = monedaDe(banco.moneda);
  let tasa = antes.tasa;
  let tasaSimbolo = antes.tasa_simbolo;
  if (monedaNueva !== monedaAntes) {
    if (monedaNueva === 'Bs') {
      const propia = Number(antes.tasa) > 1 ? Number(antes.tasa) : null;
      const delPedido = Number(antes.pedido_tasa) > 1 ? Number(antes.pedido_tasa) : null;
      let activa = null;
      if (!propia && !delPedido) {
        const [t] = await sql`SELECT monto FROM tasas_cambio WHERE activo = TRUE LIMIT 1`;
        activa = t ? Number(t.monto) : null;
      }
      tasa = propia || delPedido || activa;
      tasaSimbolo = String(banco.moneda || 'BS').toUpperCase();
    } else {
      tasa = 1;
      tasaSimbolo = String(banco.moneda || 'USD').toUpperCase();
    }
  }

  const sinCambios = bancoId === Number(antes.banco_id) && formaId === Number(antes.forma_pago_id)
    && Math.abs(monto - Number(antes.monto)) < 0.005 && referencia === String(antes.referencia || '') && dia === antes.dia;
  if (sinCambios) throw falla('No cambiaste nada');

  const cambiaDia = dia !== antes.dia;
  const despues = {
    banco_id: bancoId, banco: banco.nombre, forma_pago_id: formaId, forma: forma.nombre,
    monto, moneda: monedaNueva, referencia, dia,
  };
  // La parte financiada de Cashea va con la inicial: si cambia el día de la inicial, se mueve también
  const financiados = (cambiaDia && antes.cashea_parte === 'inicial') ? await financiadosDe(antes.pedido_venta_id) : [];
  if (financiados.length) await exigirSinDeposito(financiados.map((f) => f.id));
  // El otro pago unido (mismo pago del cliente) cambia igual, menos el monto
  const cambiaDatos = bancoId !== Number(antes.banco_id) || formaId !== Number(antes.forma_pago_id)
    || referencia !== String(antes.referencia || '') || cambiaDia;
  const unidos = cambiaDatos ? await unidosDe(id) : [];
  const enUsd = (p) => (monedaDe(p.banco_moneda || p.tasa_simbolo) === 'Bs'
    ? Number(p.monto) / (Number(p.tasa) > 1 ? Number(p.tasa) : Number(p.pedido_tasa) > 1 ? Number(p.pedido_tasa) : 1)
    : Number(p.monto));
  const unidosNuevos = unidos.map((u) => {
    const igualMoneda = monedaDe(u.banco_moneda || u.tasa_simbolo) === monedaNueva;
    const montoU = igualMoneda ? Number(u.monto) : Math.round((monedaNueva === 'Bs' ? enUsd(u) * Number(tasa) : enUsd(u)) * 100) / 100;
    return { u, montoU, despuesU: { ...despues, monto: montoU } };
  });

  // Una sola transacción real de Neon: el pago, la parte de Cashea y su historial van juntos
  await sql.transaction([
    sql.query(`
      UPDATE pagos SET banco_id = $2, forma_pago_id = $3, monto = $4, referencia = $5, tasa = $6, tasa_simbolo = $7
        ${cambiaDia ? `, ${moverDia('$8')}` : ''}
      WHERE id = $1`,
    cambiaDia
      ? [id, bancoId, formaId, monto, referencia || null, tasa, tasaSimbolo, dia]
      : [id, bancoId, formaId, monto, referencia || null, tasa, tasaSimbolo]),
    sql`INSERT INTO pagos_correcciones (pago_id, pedido_venta_id, antes, despues, motivo, usuario)
      VALUES (${id}, ${antes.pedido_venta_id}, ${JSON.stringify(foto(antes))}::jsonb, ${JSON.stringify(despues)}::jsonb, ${motivo}, ${usuario || null})`,
    ...financiados.flatMap((f) => [
      sql.query(`UPDATE pagos SET ${moverDia('$2')} WHERE id = $1`, [f.id, dia]),
      sql`INSERT INTO pagos_correcciones (pago_id, pedido_venta_id, antes, despues, motivo, usuario)
        VALUES (${f.id}, ${antes.pedido_venta_id}, ${JSON.stringify(foto(f))}::jsonb, ${JSON.stringify({ ...foto(f), dia })}::jsonb,
          ${`Movido con la inicial: ${motivo}`.slice(0, 300)}, ${usuario || null})`,
    ]),
    ...unidosNuevos.flatMap(({ u, montoU, despuesU }) => [
      sql.query(`
        UPDATE pagos SET banco_id = $2, forma_pago_id = $3, monto = $4, referencia = $5, tasa = $6, tasa_simbolo = $7
          ${cambiaDia ? `, ${moverDia('$8')}` : ''}
        WHERE id = $1`,
      cambiaDia
        ? [u.id, bancoId, formaId, montoU, referencia || null, tasa, tasaSimbolo, dia]
        : [u.id, bancoId, formaId, montoU, referencia || null, tasa, tasaSimbolo]),
      sql`INSERT INTO pagos_correcciones (pago_id, pedido_venta_id, antes, despues, motivo, usuario)
        VALUES (${u.id}, ${antes.pedido_venta_id}, ${JSON.stringify(foto(u))}::jsonb, ${JSON.stringify(despuesU)}::jsonb,
          ${`Cambiado con el pago unido: ${motivo}`.slice(0, 300)}, ${usuario || null})`,
    ]),
  ]);
  return { ok: true, pago_id: id, pedido_venta_id: antes.pedido_venta_id, antes: foto(antes), despues, cashea_movidos: financiados.map((f) => f.id), unidos_cambiados: unidos.map((u) => u.id) };
}

/** Correcciones de los pagos de un pedido, la más nueva primero. */
async function correccionesDePedido(pedidoId) {
  await asegurarCorrecciones();
  return sql.query(`
    SELECT id, pago_id, antes, despues, motivo, usuario,
      to_char(creado_en AT TIME ZONE '${ZONA}', 'YYYY-MM-DD"T"HH24:MI:SS') AS fecha_ve
    FROM pagos_correcciones WHERE pedido_venta_id = $1 ORDER BY creado_en DESC, id DESC`, [Number(pedidoId)]);
}

module.exports = { corregirPago, correccionesDePedido, asegurarCorrecciones };
