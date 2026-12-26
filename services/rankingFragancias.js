// Ranking de fragancias (Reportes → Ranking de fragancias, 2026-12-05).
//
// Todas las fragancias (productos con fórmula) con los frascos vendidos en el periodo, de cualquier
// tamaño, y la esencia gastada según la receta ACTUAL de cada tamaño.
// - Mismas ventas que "Cómo vamos" y "Clientes y recompras": pedidos completados CON pago
//   (sin regalías), por fecha del pago (completado_en) o, si falta, la del pedido.
// - Esencia gastada = frascos × gramos de esencia ("ESC. INSP. ...") de la fórmula vendida.
//   Si la línea no tiene fórmula (ventas viejas), se usa la fórmula del mismo perfume y tamaño.
//   Si tampoco hay, ese frasco cuenta en "sin_receta" y no suma gramos.
// - Entran las fragancias visibles en la tienda y las ocultas que vendieron en el periodo.
// El puesto lo calcula la pantalla (por frascos o por esencia gastada).

const { ESTADOS_COMPLETADOS, RECOMPRA_CTES } = require('./clientesFrecuentes');

const ML_RE = `'([0-9]+(?:[.,][0-9]+)?)\\s*ml'`;
const mlDe = (texto) => `REPLACE(SUBSTRING(LOWER(COALESCE(${texto}, '')) FROM ${ML_RE}), ',', '.')`;
const num = (v) => Number(v || 0);
// "100", "100.0" y "100,0" son el mismo tamaño
const claveMl = (ml) => (ml == null || ml === '' || !Number.isFinite(Number(ml)) ? 'otro' : String(Number(ml)));

async function rankingFragancias(sql, inicio, fin) {
  const [ventas, catalogo, esencias] = await Promise.all([
    sql.query(`
      WITH ${RECOMPRA_CTES},
      vendidas AS (
        SELECT pvp.producto_id, e.id AS pedido_id, pvp.formula_id,
               COALESCE(pvp.cantidad, 0)::numeric AS cantidad, (pvp.precio_venta = 0) IS TRUE AS regalo,
               ${mlDe('COALESCE(pvp.formula_nombre, f.nombre, pvp.nombre_producto)')} AS ml
        FROM en_periodo e
        JOIN pedido_venta_productos pvp ON pvp.pedido_venta_id = e.id
        LEFT JOIN formulas f ON f.id = pvp.formula_id
        WHERE pvp.producto_id IS NOT NULL AND COALESCE(pvp.cantidad, 0) > 0
      )
      SELECT producto_id,
             COUNT(DISTINCT pedido_id)::int AS pedidos,
             json_agg(json_build_object('formula_id', formula_id, 'ml', ml, 'cantidad', cantidad, 'regalo', regalo)) AS lineas
      FROM vendidas
      GROUP BY producto_id
    `, [ESTADOS_COMPLETADOS, inicio || '', fin || '']),
    sql.query(`
      SELECT p.id, p.nombre, NULLIF(TRIM(p.ficha->>'nombre_mirra'), '') AS nombre_mirra,
             COALESCE(p.visible_en_catalogo, TRUE) AS visible
      FROM productos p
      WHERE EXISTS (SELECT 1 FROM formulas f WHERE f.producto_terminado_id = p.id)
    `),
    sql.query(`
      SELECT f.id AS formula_id, f.producto_terminado_id AS producto_id, COALESCE(f.activo, TRUE) AS activo,
             ${mlDe('f.nombre')} AS ml, SUM(fc.cantidad) AS gramos
      FROM formulas f
      JOIN formula_componentes fc ON fc.formula_id = f.id
      JOIN productos mp ON mp.id = fc.materia_prima_id
      WHERE mp.nombre ILIKE 'ESC.%INSP%' AND COALESCE(fc.cantidad, 0) > 0
      GROUP BY f.id
    `),
  ]);

  // Gramos de esencia por fórmula y, de respaldo, por perfume + tamaño (primero la fórmula activa)
  const porFormula = new Map();
  const porTamano = new Map();
  for (const e of esencias) {
    const g = num(e.gramos);
    porFormula.set(Number(e.formula_id), g);
    const k = `${e.producto_id}|${claveMl(e.ml)}`;
    const previo = porTamano.get(k);
    if (!previo || (e.activo && !previo.activo)) porTamano.set(k, { g, activo: e.activo });
  }

  const vendidas = new Map(ventas.map((v) => [Number(v.producto_id), v]));
  const fragancias = [];
  for (const p of catalogo) {
    const v = vendidas.get(Number(p.id));
    if (!p.visible && !v) continue;
    const tamanos = new Map();
    let frascos = 0, gramos = 0, sinReceta = 0;
    for (const l of (v?.lineas || [])) {
      const ml = claveMl(l.ml);
      const cant = num(l.cantidad);
      const gU = porFormula.get(Number(l.formula_id)) ?? porTamano.get(`${p.id}|${ml}`)?.g;
      // Regalo (roll-on de la campaña): gastó esencia, pero no es un frasco vendido
      if (l.regalo && ml === '7') {
        if (gU != null) gramos += cant * gU;
        continue;
      }
      const t = tamanos.get(ml) || { ml, frascos: 0, gramos: 0 };
      t.frascos += cant;
      if (gU != null) { t.gramos += cant * gU; gramos += cant * gU; } else sinReceta += cant;
      tamanos.set(ml, t);
      frascos += cant;
    }
    fragancias.push({
      id: Number(p.id),
      nombre: p.nombre,
      nombre_mirra: p.nombre_mirra,
      visible: p.visible,
      frascos,
      gramos: Math.round(gramos * 10) / 10,
      pedidos: v ? Number(v.pedidos) : 0,
      sin_receta: sinReceta,
      por_tamano: [...tamanos.values()].map((t) => ({ ...t, gramos: Math.round(t.gramos * 10) / 10 })),
    });
  }
  return { fragancias };
}

module.exports = { rankingFragancias };
