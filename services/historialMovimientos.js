// Movimientos de inventario (pantalla Operaciones → Movimientos, 2026-12-05).
//
// Historial de un producto (esencia, perfume terminado u otra materia prima): cada entrada y salida
// con su fecha, qué pasó (sacado del texto "motivo"), el pedido, cuánto quedó y quién lo hizo.
// - "Quedó" se calcula hacia atrás desde lo que hay hoy (suma de stock_fisico en todos los almacenes).
//   Si alguna vez se cambió el stock sin anotar movimiento, los saldos viejos no cuadran exactamente.
// - "Revisar": solo los ajustes manuales (Productos → Ajustar).
// - "Función quitada": producción sin pedido (Producir desde Fórmulas, quitado el 2026-12-05).
// - En las esencias: lo que apartan los pedidos pendientes y cuándo se soltó sin usarse ("Apartado
//   soltado", cantidad 0: el inventario no cambia). Ver services/esenciaApartada.js (2026-12-15).
// - Fechas y horas en hora de Venezuela (la base guarda UTC).

const { resumenApartado, soltadas } = require('./esenciaApartada');

const ZONA = 'America/Caracas';
const num = (v) => Number(v || 0);
const mlDe = (texto) => {
  const m = String(texto || '').toLowerCase().match(/([0-9]+(?:[.,][0-9]+)?)\s*ml/);
  return m ? Number(m[1].replace(',', '.')) : null;
};

function claseDe(p) {
  if (/^esc\./i.test(String(p.nombre || '').trim())) return 'esencia';
  if (p.es_perfume) return 'perfume';
  return 'otro';
}

// Lista para el buscador: esencias, perfumes terminados y lo que tenga movimientos
async function productosParaHistorial(sql) {
  const rows = await sql`
    SELECT p.id, p.nombre, COALESCE(NULLIF(TRIM(p.unidad), ''), '') AS unidad,
           NULLIF(TRIM(p.ficha->>'nombre_mirra'), '') AS nombre_mirra,
           EXISTS (SELECT 1 FROM formulas f WHERE f.producto_terminado_id = p.id) AS es_perfume,
           COALESCE((SELECT SUM(i.stock_fisico) FROM inventario i WHERE i.producto_id = p.id), 0) AS hay,
           (SELECT COUNT(*) FROM inventario_movimientos m WHERE m.producto_id = p.id)::int AS movimientos
    FROM productos p
    WHERE p.nombre ILIKE 'ESC.%'
       OR EXISTS (SELECT 1 FROM formulas f WHERE f.producto_terminado_id = p.id)
       OR EXISTS (SELECT 1 FROM inventario_movimientos m WHERE m.producto_id = p.id)
    ORDER BY p.nombre`;
  return rows.map((p) => ({
    id: Number(p.id), nombre: p.nombre, nombre_mirra: p.nombre_mirra,
    clase: claseDe(p), unidad: p.unidad, hay: num(p.hay), movimientos: p.movimientos,
  }));
}

