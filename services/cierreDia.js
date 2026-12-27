// Cierre del día (2026-12-27): la cuenta simple de la pantalla Cierre diario y su mensaje de WhatsApp.
//
//   Perfumes + delivery cobrado + bolsas y otros − lo que falte por cobrar = Total cobrado
//   Total cobrado − delivery pagado (Contabilidad, categoría "delivery" de ese día)        = Quedó
//
// Cuenta los pedidos completados ese día con al menos un pago (los mismos de dailySalesClose.js).
// Los otros gastos del día se ven, pero NO restan de "Quedó" (decisión del dueño: ver cuánto se generó).
//
// Tablas (se crean solas):
//   cierre_deliverys  qué se pagó por el delivery de cada pedido. El monto vive en contab_gastos (un solo lugar);
//                     aquí solo está el enlace. gasto_id NULL = "no hubo que pagar" (0).
//                     pedido_id NULL = gasto de delivery que no es de un pedido de ese día.
//   cierre_dias       "Hoy no hubo más gastos" de cada día.
//   cierre_versiones  cada vez que se cierra (o actualiza) el día. Cerrar no bloquea nada: solo sirve para avisar
//                     si después cambió algo.
const crypto = require('crypto');
const { esRecargoDelivery } = require('./recargosPedido');
const { ESTADOS_COMPLETADOS } = require('./clientesFrecuentes');
const { monedaDe } = require('./pagosLista');
const { asegurarDeliveryAnotado, nombreMedio } = require('./cuadreDiario');
const c = require('./contabilidad');

const ZONA = 'America/Caracas';
const TOLERANCIA_USD = 0.5; // redondeo de la tasa
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const dinero = (v) => Math.round((num(v) + Number.EPSILON) * 100) / 100;
const suma = (lista, f) => dinero(lista.reduce((s, x) => s + num(f(x)), 0));
const minus = (t) => String(t || '').trim().toLowerCase();
function falla(status, mensaje) {
  return Object.assign(new Error(mensaje), { status });
}

let asegurando = null;
function asegurarCierreDia(sql) {
  if (!asegurando) {
    asegurando = (async () => {
      await c.asegurarContabilidad(sql);
      await asegurarDeliveryAnotado(sql);
      await sql`CREATE TABLE IF NOT EXISTS cierre_deliverys (
        id SERIAL PRIMARY KEY,
        pedido_id INTEGER UNIQUE,
        gasto_id INTEGER,
        usuario_id INTEGER,
        creado_en TIMESTAMPTZ DEFAULT NOW()
      )`;
      await sql`CREATE TABLE IF NOT EXISTS cierre_dias (
        fecha DATE PRIMARY KEY,
        gastos_listos BOOLEAN NOT NULL DEFAULT FALSE,
        usuario_id INTEGER,
        actualizado_en TIMESTAMPTZ DEFAULT NOW()
      )`;
      await sql`CREATE TABLE IF NOT EXISTS cierre_versiones (
        id SERIAL PRIMARY KEY,
        fecha DATE NOT NULL,
        huella TEXT NOT NULL,
        datos JSONB NOT NULL,
        disponible JSONB,
        usuario_id INTEGER,
        creado_en TIMESTAMPTZ DEFAULT NOW()
      )`;
      await sql`CREATE INDEX IF NOT EXISTS cierre_versiones_fecha_idx ON cierre_versiones (fecha, id)`;
    })().catch((err) => {
      asegurando = null;
      throw err;
    });
  }
  return asegurando;
}

/** Medio de pago sin el banco: "Pago móvil", "Punto de venta", "Efectivo $", "Efectivo Bs", "Cashea", "Binance"... */
function tipoMedio(forma, banco, parte, moneda) {
  if (parte === 'financiado') return 'Cashea';
  if (/binance/i.test(banco || '')) return 'Binance';
  if (/zelle/i.test(banco || '')) return 'Zelle';
  const nombre = nombreMedio(forma, null, parte);
  return nombre === 'Efectivo' ? `Efectivo ${moneda}` : nombre;
}

function usdDe(p) {
  if (monedaDe(p.moneda) !== 'Bs') return num(p.monto);
  const t = num(p.tasa) > 1 ? num(p.tasa) : num(p.tasa_pedido);
  return t > 1 ? num(p.monto) / t : 0;
}

