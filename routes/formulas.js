const express = require('express');
const router = express.Router();
const { neon } = require('@neondatabase/serverless');
const sql = neon(process.env.DATABASE_URL);
const costoFrasco = require('../services/costoFrasco');
const { mlDe } = require('../services/descuentoMayor');
const crearTamanoMasivo = require('../services/crearTamanoMasivo');
const { requierePermiso } = require('../services/permisos');

function validarFormula(body, { sinCostos = false } = {}) {
  if (!body.producto_terminado_id || isNaN(Number(body.producto_terminado_id)))
    return 'ID de producto terminado requerido';
  if (!body.nombre || typeof body.nombre !== 'string') return 'Nombre de fórmula requerido';
  // Quien no ve costos no los manda (el servidor pone el de Costo por frasco o deja el que había)
  if (!sinCostos && (body.costo == null || isNaN(Number(body.costo))))
    return 'Costo de la fórmula requerido y debe ser numérico';
  if (body.precio_venta == null || isNaN(Number(body.precio_venta)))
    return 'Precio de venta de la fórmula requerido y debe ser numérico';
  if (!Array.isArray(body.componentes) || body.componentes.length === 0)
    return 'Componentes requeridos';
  for (const c of body.componentes) {
    if (!c.materia_prima_id || isNaN(Number(c.materia_prima_id)))
      return 'ID de materia prima requerido';
    if (!c.cantidad || isNaN(Number(c.cantidad))) return 'Cantidad requerida';
    if (!c.unidad || typeof c.unidad !== 'string') return 'Unidad requerida';
  }
  return null;
}

