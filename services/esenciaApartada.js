// Esencia apartada por los pedidos pendientes (pantalla Movimientos, 2026-12-15).
//
// La esencia solo sale del inventario al producir. Mientras tanto, cada pedido que no está Completado
// ni Cancelado la aparta: la tienda descuenta esos gramos (ESENCIA_LIBRE en productosAgotados.js).
// Aquí se ve quién la aparta, con la MISMA regla, y se anota cuándo se suelta sin haberse usado
// (pedido cancelado o perfume quitado). Esas notas van en una tabla propia, no en
// inventario_movimientos, porque el inventario no cambia.

const { neon } = require('@neondatabase/serverless');
const { PENDIENTES_Y_PRODUCIDOS } = require('./productosAgotados');
const { usuarioActual } = require('./movimientosInventario');

const sql = neon(process.env.DATABASE_URL);
const num = (v) => Number(v || 0);
const mlDe = (texto) => {
  const m = String(texto || '').toLowerCase().match(/([0-9]+(?:[.,][0-9]+)?)\s*ml/);
  return m ? Number(m[1].replace(',', '.')) : null;
};
const tamano = (ml) => (ml == null ? 'otro tamaño' : `${String(ml).replace('.', ',')} ml`);
const describir = (partes) => partes.map((p) => `${p.frascos} de ${tamano(p.ml)}`).join(' y ');

let asegurada = null;
function asegurarEsenciaSoltada() {
  if (!asegurada) {
    asegurada = (async () => {
      await sql`
        CREATE TABLE IF NOT EXISTS esencia_soltada (
          id SERIAL PRIMARY KEY,
          producto_id INTEGER NOT NULL,
          pedido_venta_id INTEGER NOT NULL,
          gramos NUMERIC NOT NULL,
          detalle TEXT,
          motivo TEXT NOT NULL,
          usuario TEXT,
          creado_en TIMESTAMP NOT NULL DEFAULT (NOW() AT TIME ZONE 'UTC')
        )`;
      await sql`CREATE INDEX IF NOT EXISTS idx_esencia_soltada_producto ON esencia_soltada (producto_id)`;
    })().catch((err) => {
      asegurada = null; // se vuelve a intentar la próxima vez
      throw err;
    });
  }
  return asegurada;
}

// Lo que aparta cada pedido pendiente, por esencia y tamaño. Filtra por esencia o por pedido.
async function apartado({ esenciaId = null, pedidoId = null }) {
  const rows = await sql.query(`
    WITH ${PENDIENTES_Y_PRODUCIDOS}
    SELECT pe.pedido_venta_id AS pedido_id, fc.materia_prima_id AS esencia_id, f.id AS formula_id, f.nombre AS formula,
           GREATEST(0, pe.pedidos - COALESCE(pr.hechos, 0)) AS frascos, fc.cantidad AS gramos_frasco,
           pv.nombre_cliente AS cliente, to_char(pv.fecha, 'YYYY-MM-DD"T"HH24:MI:SS') AS fecha
    FROM pendientes pe
    LEFT JOIN producidos pr ON pr.pedido_venta_id = pe.pedido_venta_id AND pr.formula_id = pe.formula_id
    JOIN formula_componentes fc ON fc.formula_id = pe.formula_id
    JOIN productos mp ON mp.id = fc.materia_prima_id
    JOIN formulas f ON f.id = pe.formula_id
    JOIN pedidos_venta pv ON pv.id = pe.pedido_venta_id
    WHERE mp.nombre ILIKE 'ESC.%INSP%' AND fc.cantidad > 0
      AND pe.pedidos > COALESCE(pr.hechos, 0)
      AND ($1::int IS NULL OR fc.materia_prima_id = $1::int)
      AND ($2::int IS NULL OR pe.pedido_venta_id = $2::int)
    ORDER BY pv.fecha, pe.pedido_venta_id, f.id
  `, [esenciaId, pedidoId]);
  return rows.map((r) => ({
    pedido_id: num(r.pedido_id), esencia_id: num(r.esencia_id), formula_id: num(r.formula_id), ml: mlDe(r.formula),
    frascos: num(r.frascos), gramos_frasco: num(r.gramos_frasco), cliente: r.cliente || null, fecha: r.fecha,
  }));
}