/**
 * La cuenta, sin base de datos (se prueba en tests/cierre_dia.test.js).
 *   pedidos: close.pedidos (vendidos) · corregidos: Map ajuste_id → es delivery (contab_recargos)
 *   pagos: pagos de esos pedidos y los de ese día, con { pedido_id, dia, usd, tipo, moneda, monto, financiado, ... }
 */
function calcularCuenta({ fecha, pedidos, corregidos = new Map(), pagos, deliveryPagado }) {
  const esDelivery = (a) => a.tipo === 'recargo' && (corregidos.get(Number(a.id)) ?? esRecargoDelivery(a.motivo));
  const deliveryDe = (p) => suma((p.ajustes || []).filter(esDelivery), (a) => a.monto_usd);
  const ids = new Set(pedidos.map((p) => Number(p.id)));
  const propios = pagos.filter((p) => ids.has(p.pedido_id));

  const vendido = suma(pedidos, (p) => p.total_usd);
  const recargos = suma(pedidos, (p) => p.recargos_usd);
  const delivery = suma(pedidos, deliveryDe);

  const pagadoDe = new Map();
  for (const p of propios) pagadoDe.set(p.pedido_id, (pagadoDe.get(p.pedido_id) || 0) + p.usd);
  const faltan = pedidos
    .map((p) => ({ pedido_id: Number(p.id), cliente: p.cliente, usd: dinero(p.total_usd - (pagadoDe.get(Number(p.id)) || 0)) }))
    .filter((x) => x.usd > TOLERANCIA_USD);
  const falta = suma(faltan, (x) => x.usd);

  const medios = new Map();
  for (const p of propios) {
    if (!medios.has(p.tipo)) medios.set(p.tipo, { tipo: p.tipo, moneda: p.moneda, monto: 0, usd: 0, pagos: [] });
    const m = medios.get(p.tipo);
    m.monto += p.monto;
    m.usd += p.usd;
    m.pagos.push({ pedido_id: p.pedido_id, cliente: p.cliente, referencia: p.referencia, monto: dinero(p.monto), moneda: p.moneda, usd: dinero(p.usd), dia: p.dia });
  }
  const orden = ['Pago móvil', 'Punto de venta', 'Transferencia', 'Cashea', 'Efectivo $', 'Efectivo Bs', 'Binance', 'Zelle'];
  const lugar = (t) => (orden.includes(t) ? orden.indexOf(t) : orden.length);
  const listaMedios = [...medios.values()]
    .map((m) => ({ ...m, monto: dinero(m.monto), usd: dinero(m.usd) }))
    .sort((a, b) => lugar(a.tipo) - lugar(b.tipo) || a.tipo.localeCompare(b.tipo));

  // Pagos de otro día: no cambian la cuenta, solo explican la diferencia con los captures de hoy
  const grupo = (lista) => ({ usd: suma(lista, (p) => p.usd), pagos: lista.length, pedidos: [...new Set(lista.map((p) => p.pedido_id).filter((x) => x != null))] });
  const ajenosHoy = pagos.filter((p) => p.dia === fecha && !ids.has(p.pedido_id));
  const cobrado = dinero(vendido - falta);
  const quedo = dinero(cobrado - deliveryPagado);
  const cashea = suma(propios.filter((p) => p.financiado), (p) => p.usd);
  return {
    perfumes: dinero(vendido - recargos),
    delivery_cobrado: delivery,
    otros_recargos: dinero(recargos - delivery),
    falta,
    faltan,
    cobrado,
    delivery_pagado: dinero(deliveryPagado),
    quedo,
    cashea_despues: cashea,
    recibido: dinero(quedo - cashea),
    medios: listaMedios,
    otro_dia: {
      antes: grupo(propios.filter((p) => p.dia < fecha)),
      despues: grupo(propios.filter((p) => p.dia > fecha)),
      sin_completar: grupo(ajenosHoy.filter((p) => p.situacion === 'pendiente')),
      completados_otro_dia: grupo(ajenosHoy.filter((p) => p.situacion === 'completado')),
      cancelados: grupo(ajenosHoy.filter((p) => p.situacion === 'cancelado')),
      sin_pedido: grupo(ajenosHoy.filter((p) => p.situacion === 'sin_pedido')),
    },
  };
}

