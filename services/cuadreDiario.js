// Cuadre de cobros del Cierre diario (2026-12-18).
//
// Lo que la tienda hacía a mano cada noche: sumar los pagos del día (capturas en un grupo de WhatsApp),
// restar los deliverys y comparar con el cierre. Aquí:
//   cobrado hoy (pagos con fecha de hoy, hora de Venezuela) − deliverys de esos pedidos
//   = debería dar las ventas del cierre (pedidos completados hoy con pago, sin delivery).
// Si no da, cada pedido que no cuadra sale con su motivo (cobrado otro día, sigue pendiente, pagó de menos...).
//
// El delivery de un pedido se resta el día de su PRIMER pago (el cliente lo paga junto con los perfumes).
// Sale de los recargos del pedido (no de Contabilidad), con la misma regla que Contabilidad (esRecargoDelivery
// o la corrección del Admin en contab_recargos).
//
// Además: los deliverys del día se pueden anotar en Contabilidad con un botón (gasto del día a día
// "Delivery a clientes", que no resta). La tabla contab_delivery_anotado recuerda qué recargo ya se anotó.
const { esRecargoDelivery } = require('./recargosPedido');
const { ESTADOS_COMPLETADOS } = require('./clientesFrecuentes');
const { monedaDe } = require('./pagosLista');
const { asegurarPagoJunto } = require('./pagoJunto');

const ZONA = 'America/Caracas';
const TOLERANCIA_USD = 0.5; // diferencias menores son redondeo de la tasa
const dinero = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const sinAcentos = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

let asegurada = null;
function asegurarDeliveryAnotado(sql) {
  if (!asegurada) {
    asegurada = sql`CREATE TABLE IF NOT EXISTS contab_delivery_anotado (
        ajuste_id INTEGER PRIMARY KEY,
        gasto_id INTEGER NOT NULL,
        creado_en TIMESTAMPTZ DEFAULT NOW()
      )`.catch((err) => {
      asegurada = null;
      throw err;
    });
  }
  return asegurada;
}

/** Nombre del medio de pago para el cierre: "Pago móvil · Bancamiga", "Punto de venta · Provincial"... */
function nombreMedio(forma, banco, casheaParte) {
  if (casheaParte === 'financiado') return 'Cashea (lo que financia)';
  const f = sinAcentos(forma);
  let nombre = forma || 'Sin forma de pago';
  if (f.startsWith('pago m')) nombre = 'Pago móvil';
  else if (/tarjeta|punto|debito/.test(f)) nombre = 'Punto de venta';
  else if (f.startsWith('efectivo')) nombre = 'Efectivo';
  else if (f.startsWith('transfer')) nombre = 'Transferencia';
  else if (f === 'cashea') nombre = 'Cashea';
  const b = String(banco || '').trim();
  const bonito = b ? b.charAt(0).toUpperCase() + b.slice(1).toLowerCase() : '';
  if (!bonito || sinAcentos(bonito) === sinAcentos(nombre)) return nombre;
  if (sinAcentos(bonito).startsWith(sinAcentos(nombre))) return b; // "Efectivo $" en vez de "Efectivo · Efectivo $"
  return `${nombre} · ${bonito}`;
}

/** Un pago en $: en Bs con la tasa del pago (o la del pedido); en $ o USDT, igual. */
function pagoUsd(monto, moneda, tasaPago, tasaPedido) {
  if (moneda === 'Bs') {
    const t = num(tasaPago) > 1 ? num(tasaPago) : num(tasaPedido) > 1 ? num(tasaPedido) : 0;
    return t > 0 ? num(monto) / t : 0;
  }
  return num(monto);
}

function fechaValida(f) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(f || ''));
}