// Para la pantalla: en el sistema − apartado = libre, qué pedidos la apartan y qué tamaños alcanzan en la tienda
async function resumenApartado(esenciaId) {
  const [lineas, [almacen], formulas] = await Promise.all([
    apartado({ esenciaId }),
    sql`
      SELECT COALESCE(SUM(i.stock_fisico - i.stock_comprometido), 0) AS hay
      FROM inventario i JOIN almacenes a ON a.id = i.almacen_id
      WHERE a.es_materia_prima IS TRUE AND i.producto_id = ${esenciaId}`,
    sql`
      SELECT f.nombre, fc.cantidad AS gramos
      FROM formulas f
      JOIN formula_componentes fc ON fc.formula_id = f.id
      JOIN productos p ON p.id = f.producto_terminado_id
      WHERE fc.materia_prima_id = ${esenciaId} AND fc.cantidad > 0
        AND f.activo = TRUE AND p.visible_en_catalogo IS NOT FALSE`,
  ]);
  const pedidos = new Map();
  for (const l of lineas) {
    if (!pedidos.has(l.pedido_id)) pedidos.set(l.pedido_id, { id: l.pedido_id, cliente: l.cliente, fecha: l.fecha, gramos: 0, partes: [] });
    const p = pedidos.get(l.pedido_id);
    p.gramos += l.frascos * l.gramos_frasco;
    p.partes.push(l);
  }
  const hay = num(almacen && almacen.hay);
  const total = [...pedidos.values()].reduce((s, p) => s + p.gramos, 0);
  const tamanos = new Map();
  for (const f of formulas) {
    const ml = mlDe(f.nombre);
    if (ml != null) tamanos.set(ml, Math.max(tamanos.get(ml) || 0, num(f.gramos)));
  }
  return {
    hay, apartado: total, libre: Math.max(0, hay - total), falta: Math.max(0, total - hay),
    pedidos: [...pedidos.values()].map(({ partes, ...p }) => ({ ...p, detalle: describir(partes) })),
    tamanos: [...tamanos].sort((a, b) => a[0] - b[0]).map(([ml, gramos]) => ({ ml, gramos, disponible: hay - total >= gramos })),
  };
}

// Cuándo se soltó esta esencia (más reciente primero)
async function soltadas(esenciaId, desde) {
  await asegurarEsenciaSoltada();
  return sql`
    SELECT id, pedido_venta_id, gramos, detalle, motivo, usuario,
           to_char(creado_en AT TIME ZONE 'UTC' AT TIME ZONE 'America/Caracas', 'YYYY-MM-DD"T"HH24:MI:SS') AS fecha
    FROM esencia_soltada
    WHERE producto_id = ${esenciaId}
      AND (NULLIF(${desde || ''}, '')::date IS NULL
        OR (creado_en AT TIME ZONE 'UTC' AT TIME ZONE 'America/Caracas')::date >= NULLIF(${desde || ''}, '')::date)
    ORDER BY creado_en DESC, id DESC`;
}

// Se usa alrededor de un cambio del pedido: const anotar = await vigilarApartado(id); ...cambio...; await anotar('cancelado')
// Compara lo que apartaba antes con lo que aparta después y anota la diferencia. Nunca lanza error:
// si falla, el pedido se cancela o se edita igual y solo falta la nota.
async function vigilarApartado(pedidoId) {
  let antes = [];
  try {
    antes = await apartado({ pedidoId });
  } catch (err) {
    console.error('Esencia apartada: no se pudo leer el pedido', pedidoId, err.message);
  }
  return async (motivo) => {
    if (antes.length === 0) return;
    try {
      const clave = (l) => `${l.esencia_id}-${l.formula_id}`;
      const despues = new Map((await apartado({ pedidoId })).map((l) => [clave(l), l.frascos]));
      const porEsencia = new Map();
      for (const l of antes) {
        const frascos = l.frascos - (despues.get(clave(l)) || 0);
        if (frascos <= 0) continue;
        if (!porEsencia.has(l.esencia_id)) porEsencia.set(l.esencia_id, []);
        porEsencia.get(l.esencia_id).push({ ...l, frascos });
      }
      if (porEsencia.size === 0) return;
      await asegurarEsenciaSoltada();
      await sql.transaction([...porEsencia].map(([esenciaId, partes]) => sql`
        INSERT INTO esencia_soltada (producto_id, pedido_venta_id, gramos, detalle, motivo, usuario)
        VALUES (${esenciaId}, ${pedidoId}, ${partes.reduce((s, p) => s + p.frascos * p.gramos_frasco, 0)},
                ${describir(partes)}, ${motivo}, ${usuarioActual()})`));
    } catch (err) {
      console.error('Esencia apartada: no se pudo anotar lo soltado del pedido', pedidoId, err.message);
    }
  };
}

module.exports = { resumenApartado, soltadas, vigilarApartado };