/** Qué cambió entre lo que se cerró y lo de ahora (null = nada). */
function compararCierre(antes, ahora) {
  const previos = antes.pedidos || {};
  const actuales = ahora.pedidos || {};
  const entraron = Object.keys(actuales).filter((id) => !(id in previos)).map(Number);
  const salieron = Object.keys(previos).filter((id) => !(id in actuales)).map(Number);
  return {
    antes: antes.quedo,
    ahora: ahora.quedo,
    entraron,
    entraron_usd: suma(entraron, (id) => actuales[id]),
    salieron,
    salieron_usd: suma(salieron, (id) => previos[id]),
  };
}

/** Lo que se guarda al cerrar. Sin la tasa del día ni textos: solo lo que de verdad cambia el cierre. */
function fotoDelDia(close, cuenta, deliverys, gastos) {
  const tamanos = (g) => Object.fromEntries((g?.presentaciones || []).map((p) => [p.presentacion, num(p.unidades)]));
  return {
    perfumes: cuenta.perfumes,
    delivery_cobrado: cuenta.delivery_cobrado,
    otros_recargos: cuenta.otros_recargos,
    falta: cuenta.falta,
    cobrado: cuenta.cobrado,
    delivery_pagado: cuenta.delivery_pagado,
    quedo: cuenta.quedo,
    cashea_despues: cuenta.cashea_despues,
    presentaciones: tamanos(close),
    regalias: tamanos(close.regalias),
    por_cobrar: tamanos(close.por_cobrar),
    pedidos: Object.fromEntries((close.pedidos || []).map((p) => [Number(p.id), num(p.total_usd)])),
    medios: cuenta.medios.map((m) => [m.tipo, m.monto]),
    deliverys_pendientes: deliverys.pendientes,
    gastos: gastos.map((g) => [g.id, g.categoria, g.monto, g.moneda, g.descripcion || '']),
  };
}
const huellaDe = (foto) => crypto.createHash('sha1').update(JSON.stringify(foto)).digest('hex');