// Qué pasó, a partir del texto guardado en cada movimiento
function clasificar(m, ordenes, clase) {
  const motivo = String(m.motivo || '').trim();
  const entrada = m.tipo === 'entrada';
  const pedidoTxt = motivo.match(/pedido\s+(\d+)/i);
  const ordenTxt = motivo.match(/orden\s+(\d+)/i);
  const orden = ordenTxt ? ordenes.get(Number(ordenTxt[1])) : null;
  const pedido = pedidoTxt ? Number(pedidoTxt[1]) : (orden && orden.pedido_id) || null;
  const ml = orden ? mlDe(orden.formula_nombre) : null;
  const base = { pedido_id: pedido, ml, revisar: false, antiguo: false };

  if (/^producci[oó]n orden/i.test(motivo)) {
    const sinPedido = !pedido || /desde f[oó]rmulas/i.test(motivo);
    if (sinPedido) {
      return { ...base, tipo: 'antiguo', titulo: entrada ? 'Preparado sin pedido' : 'Producción sin pedido', detalle: 'Desde Fórmulas', antiguo: true };
    }
    if (entrada) return { ...base, tipo: 'produccion', titulo: 'Producido para el pedido', detalle: '' };
    return { ...base, tipo: 'produccion', titulo: 'Producción', detalle: '' };
  }
  if (/^venta/i.test(motivo)) return { ...base, tipo: 'entrega', titulo: 'Entregado', detalle: 'completado' };
  if (/^liberaci[oó]n reserva/i.test(motivo)) return { ...base, tipo: 'cancelacion', titulo: 'Cancelación', detalle: 'se libera la reserva' };
  if (/^cancelaci[oó]n pedido/i.test(motivo)) {
    if (/retiro producci[oó]n/i.test(motivo)) return { ...base, tipo: 'cancelacion', titulo: 'Cancelación: se quita el preparado', detalle: clase === 'perfume' ? 'la esencia vuelve a materia prima' : '' };
    return { ...base, tipo: 'cancelacion', titulo: 'Cancelación', detalle: clase === 'esencia' ? 'vuelve la esencia' : 'vuelve al almacén' };
  }
  if (/^reactivaci[oó]n pedido/i.test(motivo)) {
    return { ...base, tipo: 'activacion', titulo: 'Activación del pedido', detalle: entrada ? 'se repone lo retirado' : 'se retira lo devuelto' };
  }
  if (m.referencia === 'ajuste manual' || /^ajuste de (entrada|salida)$/i.test(motivo)) {
    const propio = /^ajuste de (entrada|salida)$/i.test(motivo) ? '' : motivo;
    return { ...base, tipo: 'ajuste', titulo: entrada ? 'Ajuste de entrada' : 'Ajuste de salida', detalle: propio ? `Motivo: ${propio}` : 'Sin motivo', revisar: true };
  }
  if (/^carga de existencia/i.test(motivo) || (entrada && m.usuario && !pedido)) {
    const propio = /^carga de existencia/i.test(motivo) ? '' : motivo;
    const ref = m.referencia ? `Ref. ${m.referencia}` : '';
    return { ...base, tipo: 'carga', titulo: 'Carga de existencia', detalle: [propio, ref].filter(Boolean).join(' · ') };
  }
  return { ...base, tipo: 'otro', titulo: motivo || (entrada ? 'Entrada' : 'Salida'), detalle: '' };
}