router.get('/', async (req, res) => {
  try {
    // Paginado: 12 items por página (query param: ?page=1)
    const page = Math.max(1, Number(req.query.page) || 1);
    const perPage = 12;
    const offset = (page - 1) * perPage;

    // Obtener total de fórmulas para metadatos
    const totalRes = await sql`SELECT COUNT(*)::int AS c FROM formulas`;
    const total = (totalRes && totalRes[0] && Number(totalRes[0].c)) || 0;

    // Traer la página solicitada con componentes agregados en una sola consulta
    const rows = await sql`
      SELECT f.*, COALESCE(json_agg(json_build_object(
        'id', fc.id,
        'formula_id', fc.formula_id,
        'materia_prima_id', fc.materia_prima_id,
        'cantidad', fc.cantidad,
        'unidad', fc.unidad
      ) ) FILTER (WHERE fc.id IS NOT NULL), '[]') AS componentes
      FROM formulas f
      LEFT JOIN formula_componentes fc ON fc.formula_id = f.id
      GROUP BY f.id
      ORDER BY f.producto_terminado_id, f.nombre
      LIMIT ${perPage} OFFSET ${offset}
    `;

    const formulas = rows.map((f) => {
      f.componentes = f.componentes || [];
      f.tamano = {
        id: f.id,
        nombre: f.nombre,
        cantidad: f.cantidad || null,
        unidad: f.unidad || null,
        costo: f.costo,
        precio_venta: f.precio_venta,
      };
      return f;
    });

    res.json({
      data: formulas,
      meta: {
        total,
        page,
        per_page: perPage,
        total_pages: Math.ceil(total / perPage),
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Buscar fórmulas por nombre
// GET /api/formulas/search?q=<texto>&page=<n>
router.get('/search', async (req, res) => {
  try {
    const q = (req.query.q || '').toString().trim();
    if (!q) return res.status(400).json({ error: 'q (texto de búsqueda) requerido' });

    const page = Math.max(1, Number(req.query.page) || 1);
    const perPage = 12;
    const offset = (page - 1) * perPage;

    // total matching
    const totalRes = await sql`SELECT COUNT(*)::int AS c FROM formulas WHERE nombre ILIKE ${'%' + q + '%'} `;
    const total = (totalRes && totalRes[0] && Number(totalRes[0].c)) || 0;

    const rows = await sql`
      SELECT f.*, COALESCE(json_agg(json_build_object(
        'id', fc.id,
        'formula_id', fc.formula_id,
        'materia_prima_id', fc.materia_prima_id,
        'cantidad', fc.cantidad,
        'unidad', fc.unidad
      ) ) FILTER (WHERE fc.id IS NOT NULL), '[]') AS componentes
      FROM formulas f
      LEFT JOIN formula_componentes fc ON fc.formula_id = f.id
      WHERE f.nombre ILIKE ${'%' + q + '%'}
      GROUP BY f.id
      ORDER BY f.producto_terminado_id, f.nombre
      LIMIT ${perPage} OFFSET ${offset}
    `;

    const formulas = rows.map((f) => {
      f.componentes = f.componentes || [];
      f.tamano = {
        id: f.id,
        nombre: f.nombre,
        cantidad: f.cantidad || null,
        unidad: f.unidad || null,
        costo: f.costo,
        precio_venta: f.precio_venta,
      };
      return f;
    });

    res.json({
      data: formulas,
      meta: {
        total,
        page,
        per_page: perPage,
        total_pages: Math.ceil(total / perPage),
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Precio por tamaño (Fórmulas → Actualizar Precios). El tamaño se lee del nombre ("30ml", "30 ml", "30 ML"),
// así que 30 no toca un 130. Incluye presentaciones desactivadas y de perfumes ocultos.
async function formulasPorTamano() {
  const rows = await sql`SELECT id, producto_terminado_id, nombre, precio_venta, activo FROM formulas ORDER BY nombre`;
  const porMl = new Map();
  for (const f of rows) {
    const ml = mlDe(f.nombre);
    if (ml == null) continue;
    if (!porMl.has(ml)) porMl.set(ml, []);
    porMl.get(ml).push(f);
  }
  return porMl;
}
function leerMl(v) {
  const ml = Number(String(v ?? '').replace(',', '.'));
  return Number.isFinite(ml) && ml > 0 ? ml : null;
}

// GET /api/formulas/por-tamano → [{ ml, presentaciones }]; con ?ml=30 → las presentaciones de ese tamaño
router.get('/por-tamano', async (req, res) => {
  try {
    const porMl = await formulasPorTamano();
    if (req.query.ml === undefined) {
      const tamanos = [...porMl.entries()].map(([ml, l]) => ({ ml, presentaciones: l.length })).sort((a, b) => a.ml - b.ml);
      return res.json({ tamanos });
    }
    const ml = leerMl(req.query.ml);
    if (ml == null) return res.status(400).json({ error: 'Tamaño inválido' });
    res.json({ ml, data: porMl.get(ml) || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/formulas/por-tamano/activo  Body: { ml: 100, activo: false }
// Inactivar un tamaño lo quita de la tienda en todos los perfumes.
router.patch('/por-tamano/activo', async (req, res) => {
  try {
    const ml = leerMl(req.body?.ml);
    const activo = req.body?.activo;
    if (ml == null) return res.status(400).json({ error: 'Tamaño inválido' });
    if (typeof activo !== 'boolean') return res.status(400).json({ error: 'activo requerido y debe ser boolean' });
    const ids = ((await formulasPorTamano()).get(ml) || []).map((f) => f.id);
    if (!ids.length) return res.json({ success: true, ml, activo, updated_count: 0 });
    const updated = await sql`UPDATE formulas SET activo = ${activo} WHERE id = ANY(${ids}::int[]) RETURNING id`;
    res.json({ success: true, ml, activo, updated_count: updated.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Crear tamaño en masa (p. ej. llega el 10 ml): receta de Contabilidad → Costo por frasco, fórmulas inactivas.
// GET  /api/formulas/por-tamano/crear                 → tamaños de Costo por frasco y cuántos perfumes no los tienen
// GET  /api/formulas/por-tamano/crear?ml=10           → resumen (no escribe nada)
// POST /api/formulas/por-tamano/crear  { ml, precio_venta, incluir_ocultos, producto_ids } → crea las de los perfumes marcados
// (sin ocultos por defecto; ?ocultos=1 en el resumen para incluirlos)
router.get('/por-tamano/crear', requierePermiso('formulas'), async (req, res) => {
  try {
    if (req.query.ml === undefined) return res.json(await crearTamanoMasivo.tamanosParaCrear(sql));
    res.json(await crearTamanoMasivo.vistaPrevia(sql, req.query.ml, { incluirOcultos: req.query.ocultos === '1' }));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});
router.post('/por-tamano/crear', requierePermiso('formulas'), async (req, res) => {
  try {
    const r = await crearTamanoMasivo.crear(sql, req.body?.ml, req.body?.precio_venta, { incluirOcultos: req.body?.incluir_ocultos === true, productoIds: req.body?.producto_ids });
    console.log(`[formulas] crear tamaño en masa ${r.ml} ml: ${r.creadas} creadas, ${r.saltados.length} saltadas (usuario ${req.user?.id})`);
    res.json({ success: true, ...r });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Crear todos los tamaños de un perfume (también uno nuevo sin fórmulas).
// GET  /api/formulas/por-perfume/crear → perfumes, esencias y tamaños con precio sugerido
// POST /api/formulas/por-perfume/crear { producto_id, esencia_id, tamanos: [{ ml, precio_venta }], activar }
router.get('/por-perfume/crear', requierePermiso('formulas'), async (req, res) => {
  try {
    res.json(await crearTamanoMasivo.datosPerfume(sql));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});
router.post('/por-perfume/crear', requierePermiso('formulas'), async (req, res) => {
  try {
    res.status(201).json({ success: true, ...(await crearTamanoMasivo.crearDePerfume(sql, req.body)) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// PATCH /api/formulas/por-tamano  Body: { ml: 30, precio_venta: 8 }
router.patch('/por-tamano', async (req, res) => {
  try {
    const ml = leerMl(req.body?.ml);
    const precio = Number(req.body?.precio_venta);
    if (ml == null) return res.status(400).json({ error: 'Tamaño inválido' });
    if (!Number.isFinite(precio) || precio <= 0) return res.status(400).json({ error: 'Escribe un precio mayor que 0' });
    const ids = ((await formulasPorTamano()).get(ml) || []).map((f) => f.id);
    if (!ids.length) return res.json({ success: true, ml, precio_venta: precio, updated_count: 0 });
    const updated = await sql`UPDATE formulas SET precio_venta = ${precio} WHERE id = ANY(${ids}::int[]) RETURNING id`;
    res.json({ success: true, ml, precio_venta: precio, updated_count: updated.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// NUEVOS METODOS PARA ACTUALIZAR PRECIOS

// GET /api/formulas/by-like?q=30ml
router.get('/by-like', async (req, res) => {
  try {
    const q = (req.query.q || '').toString().trim();
    if (!q) return res.status(400).json({ error: 'q requerido' });

    const rows = await sql`
      SELECT f.*
      FROM formulas f
      WHERE f.nombre ILIKE ${'%' + q + '%'}
      ORDER BY f.producto_terminado_id, f.nombre
    `;

    res.json({
      data: rows,
      meta: { total: rows.length, q },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/formulas/by-like/set-active
// Body: { "q": "30ml", "activo": true|false }
router.patch('/by-like/set-active', async (req, res) => {
  const q = (req.body?.q || '').toString().trim();
  const activo = req.body?.activo;

  if (!q) return res.status(400).json({ error: 'q requerido' });
  if (activo == null || typeof activo !== 'boolean') {
    return res.status(400).json({ error: 'activo requerido y debe ser boolean' });
  }

  try {
    await sql`BEGIN`;

    const updated = await sql`
      UPDATE formulas
      SET activo = ${activo}
      WHERE nombre ILIKE ${'%' + q + '%'}
      RETURNING id, producto_terminado_id, nombre, activo
    `;

    await sql`COMMIT`;

    return res.json({
      success: true,
      q,
      activo,
      updated_count: updated.length,
      updated,
    });
  } catch (err) {
    try { await sql`ROLLBACK`; } catch (e) { }
    return res.status(500).json({ error: err.message });
  }
});

// PATCH /api/formulas/by-like
// Body: { "q": "ml", "precio_venta": 25.00 }
router.patch('/by-like', async (req, res) => {
  const q = (req.body?.q || '').toString().trim();
  const precioVenta = req.body?.precio_venta;

  if (!q) return res.status(400).json({ error: 'q requerido' });
  if (precioVenta == null || isNaN(Number(precioVenta))) {
    return res.status(400).json({ error: 'precio_venta requerido y debe ser numérico' });
  }

  try {
    await sql`BEGIN`;

    const updated = await sql`
      UPDATE formulas
      SET precio_venta = ${Number(precioVenta)}
      WHERE nombre ILIKE ${'%' + q + '%'}
      RETURNING id, producto_terminado_id, nombre, precio_venta
    `;

    await sql`COMMIT`;

    return res.json({
      success: true,
      q,
      precio_venta: Number(precioVenta),
      updated_count: updated.length,
      updated,
    });
  } catch (err) {
    try { await sql`ROLLBACK`; } catch (e) { }
    return res.status(500).json({ error: err.message });
  }
});

router.post('/', async (req, res) => {
  const error = validarFormula(req.body, { sinCostos: req.sinCostos });
  if (error) return res.status(400).json({ error });
  try {
    // Asegurar columna nombre en DB si por alguna razón la migración no se ejecutó
    try {
      await sql`ALTER TABLE formulas ADD COLUMN nombre VARCHAR(200);`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE formulas ADD COLUMN costo NUMERIC;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE formulas ADD COLUMN precio_venta NUMERIC;`;
    } catch (e) { }
    const { producto_terminado_id, componentes, nombre } = req.body;
    const { precio_venta } = req.body;
    // Si el tamaño está en Contabilidad → Costo por frasco, manda ese costo (no el que calcula la pantalla)
    const costo = (await costoFrasco.costoPara(sql, nombre)) ?? req.body.costo ?? 0;
    // `tamano_id` es legacy y ya no se utiliza: las presentaciones se modelan como filas en `formulas`.
    const formula = await sql`
      INSERT INTO formulas (producto_terminado_id, nombre, costo, precio_venta)
      VALUES (${producto_terminado_id}, ${nombre}, ${costo}, ${precio_venta}) RETURNING *
    `;
    for (const c of componentes) {
      await sql`
        INSERT INTO formula_componentes (formula_id, materia_prima_id, cantidad, unidad)
        VALUES (${formula[0].id}, ${c.materia_prima_id}, ${c.cantidad}, ${c.unidad})
      `;
    }
    formula[0].componentes =
      await sql`SELECT * FROM formula_componentes WHERE formula_id = ${formula[0].id}`;
    res.status(201).json(formula[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Actualizar una fórmula completa (producto_terminado_id y sus componentes)
// PUT /api/formulas/:id
router.put('/:id', async (req, res) => {
  const formulaId = Number(req.params.id);
  if (isNaN(formulaId)) return res.status(400).json({ error: 'ID inválido' });
  const error = validarFormula(req.body, { sinCostos: req.sinCostos });
  if (error) return res.status(400).json({ error });
  try {
    // Asegurar columna nombre en DB si por alguna razón la migración no se ejecutó
    try {
      await sql`ALTER TABLE formulas ADD COLUMN nombre VARCHAR(200);`;
    } catch (e) { }
    const { producto_terminado_id, componentes, nombre } = req.body;
    const { precio_venta } = req.body;
    // Si el tamaño está en Contabilidad → Costo por frasco, manda ese costo (no el que calcula la pantalla)
    // Sin costo enviado (usuario que no ve costos) se deja el que ya tenía
    const costo = (await costoFrasco.costoPara(sql, nombre)) ?? req.body.costo ?? null;
    const activo = req.body.activo !== undefined ? Boolean(req.body.activo) : undefined;
    await sql`BEGIN`;
    // Verificar que la fórmula exista
    const f = await sql`SELECT * FROM formulas WHERE id = ${formulaId} FOR NO KEY UPDATE`;
    if (!f || f.length === 0) {
      await sql`ROLLBACK`;
      return res.status(404).json({ error: 'Fórmula no encontrada' });
    }
    // Actualizar fórmula
    if (activo !== undefined) {
      await sql`UPDATE formulas SET producto_terminado_id = ${producto_terminado_id}, nombre = ${nombre}, costo = COALESCE(${costo}, costo), precio_venta = ${precio_venta}, activo = ${activo} WHERE id = ${formulaId}`;
    } else {
      await sql`UPDATE formulas SET producto_terminado_id = ${producto_terminado_id}, nombre = ${nombre}, costo = COALESCE(${costo}, costo), precio_venta = ${precio_venta} WHERE id = ${formulaId}`;
    }
    // Reemplazar componentes: eliminar existentes e insertar nuevos
    await sql`DELETE FROM formula_componentes WHERE formula_id = ${formulaId}`;
    for (const c of componentes) {
      await sql`INSERT INTO formula_componentes (formula_id, materia_prima_id, cantidad, unidad) VALUES (${formulaId}, ${c.materia_prima_id}, ${c.cantidad}, ${c.unidad})`;
    }
    await sql`COMMIT`;
    const updated = await sql`SELECT * FROM formulas WHERE id = ${formulaId}`;
    updated[0].componentes =
      await sql`SELECT * FROM formula_componentes WHERE formula_id = ${formulaId}`;
    // Adjuntar información de la propia fórmula como 'tamano' (compatibilidad)
    updated[0].tamano = {
      id: updated[0].id,
      nombre: updated[0].nombre,
      cantidad: updated[0].cantidad || null,
      unidad: updated[0].unidad || null,
      costo: updated[0].costo,
      precio_venta: updated[0].precio_venta,
    };
    res.json(updated[0]);
  } catch (err) {
    try {
      await sql`ROLLBACK`;
    } catch (e) { }
    res.status(500).json({ error: err.message });
  }
});

// Eliminar una fórmula
// DELETE /api/formulas/:id
router.delete('/:id', async (req, res) => {
  const formulaId = Number(req.params.id);
  if (isNaN(formulaId)) return res.status(400).json({ error: 'ID inválido' });
  try {
    // Verificar que no existan ordenes de producción asociadas
    const ops =
      await sql`SELECT COUNT(*)::int AS c FROM ordenes_produccion WHERE formula_id = ${formulaId}`;
    if (ops && ops[0] && Number(ops[0].c) > 0)
      return res.status(400).json({
        error: 'No se puede eliminar la fórmula: existen órdenes de producción asociadas',
      });
    await sql`BEGIN`;
    await sql`DELETE FROM formula_componentes WHERE formula_id = ${formulaId}`;
    const deleted = await sql`DELETE FROM formulas WHERE id = ${formulaId} RETURNING *`;
    await sql`COMMIT`;
    if (!deleted || deleted.length === 0)
      return res.status(404).json({ error: 'Fórmula no encontrada' });
    res.json({ eliminado: true, formula: deleted[0] });
  } catch (err) {
    try {
      await sql`ROLLBACK`;
    } catch (e) { }
    res.status(500).json({ error: err.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const rows = await sql`
      SELECT f.*, COALESCE(json_agg(json_build_object(
        'id', fc.id,
        'formula_id', fc.formula_id,
        'materia_prima_id', fc.materia_prima_id,
        'cantidad', fc.cantidad,
        'unidad', fc.unidad
      ) ) FILTER (WHERE fc.id IS NOT NULL), '[]') AS componentes
      FROM formulas f
      LEFT JOIN formula_componentes fc ON fc.formula_id = f.id
      WHERE f.id = ${req.params.id}
      GROUP BY f.id
    `;
    if (!rows || rows.length === 0) return res.status(404).json({ error: 'No encontrado' });
    const formula = rows[0];
    formula.componentes = formula.componentes || [];
    formula.tamano = {
      id: formula.id,
      nombre: formula.nombre,
      cantidad: formula.cantidad || null,
      unidad: formula.unidad || null,
      costo: formula.costo,
      precio_venta: formula.precio_venta,
    };
    res.json(formula);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// "Producir desde fórmula" (POST /:id/produccion) se quitó el 2026-12-05: producía sin pedido,
// descontaba esencia y sumaba perfumes preparados que ningún pedido puede usar. Se produce desde el pedido.

module.exports = router;