/** Deliverys de ese día: cada pedido completado a domicilio (o con recargo de delivery) y lo que se pagó por él. */
async function deliverysDelDia(sql, fecha, puede) {
  const [pedidos, gastosRaw] = await Promise.all([
    sql.query(`
      SELECT pv.id, pv.nombre_cliente AS cliente, pv.tipo_entrega, l.subtotal,
        COALESCE((SELECT json_agg(json_build_object('id', a.id, 'modo', LOWER(a.modo), 'valor', a.valor, 'motivo', a.motivo,
            'corregido', cr.delivery, 'anotado', an.gasto_id))
          FROM pedido_venta_ajustes a
          LEFT JOIN contab_recargos cr ON cr.ajuste_id = a.id
          LEFT JOIN contab_delivery_anotado an ON an.ajuste_id = a.id
            AND EXISTS (SELECT 1 FROM contab_gastos g WHERE g.id = an.gasto_id AND g.borrado_en IS NULL)
          WHERE a.pedido_venta_id = pv.id AND LOWER(a.tipo) = 'recargo'), '[]') AS recargos,
        cd.id AS enlace, cd.gasto_id, (gp.id IS NOT NULL) AS gasto_vivo
      FROM pedidos_venta pv
      LEFT JOIN cierre_deliverys cd ON cd.pedido_id = pv.id
      LEFT JOIN contab_gastos gp ON gp.id = cd.gasto_id AND gp.borrado_en IS NULL
      CROSS JOIN LATERAL (
        SELECT COALESCE(SUM(COALESCE(pvp.cantidad, 0) * COALESCE(pvp.precio_venta, prod.precio_venta, 0)), 0) AS subtotal
        FROM pedido_venta_productos pvp LEFT JOIN productos prod ON prod.id = pvp.producto_id
        WHERE pvp.pedido_venta_id = pv.id
      ) l
      WHERE LOWER(TRIM(COALESCE(pv.estado, ''))) = ANY($1)
        AND pv.completado_en >= $2::date AND pv.completado_en < $2::date + INTERVAL '1 day'
      ORDER BY pv.id`, [ESTADOS_COMPLETADOS, fecha]),
    sql.query(`
      SELECT ${c.COLUMNAS_GASTO},
        EXISTS (SELECT 1 FROM cierre_deliverys cd WHERE cd.gasto_id = g.id AND cd.pedido_id IS NULL) AS de_otro_dia,
        (SELECT COUNT(*)::int FROM cierre_deliverys cd WHERE cd.gasto_id = g.id AND cd.pedido_id IS NOT NULL) AS de_pedidos,
        EXISTS (SELECT 1 FROM contab_delivery_anotado an WHERE an.gasto_id = g.id) AS del_boton
      FROM contab_gastos g LEFT JOIN usuarios u ON u.id = g.creado_por
      WHERE g.categoria = 'delivery' AND g.clase = 'dia' AND g.fecha = $1::date AND g.borrado_en IS NULL
      ORDER BY g.id`, [fecha]),
  ]);
  const gastos = gastosRaw.map(c.limpiarGasto);
  // Un enlace puede apuntar a un gasto de otra fecha (se corrigió el día en Contabilidad): se busca aparte
  const faltantes = pedidos.filter((p) => p.gasto_vivo && !gastos.some((g) => g.id === p.gasto_id)).map((p) => p.gasto_id);
  const extra = faltantes.length ? (await sql.query(`SELECT ${c.COLUMNAS_GASTO} FROM contab_gastos g
    LEFT JOIN usuarios u ON u.id = g.creado_por WHERE g.id = ANY($1::int[])`, [faltantes])).map(c.limpiarGasto) : [];
  const gastoDe = new Map([...gastos, ...extra].map((g) => [g.id, g]));

  const lista = [];
  for (const p of pedidos) {
    const recargos = (p.recargos || []).filter((a) => a.corregido ?? esRecargoDelivery(a.motivo));
    const cobrado = suma(recargos, (a) => (a.modo === 'porcentaje' ? num(p.subtotal) * num(a.valor) / 100 : a.valor));
    if (cobrado <= 0 && minus(p.tipo_entrega) !== 'delivery') continue;
    const viejo = recargos.find((a) => a.anotado != null);
    const enlazado = p.enlace != null && (p.gasto_id == null || p.gasto_vivo);
    const gasto = enlazado && p.gasto_id != null ? gastoDe.get(p.gasto_id) : null;
    const compartido = Boolean(gasto) && (gastos.find((g) => g.id === gasto.id)?.de_pedidos || 1) > 1;
    let estado = 'falta';
    if (enlazado) estado = p.gasto_id == null ? 'sin_pago' : compartido ? 'junto' : 'anotado';
    else if (viejo) estado = 'junto'; // anotado con el botón anterior: un solo gasto por todos
    lista.push({
      pedido_id: Number(p.id),
      cliente: p.cliente || null,
      cobrado_usd: cobrado,
      estado,
      gasto_id: gasto ? gasto.id : null,
      monto: estado === 'sin_pago' ? 0 : estado === 'anotado' ? gasto.monto : null,
      moneda: gasto ? gasto.moneda : 'BS',
      editable: estado === 'falta' || estado === 'sin_pago' || (estado === 'anotado' && gasto.moneda === 'BS' && puede(gasto)),
    });
  }
  const resumen = (g) => ({ id: g.id, descripcion: g.descripcion, nota: g.nota, monto: g.monto, moneda: g.moneda, editable: puede(g) });
  return {
    lista,
    pendientes: lista.filter((x) => x.estado === 'falta').length,
    otros: gastos.filter((g) => g.de_otro_dia).map(resumen),
    // Anotados en Contabilidad sin decir de qué pedido son: se pregunta, para no anotarlos dos veces
    sin_asignar: gastos.filter((g) => !g.de_otro_dia && !g.de_pedidos && !g.del_boton).map(resumen),
    total_usd: suma(gastos, (g) => g.monto_usd),
    total_bs: suma(gastos.filter((g) => g.moneda === 'BS'), (g) => g.monto),
    cantidad: gastos.length,
  };
}