// Historial de un producto entre dos fechas (AAAA-MM-DD, opcionales; hora de Venezuela)
async function historialProducto(sql, productoId, desde, hasta) {
  const [prod] = await sql`
    SELECT p.id, p.nombre, COALESCE(NULLIF(TRIM(p.unidad), ''), '') AS unidad,
           NULLIF(TRIM(p.ficha->>'nombre_mirra'), '') AS nombre_mirra,
           EXISTS (SELECT 1 FROM formulas f WHERE f.producto_terminado_id = p.id) AS es_perfume,
           COALESCE((SELECT SUM(i.stock_fisico) FROM inventario i WHERE i.producto_id = p.id), 0) AS hay
    FROM productos p WHERE p.id = ${productoId}`;
  if (!prod) return null;
  const clase = claseDe(prod);

  // Todos los movimientos desde "desde" hasta hoy: "quedó" se calcula hacia atrás desde lo que hay ahora
  const movs = await sql.query(`
    SELECT m.id, m.tipo, m.cantidad, m.motivo, m.referencia, m.usuario,
           to_char(m.creado_en AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}', 'YYYY-MM-DD"T"HH24:MI:SS') AS fecha,
           (m.creado_en AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date::text AS dia,
           a.nombre AS almacen
    FROM inventario_movimientos m
    LEFT JOIN almacenes a ON a.id = m.almacen_id
    WHERE m.producto_id = $1
      AND (NULLIF($2, '')::date IS NULL OR (m.creado_en AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date >= NULLIF($2, '')::date)
    ORDER BY m.creado_en DESC, m.id DESC
  `, [productoId, desde || '']);

  // Órdenes de producción nombradas en los movimientos (para el pedido y el tamaño)
  const idsOrden = [...new Set(movs.map((m) => (String(m.motivo || '').match(/orden\s+(\d+)/i) || [])[1]).filter(Boolean).map(Number))];
  const ordenes = new Map();
  if (idsOrden.length) {
    const rows = await sql`
      SELECT o.id, COALESCE(o.pedido_venta_id, pvp.pedido_venta_id) AS pedido_id, f.nombre AS formula_nombre
      FROM ordenes_produccion o
      LEFT JOIN formulas f ON f.id = o.formula_id
      LEFT JOIN LATERAL (
        SELECT pedido_venta_id FROM pedido_venta_productos WHERE orden_produccion_id = o.id LIMIT 1
      ) pvp ON TRUE
      WHERE o.id = ANY(${idsOrden})`;
    rows.forEach((o) => ordenes.set(Number(o.id), { pedido_id: o.pedido_id ? Number(o.pedido_id) : null, formula_nombre: o.formula_nombre }));
  }

  // Esencias que cuenta la tienda: lo apartado ahora y lo que se soltó
  const esEsencia = /^esc\..*insp/i.test(String(prod.nombre || '').trim());
  const [apartado, sueltas] = esEsencia
    ? await Promise.all([resumenApartado(Number(prod.id)), soltadas(Number(prod.id), desde)])
    : [null, []];

  // Nombres de quienes hicieron los movimientos (se guarda el correo)
  const correos = [...new Set([...movs, ...sueltas].map((m) => m.usuario).filter(Boolean))];
  const nombres = new Map();
  if (correos.length) {
    const us = await sql`SELECT email, nombre FROM usuarios WHERE email = ANY(${correos})`;
    us.forEach((u) => nombres.set(u.email, (u.nombre && String(u.nombre).trim()) || u.email));
  }

  const nombreDe = (correo) => (correo ? nombres.get(correo) || correo : null);

  let saldo = num(prod.hay);
  const lista = [];
  // Lo soltado se intercala por fecha y no cambia el saldo
  const porPoner = [...sueltas];
  const ponerSueltas = (hastaFecha) => {
    while (porPoner.length && (!hastaFecha || porPoner[0].fecha >= hastaFecha)) {
      const s = porPoner.shift();
      if (hasta && s.fecha.slice(0, 10) > hasta) continue;
      lista.push({
        id: -Number(s.id), fecha: s.fecha, cantidad: 0, quedo: saldo, almacen: null, usuario: nombreDe(s.usuario), motivo: '',
        tipo: 'soltado', titulo: `Se soltaron ${num(s.gramos).toLocaleString('es-VE')} g apartados`,
        detalle: `${s.motivo} · ${s.detalle}`, pedido_id: Number(s.pedido_venta_id), ml: null, revisar: false, antiguo: false,
      });
    }
  };
  for (const m of movs) {
    ponerSueltas(m.fecha);
    const signo = m.tipo === 'salida' ? -1 : 1;
    const cantidad = signo * num(m.cantidad);
    const quedo = saldo;
    saldo -= cantidad;
    if (hasta && m.dia > hasta) continue;
    lista.push({
      id: Number(m.id), fecha: m.fecha, cantidad, quedo,
      almacen: m.almacen || null,
      usuario: nombreDe(m.usuario),
      motivo: m.motivo || '',
      ...clasificar(m, ordenes, clase),
    });
  }
  ponerSueltas();
  return {
    apartado,
    producto: { id: Number(prod.id), nombre: prod.nombre, nombre_mirra: prod.nombre_mirra, clase, unidad: prod.unidad, hay: num(prod.hay) },
    // Lo que había al empezar el periodo (para el gráfico)
    inicial: saldo,
    movimientos: lista,
  };
}

module.exports = { productosParaHistorial, historialProducto };
