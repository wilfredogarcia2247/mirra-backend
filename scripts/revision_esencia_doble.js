// Revisión de esencia contada dos veces (2026-12-15). SOLO LECTURA: todo corre en una transacción READ ONLY.
//   A) Pedidos cancelados más de una vez: la esencia producida volvió de más (arreglado en 566031d).
//   B) Órdenes de producción que descontaron más de una vez.
// Uso: node scripts/revision_esencia_doble.js   (usa DATABASE_URL)
require('dotenv').config({ quiet: true });
const { neon } = require('@neondatabase/serverless');

const sql = neon(process.env.DATABASE_URL);
const VE = `AT TIME ZONE 'UTC' AT TIME ZONE 'America/Caracas'`;

// Lo que debió volver: una vez por orden si el pedido sigue cancelado; nada si se activó de nuevo.
const DEVUELTO = `
  WITH dev AS (
    SELECT substring(motivo from 'pedido ([0-9]+)')::int AS pedido, substring(motivo from 'orden ([0-9]+)')::int AS orden,
           producto_id, COUNT(*) AS veces, SUM(cantidad) AS total, MAX(cantidad) AS una,
           MIN(creado_en) AS primera, MAX(creado_en) AS ultima
    FROM inventario_movimientos
    WHERE tipo = 'entrada' AND motivo ~ '^Cancelación pedido [0-9]+ - devolución componentes orden [0-9]+'
    GROUP BY 1, 2, 3
  ), porpedido AS (
    SELECT d.pedido, d.producto_id, MAX(d.veces) AS veces, SUM(d.total) AS devuelto, SUM(d.una) AS una_vez,
           MIN(d.primera) AS primera, MAX(d.ultima) AS ultima
    FROM dev d GROUP BY 1, 2
  ), act AS (
    SELECT substring(motivo from 'pedido ([0-9]+)')::int AS pedido, producto_id, SUM(cantidad) AS retirado
    FROM inventario_movimientos WHERE tipo = 'salida' AND motivo ~ '^Reactivación pedido [0-9]+ - '
    GROUP BY 1, 2
  )
  SELECT p.pedido, pv.estado, p.producto_id, pr.nombre, p.veces::int, p.devuelto::float, COALESCE(a.retirado, 0)::float AS retirado,
         (p.devuelto - COALESCE(a.retirado, 0) - CASE WHEN pv.estado = 'Cancelado' THEN p.una_vez ELSE 0 END)::float AS de_mas,
         to_char(p.primera ${VE}, 'YYYY-MM-DD HH24:MI') AS primera, to_char(p.ultima ${VE}, 'YYYY-MM-DD HH24:MI') AS ultima
  FROM porpedido p
  LEFT JOIN pedidos_venta pv ON pv.id = p.pedido
  LEFT JOIN productos pr ON pr.id = p.producto_id
  LEFT JOIN act a ON a.pedido = p.pedido AND a.producto_id = p.producto_id
  ORDER BY p.ultima`;

const DESCONTADO = `
  WITH prod AS (
    SELECT substring(motivo from 'orden ([0-9]+)')::int AS orden, producto_id, COUNT(*) AS veces, SUM(cantidad) AS total,
           MAX(cantidad) AS una, MIN(creado_en) AS primera, MAX(creado_en) AS ultima
    FROM inventario_movimientos WHERE tipo = 'salida' AND motivo ~* '^Producci[oó]n orden [0-9]+'
    GROUP BY 1, 2
  )
  SELECT p.orden, COALESCE(o.pedido_venta_id, l.pedido_venta_id) AS pedido, p.producto_id, pr.nombre, p.veces::int, p.total::float,
         (p.total - p.una)::float AS de_mas,
         to_char(p.primera ${VE}, 'YYYY-MM-DD HH24:MI:SS') AS primera, to_char(p.ultima ${VE}, 'YYYY-MM-DD HH24:MI:SS') AS ultima
  FROM prod p
  LEFT JOIN ordenes_produccion o ON o.id = p.orden
  LEFT JOIN LATERAL (SELECT pedido_venta_id FROM pedido_venta_productos WHERE orden_produccion_id = p.orden LIMIT 1) l ON TRUE
  LEFT JOIN productos pr ON pr.id = p.producto_id
  WHERE p.veces > 1 ORDER BY p.primera`;

// Ajustes manuales posteriores: si los hay, puede que la diferencia ya se haya corregido a mano
const AHORA = `
  SELECT p.id, (SELECT COALESCE(SUM(stock_fisico), 0) FROM inventario WHERE producto_id = p.id)::float AS hay,
         (SELECT string_agg(to_char(m.creado_en ${VE}, 'YYYY-MM-DD') || ' ' || CASE WHEN m.tipo = 'salida' THEN '-' ELSE '+' END || m.cantidad::float, ', ' ORDER BY m.creado_en)
          FROM inventario_movimientos m
          WHERE m.producto_id = p.id AND (m.referencia = 'ajuste manual' OR m.motivo ~* '^ajuste de (entrada|salida)$')) AS ajustes
  FROM productos p WHERE p.id = ANY($1)`;

(async () => {
  const [tot, dev, des] = await sql.transaction([
    sql.query(`SELECT (SELECT COUNT(*) FROM pedidos_venta)::int AS pedidos, (SELECT COUNT(*) FROM pedidos_venta WHERE estado = 'Cancelado')::int AS cancelados,
      (SELECT COUNT(*) FROM inventario_movimientos)::int AS movimientos, to_char((SELECT MAX(creado_en) FROM inventario_movimientos) ${VE}, 'YYYY-MM-DD HH24:MI') AS ultimo`),
    sql.query(DEVUELTO), sql.query(DESCONTADO),
  ], { readOnly: true });
  const doble = dev.filter((d) => d.de_mas > 0.001);
  const ids = [...new Set([...doble, ...des].map((x) => x.producto_id))];
  const [ahora] = await sql.transaction([sql.query(AHORA, [ids])], { readOnly: true });
  const info = new Map(ahora.map((a) => [a.id, a]));
  const ver = (filas) => filas.map((f) => ({ ...f, hay_ahora: info.get(f.producto_id)?.hay, ajustes: info.get(f.producto_id)?.ajustes || '' }));
  console.log('Base:', tot[0]);
  console.log(`Cancelaciones que devolvieron componentes: ${new Set(dev.map((d) => d.pedido)).size} pedidos`);
  console.log(`\nA) Volvió de más al cancelar: ${doble.length} filas`);
  console.log(JSON.stringify(ver(doble), null, 1));
  console.log(`\nB) Descontado más de una vez al producir: ${des.length} filas`);
  console.log(JSON.stringify(ver(des), null, 1));
})().catch((err) => { console.error('Error:', err.message); process.exit(1); });