/** Todo lo de la pantalla nueva. quien = { id, ver, registrar } (permisos de Contabilidad). */
async function cierreDelDia(sql, fecha, close, quien) {
  await asegurarCierreDia(sql);
  const hoy = c.hoy();
  const puede = (g) => quien.ver || (quien.registrar && g.creado_por === quien.id && g.creado_dia === hoy);
  const ids = (close.pedidos || []).map((p) => Number(p.id));
  const ajusteIds = (close.pedidos || []).flatMap((p) => (p.ajustes || []).map((a) => Number(a.id)));

  const [pagosRaw, corregidosRaw, deliverys, gastosRaw, dia, versiones, tasaUsdt] = await Promise.all([
    sql.query(`
      SELECT p.id, p.pedido_venta_id AS pedido_id, p.monto, p.tasa, p.referencia, p.cashea_parte, b.nombre AS banco, b.moneda,
        f.nombre AS forma, pv.nombre_cliente AS cliente, pv.tasa_cambio_monto AS tasa_pedido,
        LOWER(TRIM(COALESCE(pv.estado, ''))) AS estado,
        to_char((p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date, 'YYYY-MM-DD') AS dia
      FROM pagos p
      LEFT JOIN bancos b ON b.id = p.banco_id
      LEFT JOIN formas_pago f ON f.id = p.forma_pago_id
      LEFT JOIN pedidos_venta pv ON pv.id = p.pedido_venta_id
      WHERE COALESCE(p.monto, 0) > 0
        AND (p.pedido_venta_id = ANY($1::int[]) OR (p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date = $2::date)
      ORDER BY p.id`, [ids, fecha]),
    ajusteIds.length ? sql.query('SELECT ajuste_id, delivery FROM contab_recargos WHERE ajuste_id = ANY($1::int[])', [ajusteIds]) : [],
    deliverysDelDia(sql, fecha, puede),
    sql.query(`SELECT ${c.COLUMNAS_GASTO} FROM contab_gastos g LEFT JOIN usuarios u ON u.id = g.creado_por
      WHERE g.clase = 'dia' AND COALESCE(g.categoria, '') <> 'delivery' AND g.fecha = $1::date AND g.borrado_en IS NULL
      ORDER BY g.id`, [fecha]),
    sql`SELECT gastos_listos FROM cierre_dias WHERE fecha = ${fecha}::date`,
    sql.query(`SELECT v.huella, v.datos, v.disponible, u.nombre AS usuario,
        to_char(v.creado_en AT TIME ZONE '${ZONA}', 'YYYY-MM-DD"T"HH24:MI:SS') AS hora
      FROM cierre_versiones v LEFT JOIN usuarios u ON u.id = v.usuario_id
      WHERE v.fecha = $1::date ORDER BY v.id`, [fecha]),
    c.ultimaTasaUsdt(sql),
  ]);

  const pagos = pagosRaw.map((p) => {
    const moneda = monedaDe(p.moneda);
    return {
      pedido_id: p.pedido_id == null ? null : Number(p.pedido_id),
      cliente: p.cliente || null,
      referencia: p.referencia || null,
      dia: p.dia,
      moneda,
      monto: num(p.monto),
      usd: usdDe(p),
      financiado: p.cashea_parte === 'financiado',
      tipo: tipoMedio(p.forma, p.banco, p.cashea_parte, moneda),
      situacion: p.pedido_id == null ? 'sin_pedido' : p.estado.startsWith('cancel') ? 'cancelado'
        : ESTADOS_COMPLETADOS.includes(p.estado) ? 'completado' : 'pendiente',
    };
  });
  const cuenta = calcularCuenta({
    fecha,
    pedidos: close.pedidos || [],
    corregidos: new Map(corregidosRaw.map((r) => [Number(r.ajuste_id), r.delivery])),
    pagos,
    deliveryPagado: deliverys.total_usd,
  });
  const gastos = gastosRaw.map(c.limpiarGasto).map((g) => ({
    id: g.id, categoria: g.categoria, descripcion: g.descripcion, monto: g.monto, moneda: g.moneda, monto_usd: g.monto_usd,
    tasa_compra: g.tasa_compra, cuenta: g.cuenta, foto_key: g.foto_key, editable: puede(g),
  }));

  const foto = fotoDelDia(close, cuenta, deliverys, gastos);
  const huella = huellaDe(foto);
  const ultima = versiones[versiones.length - 1];
  return {
    ...cuenta,
    deliverys,
    gastos: {
      lista: gastos,
      listos: Boolean(dia[0]?.gastos_listos),
      categorias: c.CATEGORIAS_DIA.filter((x) => x.id !== 'delivery').map(({ id, nombre }) => ({ id, nombre })),
      cuentas: c.CUENTAS,
      tasa_usdt: tasaUsdt,
    },
    huella,
    foto,
    cierre: ultima ? {
      version: versiones.length,
      hora: ultima.hora,
      usuario: ultima.usuario || null,
      disponible: ultima.disponible || null,
      cambio: ultima.huella === huella ? null : compararCierre(ultima.datos, foto),
    } : null,
  };
}