async function cuadreDelDia(sql, fecha) {
  if (!fechaValida(fecha)) throw Object.assign(new Error('Fecha inválida'), { status: 400 });
  await asegurarDeliveryAnotado(sql);
  const hayRecargos = (await sql`SELECT to_regclass('public.contab_recargos') AS t, to_regclass('public.contab_gastos') AS g`)[0] || {};
  const hayCashea = (await sql`SELECT 1 FROM information_schema.columns WHERE table_name = 'pagos' AND column_name = 'cashea_parte'`).length > 0;

  // 1) Pagos con fecha de hoy (la fecha se guarda en UTC sin zona)
  const pagosHoy = await sql.query(`
    SELECT p.id, p.pedido_venta_id, p.monto, p.tasa, p.referencia, b.nombre AS banco, b.moneda, f.nombre AS forma,
      ${hayCashea ? 'p.cashea_parte' : 'NULL::text AS cashea_parte'}
    FROM pagos p
    LEFT JOIN bancos b ON b.id = p.banco_id
    LEFT JOIN formas_pago f ON f.id = p.forma_pago_id
    WHERE (p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date = $1::date
      AND COALESCE(p.monto, 0) > 0
    ORDER BY p.id`, [fecha]);

  // 2) Pedidos completados hoy (misma regla del cierre: fecha de completado_en)
  const completadosHoy = await sql.query(`
    SELECT id FROM pedidos_venta
    WHERE LOWER(TRIM(COALESCE(estado, ''))) = ANY($1)
      AND completado_en >= $2::date AND completado_en < $2::date + INTERVAL '1 day'`, [ESTADOS_COMPLETADOS, fecha]);
  const idsCompletados = new Set(completadosHoy.map((r) => Number(r.id)));
  const ids = Array.from(new Set([
    ...idsCompletados,
    ...pagosHoy.filter((p) => p.pedido_venta_id != null).map((p) => Number(p.pedido_venta_id)),
  ]));

  const pedidos = ids.length ? await sql.query(`
    SELECT pv.id, pv.nombre_cliente, pv.estado, pv.tipo_entrega, pv.tasa_cambio_monto,
      COALESCE(pv.descuento_cupon, 0) AS cupon, COALESCE(pv.descuento_mayor, 0) AS mayor, l.subtotal
    FROM pedidos_venta pv
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(COALESCE(pvp.cantidad, 0) * COALESCE(pvp.precio_venta, prod.precio_venta, 0)), 0) AS subtotal
      FROM pedido_venta_productos pvp LEFT JOIN productos prod ON prod.id = pvp.producto_id
      WHERE pvp.pedido_venta_id = pv.id
    ) l
    WHERE pv.id = ANY($1::int[])`, [ids]) : [];

  const ajustes = ids.length ? await sql.query(`
    SELECT a.id, a.pedido_venta_id, LOWER(a.tipo) AS tipo, LOWER(a.modo) AS modo, a.valor, a.motivo,
      ${hayRecargos.t ? 'cr.delivery' : 'NULL::boolean'} AS corregido,
      an.gasto_id AS anotado_gasto
    FROM pedido_venta_ajustes a
    ${hayRecargos.t ? 'LEFT JOIN contab_recargos cr ON cr.ajuste_id = a.id' : ''}
    LEFT JOIN contab_delivery_anotado an ON an.ajuste_id = a.id
      ${hayRecargos.g ? 'AND EXISTS (SELECT 1 FROM contab_gastos g WHERE g.id = an.gasto_id AND g.borrado_en IS NULL)' : ''}
    WHERE a.pedido_venta_id = ANY($1::int[])`, [ids]) : [];

  // Todos los pagos de esos pedidos (de cualquier día), para saber el primer día de pago y lo pagado en total
  const pagosPedidos = ids.length ? await sql.query(`
    SELECT p.pedido_venta_id, p.monto, p.tasa, b.moneda,
      to_char((p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date, 'YYYY-MM-DD') AS dia
    FROM pagos p LEFT JOIN bancos b ON b.id = p.banco_id
    WHERE p.pedido_venta_id = ANY($1::int[]) AND COALESCE(p.monto, 0) > 0`, [ids]) : [];

  const porPedido = new Map(pedidos.map((p) => [Number(p.id), p]));
  const ajustesDe = new Map();
  for (const a of ajustes) {
    const k = Number(a.pedido_venta_id);
    if (!ajustesDe.has(k)) ajustesDe.set(k, []);
    ajustesDe.get(k).push(a);
  }
  const pagosDe = new Map();
  for (const p of pagosPedidos) {
    const k = Number(p.pedido_venta_id);
    if (!pagosDe.has(k)) pagosDe.set(k, []);
    pagosDe.get(k).push(p);
  }

  // 3) Cobros del día por medio de pago
  const medios = new Map();
  let cobradoUsd = 0;
  let cobradoBs = 0;
  const pagadoHoyDe = new Map();
  for (const p of pagosHoy) {
    const moneda = monedaDe(p.moneda);
    const ped = porPedido.get(Number(p.pedido_venta_id));
    const usd = pagoUsd(p.monto, moneda, p.tasa, ped?.tasa_cambio_monto);
    const nombre = nombreMedio(p.forma, p.banco, p.cashea_parte);
    const clave = `${nombre}|${moneda}`;
    if (!medios.has(clave)) medios.set(clave, { medio: nombre, moneda, monto: 0, usd: 0, pagos: 0 });
    const m = medios.get(clave);
    m.monto += num(p.monto);
    m.usd += usd;
    m.pagos += 1;
    cobradoUsd += usd;
    if (moneda === 'Bs') cobradoBs += num(p.monto);
    const k = p.pedido_venta_id == null ? 'sin' : Number(p.pedido_venta_id);
    pagadoHoyDe.set(k, (pagadoHoyDe.get(k) || 0) + usd);
  }

  // 4) Cada pedido: lo cobrado hoy (sin delivery) contra lo que el cierre cuenta como venta
  const tasaActiva = num((await sql`SELECT monto FROM tasas_cambio WHERE activo = TRUE ORDER BY id DESC LIMIT 1`)[0]?.monto);
  const noCuadran = [];
  const avisos = [];
  const deliverys = [];
  let deliveryUsd = 0;
  let deliveryBs = 0;
  let ventasUsd = 0;

  for (const id of ids) {
    const ped = porPedido.get(id);
    if (!ped) continue;
    const subtotal = num(ped.subtotal);
    const tasaPed = num(ped.tasa_cambio_monto) > 1 ? num(ped.tasa_cambio_monto) : tasaActiva;
    const montoAjuste = (a) => (a.modo === 'porcentaje' ? subtotal * num(a.valor) / 100 : num(a.valor));
    const lista = ajustesDe.get(id) || [];
    const descuentos = lista.filter((a) => a.tipo === 'descuento').reduce((s, a) => s + montoAjuste(a), 0);
    const recargos = lista.filter((a) => a.tipo === 'recargo');
    const recDelivery = recargos.filter((a) => (a.corregido ?? esRecargoDelivery(a.motivo)));
    const totalRecargos = recargos.reduce((s, a) => s + montoAjuste(a), 0);
    const delivery = recDelivery.reduce((s, a) => s + montoAjuste(a), 0);
    const total = Math.max(0, subtotal - num(ped.cupon) - num(ped.mayor) - descuentos + totalRecargos);

    const pagos = pagosDe.get(id) || [];
    const primerDia = pagos.reduce((min, p) => (!min || p.dia < min ? p.dia : min), null);
    const pagadoTotal = pagos.reduce((s, p) => s + pagoUsd(p.monto, monedaDe(p.moneda), p.tasa, ped.tasa_cambio_monto), 0);
    const pagadoHoy = pagadoHoyDe.get(id) || 0;
    const deliveryHoy = primerDia === fecha ? delivery : 0;
    const completadoHoy = idsCompletados.has(id);
    const venta = completadoHoy && pagos.length > 0 ? total - delivery : 0;
    const cobradoSinDelivery = pagadoHoy - deliveryHoy;

    if (deliveryHoy > 0) {
      deliveryUsd += deliveryHoy;
      deliveryBs += deliveryHoy * tasaPed;
      for (const a of recDelivery) {
        const usd = montoAjuste(a);
        if (usd <= 0) continue;
        deliverys.push({
          ajuste_id: a.id,
          pedido_id: id,
          cliente: ped.nombre_cliente || null,
          usd: dinero(usd),
          bs: dinero(usd * tasaPed),
          anotado: a.anotado_gasto != null,
        });
      }
    }
    ventasUsd += venta;

    const diferencia = cobradoSinDelivery - venta;
    if (Math.abs(diferencia) > TOLERANCIA_USD) {
      const estado = sinAcentos(ped.estado);
      const falta = total - pagadoTotal;
      let motivo;
      if (completadoHoy && pagadoHoy <= TOLERANCIA_USD && pagadoTotal > 0) motivo = 'Se completó hoy, pero se cobró otro día.';
      else if (!completadoHoy && estado.startsWith('cancel')) motivo = 'Pago en un pedido cancelado.';
      else if (!completadoHoy && ESTADOS_COMPLETADOS.includes(estado)) motivo = 'Se completó otro día y hoy entró este pago (cuenta por cobrar o pago atrasado).';
      else if (!completadoHoy) motivo = 'Se cobró hoy, pero el pedido sigue pendiente (no se ha completado).';
      else if (falta > TOLERANCIA_USD) motivo = `Faltan ${dinero(falta).toFixed(2)} $ por cobrar.`;
      else if (falta < -TOLERANCIA_USD) motivo = `Pagó ${dinero(-falta).toFixed(2)} $ de más.`;
      else motivo = 'Parte del pago se registró otro día.';
      noCuadran.push({
        pedido_id: id,
        cliente: ped.nombre_cliente || null,
        estado: ped.estado || null,
        cobrado_hoy_usd: dinero(cobradoSinDelivery),
        venta_usd: dinero(venta),
        diferencia_usd: dinero(diferencia),
        motivo,
      });
    }

    const tocadoHoy = pagadoHoy > 0 || completadoHoy;
    if (tocadoHoy && sinAcentos(ped.tipo_entrega) === 'delivery' && delivery <= 0) {
      avisos.push({ pedido_id: id, cliente: ped.nombre_cliente || null, texto: 'Es a domicilio y no tiene recargo de delivery: ¿se olvidó anotarlo?' });
    }
  }

  const sinPedido = pagadoHoyDe.get('sin') || 0;
  if (sinPedido > 0) {
    noCuadran.push({ pedido_id: null, cliente: null, estado: null, cobrado_hoy_usd: dinero(sinPedido), venta_usd: 0, diferencia_usd: dinero(sinPedido), motivo: 'Pagos registrados sin pedido.' });
  }

  // 5) Números de referencia que ya se usaron en otro pago (posible pago repetido o mal escrito)
  const refs = Array.from(new Set(pagosHoy
    .map((p) => String(p.referencia || '').replace(/\D/g, ''))
    .filter((r) => r.length >= 4)));
  if (refs.length) {
    await asegurarPagoJunto(sql);
    // Un pago unido a otro (inicial de Cashea + delivery en una sola transferencia) es el mismo pago: no cuenta
    const repetidas = await sql.query(`
      SELECT regexp_replace(p.referencia, '\\D', '', 'g') AS ref, array_agg(DISTINCT p.pedido_venta_id) AS pedidos, COUNT(*)::int AS veces
      FROM pagos p
      WHERE regexp_replace(COALESCE(p.referencia, ''), '\\D', '', 'g') = ANY($1::text[]) AND COALESCE(p.monto, 0) > 0
        -- Solo pagos cercanos: las referencias cortas (últimos dígitos) se repiten por casualidad con los meses
        AND (p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date BETWEEN $2::date - 45 AND $2::date + 45
        AND p.pago_junto_id IS NULL
      GROUP BY 1 HAVING COUNT(*) > 1`, [refs, fecha]);
    for (const r of repetidas) {
      const peds = (r.pedidos || []).filter((x) => x != null).map(Number);
      avisos.push({
        pedido_id: peds[0] ?? null,
        cliente: null,
        texto: `La referencia ${r.ref} está en ${r.veces} pagos${peds.length ? ` (pedido${peds.length > 1 ? 's' : ''} ${peds.map((x) => `#${x}`).join(', ')})` : ''}: revisa que no sea el mismo pago dos veces.`,
      });
    }
  }

  // 6) Deliverys de ese día anotados a mano en Contabilidad (sin este botón): para no anotarlos dos veces
  let aMano = { usd: 0, bs: 0, cantidad: 0 };
  if (hayRecargos.g) {
    const r = await sql`
      SELECT COUNT(*)::int AS cantidad, COALESCE(SUM(monto_usd), 0) AS usd,
        COALESCE(SUM(CASE WHEN moneda = 'BS' THEN monto ELSE 0 END), 0) AS bs
      FROM contab_gastos g
      WHERE g.categoria = 'delivery' AND g.fecha = ${fecha}::date AND g.borrado_en IS NULL
        AND NOT EXISTS (SELECT 1 FROM contab_delivery_anotado an WHERE an.gasto_id = g.id)`;
    aMano = { usd: dinero(r[0]?.usd), bs: dinero(r[0]?.bs), cantidad: Number(r[0]?.cantidad || 0) };
  }

  const pendientes = deliverys.filter((d) => !d.anotado);
  const cobradoSinDelivery = cobradoUsd - deliveryUsd;
  return {
    fecha,
    tasa_activa: tasaActiva || null,
    medios: Array.from(medios.values())
      .map((m) => ({ ...m, monto: dinero(m.monto), usd: dinero(m.usd) }))
      .sort((a, b) => b.usd - a.usd),
    cobrado_usd: dinero(cobradoUsd),
    cobrado_bs: dinero(cobradoBs),
    delivery_usd: dinero(deliveryUsd),
    delivery_bs: dinero(deliveryBs),
    cobrado_sin_delivery_usd: dinero(cobradoSinDelivery),
    ventas_usd: dinero(ventasUsd),
    diferencia_usd: dinero(cobradoSinDelivery - ventasUsd),
    cuadra: Math.abs(cobradoSinDelivery - ventasUsd) <= TOLERANCIA_USD,
    no_cuadran: noCuadran.sort((a, b) => Math.abs(b.diferencia_usd) - Math.abs(a.diferencia_usd)),
    avisos,
    deliverys: {
      lista: deliverys,
      cantidad: deliverys.length,
      pendientes: pendientes.length,
      pendientes_usd: dinero(pendientes.reduce((s, d) => s + d.usd, 0)),
      pendientes_bs: dinero(pendientes.reduce((s, d) => s + d.bs, 0)),
      a_mano: aMano,
    },
  };
}