/** Monto en Bs con 2 decimales; null = todavía sin anotar; 0 = no hubo que pagar. */
function montoBs(v) {
  if (v === null) return null;
  const n = Number(v);
  if (v === '' || v === undefined || typeof v === 'boolean' || !Number.isFinite(n) || n < 0 || n > 1e10) throw falla(400, 'Hay un monto de delivery que no se entiende');
  return dinero(n);
}

// De a uno: dos personas guardando a la vez no anotan el mismo delivery dos veces (un solo servidor)
let cola = Promise.resolve();
function enFila(fn) {
  const r = cola.then(fn, fn);
  cola = r.catch(() => {});
  return r;
}

/**
 * Guarda la lista de deliverys (solo lo que cambió en pantalla):
 *   asignar: [{ gasto_id, a: 'pedido'|'todos'|'otro', pedido_id }]  gastos ya anotados en Contabilidad
 *   pedidos: [{ pedido_id, monto }]                                 monto null = quitar, 0 = no hubo que pagar
 *   otros:   [{ gasto_id?, descripcion, monto }]                    deliverys que no son de un pedido de ese día
 */
function guardarDeliverys(sql, { fecha, tasa, quien, asignar = [], pedidos = [], otros = [] }) {
  return enFila(async () => {
    await asegurarCierreDia(sql);
    const puede = (g) => quien.ver || (g.creado_por === quien.id && g.creado_dia === c.hoy());
    const d = await deliverysDelDia(sql, fecha, puede);
    const porPedido = new Map(d.lista.map((x) => [x.pedido_id, x]));
    const pasos = [];
    const ocupados = new Set();
    const enlazar = (pedidoId, gastoId) => sql`INSERT INTO cierre_deliverys (pedido_id, gasto_id, usuario_id)
      VALUES (${pedidoId}, ${gastoId}, ${quien.id})
      ON CONFLICT (pedido_id) DO UPDATE SET gasto_id = EXCLUDED.gasto_id, usuario_id = EXCLUDED.usuario_id, creado_en = NOW()`;
    const crear = (pedidoId, monto, descripcion) => sql`WITH g AS (
        INSERT INTO contab_gastos (mes, fecha, clase, categoria, descripcion, estado, monto, moneda, tasa, monto_usd, cuenta, nota, creado_por, actualizado_por)
        VALUES (${fecha.slice(0, 7)}, ${fecha}, 'dia', 'delivery', ${descripcion}, 'pagado', ${monto}, 'BS', ${tasa}, ${c.aDolares(monto, 'BS', tasa)},
          'provincial', 'Anotado desde el Cierre del día', ${quien.id}, ${quien.id})
        RETURNING id)
      INSERT INTO cierre_deliverys (pedido_id, gasto_id, usuario_id) SELECT ${pedidoId}::int, id, ${quien.id}::int FROM g
      ON CONFLICT (pedido_id) DO UPDATE SET gasto_id = EXCLUDED.gasto_id, usuario_id = EXCLUDED.usuario_id, creado_en = NOW()`;
    const cambiar = (gastoId, monto, descripcion) => sql`UPDATE contab_gastos SET monto = ${monto}, tasa = ${tasa},
        monto_usd = ${c.aDolares(monto, 'BS', tasa)}, descripcion = ${descripcion}, actualizado_por = ${quien.id}, actualizado_en = NOW()
      WHERE id = ${gastoId}`;
    const quitar = (gastoId) => sql`UPDATE contab_gastos SET borrado_en = NOW(), borrado_por = ${quien.id} WHERE id = ${gastoId}`;

    for (const a of asignar) {
      const gasto = d.sin_asignar.find((g) => g.id === Number(a?.gasto_id));
      if (!gasto) throw falla(409, 'Uno de los deliverys de Contabilidad cambió. Revisa la lista otra vez.');
      if (a.a === 'otro') {
        pasos.push(sql`INSERT INTO cierre_deliverys (pedido_id, gasto_id, usuario_id) VALUES (NULL, ${gasto.id}, ${quien.id})`);
        continue;
      }
      const conMonto = new Set(pedidos.filter((p) => p?.monto != null).map((p) => Number(p.pedido_id)));
      const libres = a.a === 'todos'
        ? d.lista.filter((x) => x.estado === 'falta' && !conMonto.has(x.pedido_id)).map((x) => x.pedido_id)
        : [Number(a.pedido_id)];
      if (!libres.length) throw falla(400, 'No hay pedidos sin anotar para ese delivery');
      for (const id of libres) {
        if (porPedido.get(id)?.estado !== 'falta' || ocupados.has(id)) throw falla(409, `El delivery del pedido #${id} ya está anotado`);
        ocupados.add(id);
        pasos.push(enlazar(id, gasto.id));
      }
    }

    for (const p of pedidos) {
      const id = Number(p?.pedido_id);
      const x = porPedido.get(id);
      if (!x) throw falla(409, 'La lista de pedidos cambió. Revísala otra vez.');
      if (ocupados.has(id)) throw falla(400, `El delivery del pedido #${id} está dos veces`);
      ocupados.add(id);
      const monto = montoBs(p.monto);
      if (monto === x.monto && x.estado !== 'junto') continue;
      if (!x.editable) throw falla(403, `El delivery del pedido #${id} lo anotó otra persona u otro día. Pídele al Admin que lo corrija.`);
      const descripcion = `Delivery pedido #${id}${x.cliente ? ` · ${x.cliente}` : ''}`.slice(0, 300);
      if (monto > 0) {
        pasos.push(x.gasto_id ? sql`UPDATE contab_gastos SET monto = ${monto}, tasa = ${tasa}, monto_usd = ${c.aDolares(monto, 'BS', tasa)},
            actualizado_por = ${quien.id}, actualizado_en = NOW() WHERE id = ${x.gasto_id}` : crear(id, monto, descripcion));
      } else {
        if (x.gasto_id) pasos.push(quitar(x.gasto_id));
        pasos.push(monto === 0 ? enlazar(id, null) : sql`DELETE FROM cierre_deliverys WHERE pedido_id = ${id}`);
      }
    }

    for (const o of otros) {
      const monto = montoBs(o?.monto ?? null);
      const descripcion = String(o?.descripcion || '').trim().slice(0, 200) || 'Delivery de otro día';
      if (o?.gasto_id != null) {
        const g = d.otros.find((x) => x.id === Number(o.gasto_id));
        if (!g) throw falla(409, 'Uno de los deliverys cambió. Revisa la lista otra vez.');
        if (!g.editable || g.moneda !== 'BS') throw falla(403, 'Ese delivery lo anotó otra persona u otro día. Pídele al Admin que lo corrija.');
        pasos.push(monto > 0 ? cambiar(g.id, monto, descripcion) : quitar(g.id));
      } else if (monto > 0) pasos.push(crear(null, monto, descripcion));
    }
    if (pasos.length) await sql.transaction(pasos);
    return { cambios: pasos.length };
  });
}

async function marcarGastosListos(sql, fecha, listos, usuarioId) {
  await asegurarCierreDia(sql);
  await sql`INSERT INTO cierre_dias (fecha, gastos_listos, usuario_id) VALUES (${fecha}, ${listos}, ${usuarioId})
    ON CONFLICT (fecha) DO UPDATE SET gastos_listos = EXCLUDED.gastos_listos, usuario_id = EXCLUDED.usuario_id, actualizado_en = NOW()`;
}

/** Guarda el cierre. No bloquea el día: después se puede seguir vendiendo y actualizar el cierre. */
async function cerrarDia(sql, { fecha, dia, huella, disponible, usuarioId }) {
  if (huella !== dia.huella) throw falla(409, 'Entró algo nuevo mientras cerrabas. Revisa los números y vuelve a cerrar.');
  const limpio = {};
  for (const k of ['caja_usd', 'cuenta_bs', 'efectivo_bs']) {
    const v = disponible?.[k];
    limpio[k] = v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : dinero(v);
  }
  await sql`INSERT INTO cierre_versiones (fecha, huella, datos, disponible, usuario_id)
    VALUES (${fecha}, ${huella}, ${JSON.stringify(dia.foto)}, ${JSON.stringify(limpio)}, ${usuarioId})`;
}

module.exports = { cierreDelDia, guardarDeliverys, marcarGastosListos, cerrarDia, asegurarCierreDia, calcularCuenta, compararCierre, tipoMedio, montoBs };