/**
 * Anota en Contabilidad los deliverys de ese día que faltan: un solo gasto del día a día "Delivery a clientes"
 * (no resta) por la suma, en Bs. Devuelve el id del gasto. La ruta revisa permisos, fecha y mes abierto.
 */
async function anotarDeliverys(sql, fecha, usuarioId) {
  const cuadre = await cuadreDelDia(sql, fecha);
  const pendientes = cuadre.deliverys.lista.filter((d) => !d.anotado);
  if (!pendientes.length) throw Object.assign(new Error('No hay deliverys por anotar ese día'), { status: 409 });
  const usd = dinero(pendientes.reduce((s, d) => s + d.usd, 0));
  const bs = dinero(pendientes.reduce((s, d) => s + d.bs, 0));
  const tasa = usd > 0 ? Math.round((bs / usd) * 10000) / 10000 : null;
  const pedidos = Array.from(new Set(pendientes.map((d) => d.pedido_id)));
  const descripcion = `Delivery de ${pedidos.length} pedido${pedidos.length === 1 ? '' : 's'}: ${pedidos.map((x) => `#${x}`).join(', ')}`.slice(0, 300);
  const filas = await sql`INSERT INTO contab_gastos
    (mes, fecha, clase, categoria, descripcion, estado, monto, moneda, tasa, monto_usd, cuenta, nota, creado_por, actualizado_por)
    VALUES (${fecha.slice(0, 7)}, ${fecha}, 'dia', 'delivery', ${descripcion}, 'pagado', ${bs}, 'BS', ${tasa}, ${usd},
      'provincial', 'Anotado desde el Cierre diario', ${usuarioId}, ${usuarioId})
    RETURNING id`;
  const gastoId = filas[0].id;
  for (const d of pendientes) {
    await sql`INSERT INTO contab_delivery_anotado (ajuste_id, gasto_id) VALUES (${d.ajuste_id}, ${gastoId})
      ON CONFLICT (ajuste_id) DO UPDATE SET gasto_id = EXCLUDED.gasto_id, creado_en = NOW()`;
  }
  return { gasto_id: gastoId, cantidad: pendientes.length, usd, bs };
}

module.exports = { cuadreDelDia, anotarDeliverys, asegurarDeliveryAnotado, nombreMedio };
