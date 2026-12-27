// Panel de contabilidad: gastos del negocio y resultado del mes.
// Tablas propias (contab_*); no toca pedidos, pagos ni inventario.
//
// - Ventas y costo de lo vendido salen solos (mismos criterios que "Cómo vamos": completados con pago,
//   sin regalías ni delivery; costo guardado al vender o, si falta, el de la fórmula).
// - La contabilidad sigue el DINERO (lo que entra y sale del banco), no el inventario
//   (decisión del dueño 2026-12-07): "Te quedó" = ventas cobradas + otros ingresos − gastos pagados.
// - El costo de lo vendido NO resta (la esencia ya restó al comprar la mercancía): se muestra como dato
//   (margen por frasco) y se usa para el punto de equilibrio.
// - Regalías (su costo) y comisiones ganadas por influencers NO restan: son solo datos. Las comisiones
//   restan cuando se pagan: se toman solas de los pagos registrados en Marketing → Cupones
//   (influencer_comision_pagos, mes de su fecha_pago; decisión del dueño 2026-12-09). No anotarlas en Otros.
// - Comisión de Bancamiga (1,5 % de cada pago móvil que entra, desde 2026-12-01): resta sola. Ver services/comisionBanco.js.
// - Gastos mensuales: una lista fija (plantilla) que se copia cada mes en "pendiente".
// - Gastos del día a día (envíos MRW / Zoom, papelería, agua, otros): los anota la tienda uno por uno.
// - Delivery a clientes: lo paga el cliente como recargo del pedido y sale igual hacia el domiciliario. Se anota en el
//   día a día para ver cuánto salió, pero NO resta (decisión del dueño 2026-12-12). Los demás recargos de los pedidos
//   (bolsa de regalo, etc.) sí suman: ver services/recargosPedido.js.
// - Mercancía (esencias, frascos, bolsas...): es gasto y resta el mes en que se paga.
// - Sueldos semanales: la semana va de lunes a domingo y cuenta en el mes que tiene más días de ella
//   (el mes de su jueves), aunque se pague después.
// - Todo se lleva en $: Bs se pasa con la tasa BCV activa.
// - USDT en gastos y sueldos (decisión del dueño 2026-12-26): se escribe a cuántos Bs se compró cada USDT (tasa_compra)
//   y cuestan USDT × tasa_compra ÷ tasa BCV. Sin tasa_compra (los pagó un cliente, o gastos viejos) = $ 1:1.
//   Otros ingresos, pagos de pedidos y Costo por frasco siguen 1:1.

const { asegurarPorCobrar } = require('./porCobrar');
const { RECOMPRA_CTES, ESTADOS_COMPLETADOS } = require('./clientesFrecuentes');
const { datosPeriodo, LINEAS_CTE } = require('./reporteComparativo');
const { recargosDelPeriodo } = require('./recargosPedido');
const { comisionBanco } = require('./comisionBanco');

const ZONA = 'America/Caracas';
const MONEDAS = ['USD', 'BS', 'USDT'];
const CUENTAS = [
  { id: 'bancamiga', nombre: 'Bancamiga', moneda: 'BS' },
  { id: 'provincial', nombre: 'Provincial', moneda: 'BS' },
  { id: 'efectivo_bs', nombre: 'Efectivo Bs', moneda: 'BS' },
  { id: 'zelle', nombre: 'Zelle', moneda: 'USD' },
  { id: 'efectivo_usd', nombre: 'Efectivo $', moneda: 'USD' },
  { id: 'binance', nombre: 'Binance', moneda: 'USDT' },
];
// Clases de gasto: mensual (de la lista), dia (día a día de la tienda), compra (mercancía), otro (otro gasto).
const CLASES = ['mensual', 'dia', 'compra', 'otro'];
const CATEGORIAS_DIA = [
  { id: 'mrw', nombre: 'Envíos (MRW / Zoom)' }, // id 'mrw' se queda: ya hay gastos guardados así
  { id: 'delivery', nombre: 'Delivery a clientes', no_resta: true },
  { id: 'papeleria', nombre: 'Papelería' },
  { id: 'agua', nombre: 'Agua' },
  { id: 'otros', nombre: 'Otros' },
];
// Tipos de la lista mensual: fijo (mismo monto), variable (cambia cada mes) y préstamo (abono, va aparte).
const TIPOS_MENSUAL = ['fijo', 'variable', 'prestamo'];

const num = (v) => Number(v || 0);
const dinero = (v) => Math.round((num(v) + Number.EPSILON) * 100) / 100;

// ---------------------------------------------------------------------------
// Fechas
// ---------------------------------------------------------------------------
function hoy() {
  return new Date().toLocaleDateString('en-CA', { timeZone: ZONA });
}
function mesActual() {
  return hoy().slice(0, 7);
}
function esMes(m) {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(m || ''));
}
function esFecha(f) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(f || '')) && !Number.isNaN(Date.parse(`${f}T00:00:00Z`));
}
function aDate(f) {
  return new Date(`${f}T00:00:00Z`);
}
function aTexto(d) {
  return d.toISOString().slice(0, 10);
}
function sumarDias(f, n) {
  const d = aDate(f);
  d.setUTCDate(d.getUTCDate() + n);
  return aTexto(d);
}
/** Primer y último día de un mes 'AAAA-MM'. */
function limitesMes(mes) {
  const [y, m] = mes.split('-').map(Number);
  const fin = new Date(Date.UTC(y, m, 0));
  return { inicio: `${mes}-01`, fin: aTexto(fin) };
}
function mesAnterior(mes) {
  const [y, m] = mes.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}
/** Lunes de la semana de una fecha. */
function lunesDe(f) {
  const d = aDate(f);
  const dia = (d.getUTCDay() + 6) % 7; // lunes = 0
  d.setUTCDate(d.getUTCDate() - dia);
  return aTexto(d);
}
/** Mes al que pertenece una semana: el que tiene más días de ella (el de su jueves). */
function mesDeSemana(lunes) {
  return sumarDias(lunes, 3).slice(0, 7);
}
/** Lunes de todas las semanas que cuentan en el mes. */
function semanasDelMes(mes) {
  const { inicio } = limitesMes(mes);
  let lunes = lunesDe(inicio);
  const semanas = [];
  for (let i = 0; i < 7; i += 1) {
    if (mesDeSemana(lunes) === mes) semanas.push(lunes);
    else if (mesDeSemana(lunes) > mes) break;
    lunes = sumarDias(lunes, 7);
  }
  return semanas;
}

// ---------------------------------------------------------------------------
// Moneda
// ---------------------------------------------------------------------------
async function tasaActiva(sql) {
  const rows = await sql`SELECT monto FROM tasas_cambio WHERE activo = TRUE ORDER BY id DESC LIMIT 1`;
  return rows.length ? num(rows[0].monto) : 0;
}
/** Pasa un monto a $: Bs con la tasa BCV; USDT con lo que costaron en Bs (tasaCompra) o, sin ella, 1:1. */
function aDolares(monto, moneda, tasa, tasaCompra = null) {
  if (moneda === 'USDT' && num(tasaCompra) > 0 && num(tasa) > 0) return dinero((num(monto) * num(tasaCompra)) / num(tasa));
  if (moneda === 'BS') return tasa > 0 ? dinero(num(monto) / tasa) : 0;
  return dinero(monto);
}

/** Última tasa a la que se compraron USDT (Bs por USDT), para proponerla en el formulario. */
async function ultimaTasaUsdt(sql) {
  const rows = await sql`SELECT tasa_compra FROM (
      SELECT tasa_compra, creado_en FROM contab_gastos WHERE tasa_compra > 0 AND borrado_en IS NULL
      UNION ALL SELECT tasa_compra, creado_en FROM contab_sueldos WHERE tasa_compra > 0
    ) t ORDER BY creado_en DESC LIMIT 1`;
  return rows.length ? num(rows[0].tasa_compra) : null;
}

// ---------------------------------------------------------------------------
// Tablas
// ---------------------------------------------------------------------------
let asegurando;
function asegurarContabilidad(sql) {
  if (!asegurando) {
    asegurando = (async () => {
      await sql`CREATE TABLE IF NOT EXISTS contab_gastos_mensuales (
        id SERIAL PRIMARY KEY,
        nombre TEXT NOT NULL,
        tipo TEXT NOT NULL DEFAULT 'fijo',
        monto NUMERIC(14,2) NOT NULL DEFAULT 0,
        moneda TEXT NOT NULL DEFAULT 'USD',
        cuenta TEXT,
        activo BOOLEAN NOT NULL DEFAULT TRUE,
        orden INTEGER NOT NULL DEFAULT 0,
        desde_mes TEXT NOT NULL,
        creado_en TIMESTAMPTZ DEFAULT NOW(),
        actualizado_en TIMESTAMPTZ DEFAULT NOW()
      )`;
      // grupo = cómo se agrupa en pantalla (Alquiler, Servicios, Impuestos y tasas…); dia_pago = día en que se suele pagar
      await sql`ALTER TABLE contab_gastos_mensuales ADD COLUMN IF NOT EXISTS grupo TEXT`;
      await sql`ALTER TABLE contab_gastos_mensuales ADD COLUMN IF NOT EXISTS dia_pago INTEGER`;
      await sql`CREATE TABLE IF NOT EXISTS contab_gastos (
        id SERIAL PRIMARY KEY,
        mes TEXT NOT NULL,
        fecha DATE,
        clase TEXT NOT NULL,
        categoria TEXT,
        mensual_id INTEGER REFERENCES contab_gastos_mensuales(id) ON DELETE SET NULL,
        descripcion TEXT,
        estado TEXT NOT NULL DEFAULT 'pagado',
        monto NUMERIC(14,2) NOT NULL DEFAULT 0,
        moneda TEXT NOT NULL DEFAULT 'USD',
        tasa NUMERIC(14,4),
        monto_usd NUMERIC(14,2) NOT NULL DEFAULT 0,
        cuenta TEXT,
        guia TEXT,
        foto_key TEXT,
        nota TEXT,
        creado_por INTEGER,
        creado_en TIMESTAMPTZ DEFAULT NOW(),
        actualizado_por INTEGER,
        actualizado_en TIMESTAMPTZ DEFAULT NOW()
      )`;
      // Borrar un gasto no lo elimina: queda guardado (oculto) con quién y cuándo, y el Admin lo puede recuperar.
      // Va después de crear la tabla: en una base nueva (producción) la tabla aún no existe.
      await sql`ALTER TABLE contab_gastos ADD COLUMN IF NOT EXISTS borrado_en TIMESTAMPTZ`;
      await sql`ALTER TABLE contab_gastos ADD COLUMN IF NOT EXISTS borrado_por INTEGER`;
      // Bs que costó cada USDT (solo moneda USDT); con ella, "tasa" es la BCV usada
      await sql`ALTER TABLE contab_gastos ADD COLUMN IF NOT EXISTS tasa_compra NUMERIC(14,4)`;
      await sql`CREATE UNIQUE INDEX IF NOT EXISTS contab_gastos_mes_mensual_uq
        ON contab_gastos (mes, mensual_id) WHERE mensual_id IS NOT NULL`;
      await sql`CREATE INDEX IF NOT EXISTS contab_gastos_mes_idx ON contab_gastos (mes, clase)`;
      await sql`CREATE TABLE IF NOT EXISTS contab_empleados (
        id SERIAL PRIMARY KEY,
        nombre TEXT NOT NULL,
        sueldo_semanal NUMERIC(14,2) NOT NULL DEFAULT 0,
        cuenta TEXT,
        activo BOOLEAN NOT NULL DEFAULT TRUE,
        desde DATE,
        creado_en TIMESTAMPTZ DEFAULT NOW()
      )`;
      await sql`CREATE TABLE IF NOT EXISTS contab_sueldos (
        id SERIAL PRIMARY KEY,
        empleado_id INTEGER NOT NULL REFERENCES contab_empleados(id) ON DELETE CASCADE,
        semana_inicio DATE NOT NULL,
        mes TEXT NOT NULL,
        monto_usd NUMERIC(14,2) NOT NULL DEFAULT 0,
        tasa NUMERIC(14,4),
        monto_bs NUMERIC(14,2),
        cuenta TEXT,
        fecha_pago DATE,
        foto_key TEXT,
        nota TEXT,
        creado_por INTEGER,
        creado_en TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (empleado_id, semana_inicio)
      )`;
      // Sueldo pagado en USDT: cuántos USDT y a cuántos Bs se compraron
      await sql`ALTER TABLE contab_sueldos ADD COLUMN IF NOT EXISTS monto_usdt NUMERIC(14,2)`;
      await sql`ALTER TABLE contab_sueldos ADD COLUMN IF NOT EXISTS tasa_compra NUMERIC(14,4)`;
      await sql`CREATE TABLE IF NOT EXISTS contab_ingresos (
        id SERIAL PRIMARY KEY,
        mes TEXT NOT NULL,
        fecha DATE NOT NULL,
        concepto TEXT NOT NULL,
        monto NUMERIC(14,2) NOT NULL DEFAULT 0,
        moneda TEXT NOT NULL DEFAULT 'USD',
        tasa NUMERIC(14,4),
        monto_usd NUMERIC(14,2) NOT NULL DEFAULT 0,
        cuenta TEXT,
        nota TEXT,
        creado_por INTEGER,
        creado_en TIMESTAMPTZ DEFAULT NOW()
      )`;
      // Recargos de pedidos que el Admin corrigió a mano: es delivery (no suma) o no (suma)
      await sql`CREATE TABLE IF NOT EXISTS contab_recargos (
        ajuste_id INTEGER PRIMARY KEY,
        delivery BOOLEAN NOT NULL,
        usuario_id INTEGER,
        actualizado_en TIMESTAMPTZ DEFAULT NOW()
      )`;
      await sql`CREATE TABLE IF NOT EXISTS contab_meses (
        mes TEXT PRIMARY KEY,
        cerrado BOOLEAN NOT NULL DEFAULT FALSE,
        cerrado_en TIMESTAMPTZ,
        cerrado_por INTEGER,
        resumen JSONB
      )`;
      await sql`CREATE TABLE IF NOT EXISTS contab_config (
        clave TEXT PRIMARY KEY,
        valor JSONB NOT NULL,
        actualizado_en TIMESTAMPTZ DEFAULT NOW()
      )`;
    })().catch((error) => {
      asegurando = undefined;
      throw error;
    });
  }
  return asegurando;
}

// ---------------------------------------------------------------------------
// Configuración (préstamo)
// ---------------------------------------------------------------------------
const CONFIG_INICIAL = { prestamo_total: 0, prestamo_cuota: 0, prestamo_nombre: 'Préstamo' };
async function leerConfig(sql) {
  const rows = await sql`SELECT clave, valor FROM contab_config`;
  const cfg = { ...CONFIG_INICIAL };
  for (const r of rows) cfg[r.clave] = r.valor;
  return cfg;
}

// ---------------------------------------------------------------------------
// Meses
// ---------------------------------------------------------------------------
async function mesCerrado(sql, mes) {
  const rows = await sql`SELECT cerrado FROM contab_meses WHERE mes = ${mes}`;
  return !!(rows[0] && rows[0].cerrado);
}

/**
 * Copia la lista de gastos mensuales al mes, en "pendiente". Solo meses abiertos y no futuros,
 * y solo los gastos que ya existían en ese mes (desde_mes). No repite los que ya están.
 */
async function copiarMensuales(sql, mes) {
  if (mes > mesActual()) return;
  if (await mesCerrado(sql, mes)) return;
  const tasa = await tasaActiva(sql);
  await sql.query(`
    INSERT INTO contab_gastos (mes, clase, mensual_id, descripcion, estado, monto, moneda, tasa, monto_usd, cuenta, categoria)
    SELECT $1, 'mensual', m.id, m.nombre, 'pendiente', m.monto, m.moneda,
      CASE WHEN m.moneda = 'BS' THEN NULLIF($2::numeric, 0) END,
      CASE WHEN m.moneda = 'BS' THEN CASE WHEN $2::numeric > 0 THEN ROUND(m.monto / $2::numeric, 2) ELSE 0 END ELSE m.monto END,
      m.cuenta, m.tipo
    FROM contab_gastos_mensuales m
    WHERE m.activo = TRUE AND m.desde_mes <= $1
    ON CONFLICT (mes, mensual_id) WHERE mensual_id IS NOT NULL DO NOTHING
  `, [mes, tasa]);
}

// ---------------------------------------------------------------------------
// Datos que salen solos del sistema
// ---------------------------------------------------------------------------
async function ventasDelMes(sql, mes) {
  const { inicio, fin } = limitesMes(mes);
  const dp = await datosPeriodo(sql, inicio, fin);
  const extra = await sql.query(`
    WITH ${RECOMPRA_CTES},
    ${LINEAS_CTE}
    SELECT
      (SELECT COALESCE(SUM(cantidad), 0) FROM lineas_netas WHERE costo_u = 0) AS frascos_sin_costo,
      (SELECT COALESCE(SUM(cantidad * costo_u), 0) FROM lineas_netas WHERE costo_u > 0) AS costo,
      (SELECT COALESCE(json_agg(x ORDER BY x.unidades DESC), '[]'::json) FROM (
         SELECT MAX(producto) AS producto, nombre_pres AS presentacion, SUM(cantidad) AS unidades
         FROM lineas_netas WHERE costo_u = 0 GROUP BY producto_id, nombre_pres
      ) x) AS sin_costo,
      (SELECT COALESCE(json_agg(x ORDER BY x.dia), '[]'::json) FROM (
         SELECT TO_CHAR(fecha::date, 'YYYY-MM-DD') AS dia, SUM(monto) AS ventas
         FROM en_periodo GROUP BY 1
      ) x) AS por_dia
  `, [ESTADOS_COMPLETADOS, inicio, fin]);
  const r = extra[0] || {};
  return {
    ventas: dp.resumen.ventas,
    pedidos: dp.resumen.pedidos,
    unidades: dp.resumen.unidades,
    costo: dinero(r.costo),
    frascos_sin_costo: num(r.frascos_sin_costo),
    sin_costo: (r.sin_costo || []).map((x) => ({ ...x, unidades: num(x.unidades) })),
    por_dia: (r.por_dia || []).map((x) => ({ dia: x.dia, ventas: dinero(x.ventas) })),
  };
}

/** Costo de las regalías (completados sin pago y no marcados "por cobrar") del mes. */
async function regaliasDelMes(sql, mes) {
  const { inicio, fin } = limitesMes(mes);
  await asegurarPorCobrar(sql);
  const rows = await sql.query(`
    SELECT COUNT(DISTINCT pv.id)::int AS pedidos,
      COALESCE(SUM(COALESCE(pvp.cantidad, 0)), 0) AS unidades,
      COALESCE(SUM(COALESCE(pvp.cantidad, 0) * COALESCE(NULLIF(pvp.costo_unitario, 0), NULLIF(f.costo, 0), 0)), 0) AS costo
    FROM pedidos_venta pv
    JOIN pedido_venta_productos pvp ON pvp.pedido_venta_id = pv.id
    LEFT JOIN formulas f ON f.id = pvp.formula_id
    WHERE LOWER(TRIM(COALESCE(pv.estado, ''))) = ANY($1)
      AND NOT EXISTS (SELECT 1 FROM pagos pg WHERE pg.pedido_venta_id = pv.id AND COALESCE(pg.monto, 0) > 0)
      AND NOT COALESCE(pv.por_cobrar, FALSE)
      AND COALESCE(pv.completado_en, pv.fecha) >= $2::date
      AND COALESCE(pv.completado_en, pv.fecha) < $3::date + INTERVAL '1 day'
  `, [ESTADOS_COMPLETADOS, inicio, fin]);
  const r = rows[0] || {};
  return { pedidos: num(r.pedidos), unidades: num(r.unidades), costo: dinero(r.costo) };
}

/** Comisiones de influencers ganadas en el mes (pedidos pagados en el mes, sin cancelados). */
async function comisionesDelMes(sql, mes) {
  const { inicio, fin } = limitesMes(mes);
  try {
    const rows = await sql.query(`
      SELECT COUNT(*)::int AS pedidos, COALESCE(SUM(cu.comision_monto), 0) AS monto
      FROM cupon_usos cu
      JOIN pedidos_venta pv ON pv.id = cu.pedido_venta_id
      WHERE cu.pedido_pagado_en IS NOT NULL
        AND (cu.pedido_pagado_en AT TIME ZONE '${ZONA}')::date BETWEEN $1::date AND $2::date
        AND LOWER(COALESCE(pv.estado, '')) NOT IN ('cancelado', 'cancelada', 'anulado')
    `, [inicio, fin]);
    return { pedidos: num(rows[0]?.pedidos), monto: dinero(rows[0]?.monto) };
  } catch (error) {
    // Base sin cupones de influencers todavía
    return { pedidos: 0, monto: 0 };
  }
}

/** Pagos de comisiones a influencers hechos en el mes (Marketing → Cupones). Restan como gasto. */
async function comisionesPagadasDelMes(sql, mes) {
  const { inicio, fin } = limitesMes(mes);
  try {
    const rows = await sql.query(`
      SELECT p.id, col.nombre AS colaborador, p.monto, p.referencia,
        TO_CHAR(p.fecha_pago AT TIME ZONE '${ZONA}', 'YYYY-MM-DD') AS fecha,
        TO_CHAR(p.fecha_desde, 'YYYY-MM-DD') AS desde, TO_CHAR(p.fecha_hasta, 'YYYY-MM-DD') AS hasta
      FROM influencer_comision_pagos p
      LEFT JOIN colaboradores col ON col.id = p.colaborador_id
      WHERE (p.fecha_pago AT TIME ZONE '${ZONA}')::date BETWEEN $1::date AND $2::date
      ORDER BY p.fecha_pago DESC, p.id DESC
    `, [inicio, fin]);
    const pagos = rows.map((r) => ({ ...r, monto: dinero(r.monto) }));
    return { total: dinero(pagos.reduce((s, x) => s + x.monto, 0)), pagos };
  } catch (error) {
    // Base sin pagos a influencers todavía
    return { total: 0, pagos: [] };
  }
}

// ---------------------------------------------------------------------------
// Listas del mes
// ---------------------------------------------------------------------------
const COLUMNAS_GASTO = `g.id, g.mes, TO_CHAR(g.fecha, 'YYYY-MM-DD') AS fecha, g.clase, g.categoria, g.mensual_id,
  g.descripcion, g.estado, g.monto, g.moneda, g.tasa, g.tasa_compra, g.monto_usd, g.cuenta, g.guia, g.foto_key, g.nota,
  g.creado_por, u.nombre AS creado_por_nombre, g.creado_en, g.actualizado_en,
  TO_CHAR(g.creado_en AT TIME ZONE '${ZONA}', 'YYYY-MM-DD') AS creado_dia`;

function limpiarGasto(r) {
  return {
    ...r,
    monto: num(r.monto),
    tasa: r.tasa == null ? null : num(r.tasa),
    tasa_compra: r.tasa_compra == null ? null : num(r.tasa_compra),
    monto_usd: num(r.monto_usd),
  };
}

async function gastosDelMes(sql, mes, clases) {
  // De los mensuales también: su grupo, día de pago, monto previsto de la lista y lo pagado el mes pasado
  const rows = await sql.query(`
    SELECT ${COLUMNAS_GASTO}, m.orden, m.grupo, m.dia_pago, m.monto AS previsto, m.moneda AS previsto_moneda,
      (SELECT p.monto_usd FROM contab_gastos p
        WHERE p.mensual_id = g.mensual_id AND p.mes = $3 AND p.estado = 'pagado' AND p.borrado_en IS NULL LIMIT 1) AS mes_pasado_usd
    FROM contab_gastos g
    LEFT JOIN usuarios u ON u.id = g.creado_por
    LEFT JOIN contab_gastos_mensuales m ON m.id = g.mensual_id
    WHERE g.mes = $1 AND g.clase = ANY($2) AND g.borrado_en IS NULL
    ORDER BY g.clase, COALESCE(m.orden, 0), g.fecha DESC NULLS LAST, g.id DESC
  `, [mes, clases, mesAnterior(mes)]);
  return rows.map((r) => ({
    ...limpiarGasto(r),
    previsto: r.previsto == null ? null : num(r.previsto),
    mes_pasado_usd: r.mes_pasado_usd == null ? null : num(r.mes_pasado_usd),
  }));
}

/** Gastos borrados del mes (ocultos), con quién y cuándo se borraron. Solo los ve el Admin. */
async function borradosDelMes(sql, mes) {
  const rows = await sql.query(`
    SELECT ${COLUMNAS_GASTO}, b.nombre AS borrado_por_nombre,
      TO_CHAR(g.borrado_en AT TIME ZONE '${ZONA}', 'YYYY-MM-DD HH24:MI') AS borrado_cuando
    FROM contab_gastos g
    LEFT JOIN usuarios u ON u.id = g.creado_por
    LEFT JOIN usuarios b ON b.id = g.borrado_por
    WHERE g.mes = $1 AND g.borrado_en IS NOT NULL
    ORDER BY g.borrado_en DESC
  `, [mes]);
  return rows.map(limpiarGasto);
}

/** Sueldos del mes: una fila por empleado y semana (pagada o pendiente). */
async function sueldosDelMes(sql, mes) {
  const semanas = semanasDelMes(mes);
  const empleados = await sql`SELECT id, nombre, sueldo_semanal, cuenta, activo, TO_CHAR(desde, 'YYYY-MM-DD') AS desde
    FROM contab_empleados ORDER BY nombre`;
  const pagados = await sql`SELECT s.id, s.empleado_id, TO_CHAR(s.semana_inicio, 'YYYY-MM-DD') AS semana_inicio, s.mes,
      s.monto_usd, s.tasa, s.monto_bs, s.monto_usdt, s.tasa_compra, s.cuenta, TO_CHAR(s.fecha_pago, 'YYYY-MM-DD') AS fecha_pago, s.foto_key, s.nota
    FROM contab_sueldos s WHERE s.mes = ${mes}`;
  const porClave = new Map(pagados.map((p) => [`${p.empleado_id}|${p.semana_inicio}`, p]));
  // Semanas de este mes que se pagaron como de otro mes (cambio manual): no salen como pendientes aquí
  const otros = await sql`SELECT empleado_id, TO_CHAR(semana_inicio, 'YYYY-MM-DD') AS semana_inicio
    FROM contab_sueldos WHERE semana_inicio = ANY(${semanas}::date[]) AND mes <> ${mes}`;
  const movidas = new Set(otros.map((o) => `${o.empleado_id}|${o.semana_inicio}`));
  const filas = [];
  for (const e of empleados) {
    for (const lunes of semanas) {
      const clave = `${e.id}|${lunes}`;
      const pago = porClave.get(clave);
      if (pago) {
        porClave.delete(clave);
        filas.push({ empleado_id: e.id, empleado: e.nombre, semana_inicio: lunes, semana_fin: sumarDias(lunes, 6),
          estado: 'pagado', ...pago, monto_usd: num(pago.monto_usd), tasa: pago.tasa == null ? null : num(pago.tasa),
          monto_bs: pago.monto_bs == null ? null : num(pago.monto_bs),
          monto_usdt: pago.monto_usdt == null ? null : num(pago.monto_usdt),
          tasa_compra: pago.tasa_compra == null ? null : num(pago.tasa_compra) });
        continue;
      }
      if (movidas.has(clave)) continue;
      // Solo empleados activos y que ya trabajaban esa semana
      if (!e.activo || (e.desde && sumarDias(lunes, 6) < e.desde)) continue;
      filas.push({ id: null, empleado_id: e.id, empleado: e.nombre, semana_inicio: lunes, semana_fin: sumarDias(lunes, 6),
        estado: 'pendiente', mes, monto_usd: num(e.sueldo_semanal), cuenta: e.cuenta });
    }
  }
  // Semanas de otro mes que se pasaron a este
  for (const p of porClave.values()) {
    const e = empleados.find((x) => x.id === p.empleado_id);
    filas.push({ empleado_id: p.empleado_id, empleado: e ? e.nombre : 'Empleado', semana_inicio: p.semana_inicio,
      semana_fin: sumarDias(p.semana_inicio, 6), estado: 'pagado', ...p, monto_usd: num(p.monto_usd),
      tasa: p.tasa == null ? null : num(p.tasa), monto_bs: p.monto_bs == null ? null : num(p.monto_bs),
      monto_usdt: p.monto_usdt == null ? null : num(p.monto_usdt), tasa_compra: p.tasa_compra == null ? null : num(p.tasa_compra) });
  }
  filas.sort((a, b) => (a.semana_inicio < b.semana_inicio ? -1 : a.semana_inicio > b.semana_inicio ? 1 : a.empleado.localeCompare(b.empleado)));
  return {
    semanas: semanas.map((l) => ({ inicio: l, fin: sumarDias(l, 6) })),
    empleados: empleados.map((e) => ({ ...e, sueldo_semanal: num(e.sueldo_semanal) })),
    filas,
  };
}

async function ingresosDelMes(sql, mes) {
  const rows = await sql`SELECT i.id, i.mes, TO_CHAR(i.fecha, 'YYYY-MM-DD') AS fecha, i.concepto, i.monto, i.moneda, i.tasa,
      i.monto_usd, i.cuenta, i.nota, u.nombre AS creado_por_nombre
    FROM contab_ingresos i LEFT JOIN usuarios u ON u.id = i.creado_por
    WHERE i.mes = ${mes} ORDER BY i.fecha DESC, i.id DESC`;
  return rows.map((r) => ({ ...r, monto: num(r.monto), monto_usd: num(r.monto_usd), tasa: r.tasa == null ? null : num(r.tasa) }));
}

/** Lo abonado al préstamo hasta el mes incluido. */
async function abonadoPrestamo(sql, hastaMes) {
  const rows = await sql`SELECT COALESCE(SUM(monto_usd), 0) AS total FROM contab_gastos
    WHERE clase = 'mensual' AND categoria = 'prestamo' AND estado = 'pagado' AND borrado_en IS NULL AND mes <= ${hastaMes}`;
  return dinero(rows[0]?.total);
}

// ---------------------------------------------------------------------------
// Resumen del mes (vista Admin)
// ---------------------------------------------------------------------------
const suma = (lista, f = (x) => x.monto_usd) => dinero(lista.reduce((s, x) => s + num(f(x)), 0));

async function resumenMes(sql, mes) {
  await asegurarContabilidad(sql);
  await copiarMensuales(sql, mes);
  const [ventas, regalias, comisiones, comisionesPagadas, gastos, sueldos, ingresos, cfg, mesRow, tasa, borrados, recargos] = await Promise.all([
    ventasDelMes(sql, mes),
    regaliasDelMes(sql, mes),
    comisionesDelMes(sql, mes),
    comisionesPagadasDelMes(sql, mes),
    gastosDelMes(sql, mes, CLASES),
    sueldosDelMes(sql, mes),
    ingresosDelMes(sql, mes),
    leerConfig(sql),
    sql`SELECT mes, cerrado, cerrado_en, cerrado_por, resumen FROM contab_meses WHERE mes = ${mes}`,
    tasaActiva(sql),
    borradosDelMes(sql, mes),
    recargosDelPeriodo(sql, limitesMes(mes).inicio, limitesMes(mes).fin),
  ]);
  const [anterior, banco, tasaUsdt] = await Promise.all([
    sql`SELECT resumen FROM contab_meses WHERE mes = ${mesAnterior(mes)} AND cerrado = TRUE`,
    comisionBanco(sql, cfg, limitesMes(mes).inicio, limitesMes(mes).fin),
    ultimaTasaUsdt(sql),
  ]);

  const mensuales = gastos.filter((g) => g.clase === 'mensual');
  const sinPrestamo = mensuales.filter((g) => g.categoria !== 'prestamo');
  const prestamo = mensuales.filter((g) => g.categoria === 'prestamo');
  const dia = gastos.filter((g) => g.clase === 'dia');
  const compras = gastos.filter((g) => g.clase === 'compra');
  const otros = gastos.filter((g) => g.clase === 'otro');
  const pagado = (l) => l.filter((g) => g.estado === 'pagado');
  const pendiente = (l) => l.filter((g) => g.estado !== 'pagado');

  const sueldosPagados = suma(sueldos.filas.filter((f) => f.estado === 'pagado'));
  const sueldosPendientes = suma(sueldos.filas.filter((f) => f.estado !== 'pagado'));
  const mensualesPagados = suma(pagado(sinPrestamo));
  const mensualesPendientes = suma(pendiente(sinPrestamo));
  // El delivery a clientes se ve aparte: no resta
  const noResta = new Set(CATEGORIAS_DIA.filter((x) => x.no_resta).map((x) => x.id));
  const diaTotal = suma(dia.filter((g) => !noResta.has(g.categoria)));
  const deliveryPagado = suma(dia.filter((g) => g.categoria === 'delivery'));
  const otrosTotal = suma(otros);
  const comprasTotal = suma(compras);
  const ingresosTotal = suma(ingresos);
  const comisionesPagadasTotal = comisionesPagadas.total;
  // Todo lo pagado en el mes, mercancía, comisiones pagadas y comisión del banco incluidas (regalías y comisiones ganadas no: no sacan dinero)
  const gastosMes = dinero(mensualesPagados + sueldosPagados + diaTotal + otrosTotal + comprasTotal + comisionesPagadasTotal + banco.total);
  // ¿Quedó anotado a mano en Otros algún pago de comisión? Se contaría dos veces: se avisa en la pantalla.
  const textoDe = (g) => `${g.descripcion || ''} ${g.nota || ''}`;
  const esComisionBanco = (g) => g.categoria !== 'cashea' && /comisi/i.test(textoDe(g)) && /bancamiga|banc(o|aria)\b/i.test(textoDe(g)) && !/cashea|provincial/i.test(textoDe(g));
  const bancoRepetidas = [...otros, ...dia, ...pagado(sinPrestamo)].filter(esComisionBanco);
  const otrosComision = otros.filter((g) => g.categoria !== 'cashea' && !esComisionBanco(g) && /comisi/i.test(`${g.descripcion || ''} ${g.nota || ''}`) && !/cashea/i.test(`${g.descripcion || ''}`));
  const gananciaBruta = dinero(ventas.ventas - ventas.costo);
  const teQuedo = dinero(ventas.ventas + recargos.otros + ingresosTotal - gastosMes);
  const prestamoPagado = suma(pagado(prestamo));
  const cuota = num(cfg.prestamo_cuota);
  const cuotaMes = prestamoPagado > 0 ? prestamoPagado : cuota;
  const abonado = await abonadoPrestamo(sql, mes);

  // Indicadores: lo que el mes debe cubrir (pagado + lo que falta por pagar + la cuota del préstamo).
  // Sin la mercancía: esa ya va dentro del costo de cada frasco (margen bruto), si no se contaría dos veces.
  const margenBruto = ventas.ventas > 0 ? gananciaBruta / ventas.ventas : 0;
  const gastosPrevistos = dinero(gastosMes - comprasTotal + mensualesPendientes + sueldosPendientes + cuotaMes);
  const puntoEquilibrio = margenBruto > 0 ? dinero(gastosPrevistos / margenBruto) : null;
  const precioFrasco = ventas.unidades > 0 ? ventas.ventas / ventas.unidades : 0;
  let superadoEl = null;
  if (puntoEquilibrio != null) {
    let acumulado = 0;
    for (const d of ventas.por_dia) {
      acumulado += d.ventas;
      if (acumulado >= puntoEquilibrio) { superadoEl = d.dia; break; }
    }
  }

  const cierre = mesRow[0] || null;
  const prev = anterior[0]?.resumen || null;
  const cambio = (actual, antes) => (antes && num(antes) !== 0 ? Math.round(((actual - num(antes)) / Math.abs(num(antes))) * 1000) / 10 : null);

  return {
    mes,
    tasa,
    tasa_usdt: tasaUsdt,
    hoy: hoy(),
    cerrado: !!(cierre && cierre.cerrado),
    cerrado_en: cierre?.cerrado_en || null,
    cuentas: CUENTAS,
    categorias_dia: CATEGORIAS_DIA,
    cifras: {
      ventas: ventas.ventas,
      pedidos: ventas.pedidos,
      frascos: ventas.unidades,
      costo_vendido: ventas.costo,
      frascos_sin_costo: ventas.frascos_sin_costo,
      ganancia_bruta: gananciaBruta,
      margen_bruto: Math.round(margenBruto * 1000) / 10,
      gastos_mes: gastosMes,
      gastos_detalle: {
        mensuales: mensualesPagados,
        sueldos: sueldosPagados,
        dia_a_dia: diaTotal,
        otros: otrosTotal,
        mercancia: comprasTotal,
        comisiones: comisionesPagadasTotal,
        banco: banco.total,
      },
      // Solo datos (no restan): costo de las regalías y comisiones ganadas por influencers en el mes
      regalias_costo: regalias.costo,
      comisiones_ganadas: comisiones.monto,
      te_quedo: teQuedo,
      prestamo_pagado: prestamoPagado,
      te_quedo_con_prestamo: dinero(teQuedo - cuotaMes),
      pendiente_por_pagar: dinero(mensualesPendientes + sueldosPendientes),
      compras_mercancia: comprasTotal,
      ingresos_extra: ingresosTotal,
      recargos_otros: recargos.otros,
      // Solo datos (ni suman ni restan): delivery cobrado a los clientes y pagado a los domiciliarios
      delivery_cobrado: recargos.delivery,
      delivery_pagado: deliveryPagado,
      vs_anterior: prev ? { ventas: cambio(ventas.ventas, prev.ventas), te_quedo: cambio(teQuedo, prev.te_quedo) } : null,
    },
    indicadores: {
      gastos_previstos: gastosPrevistos,
      punto_equilibrio: puntoEquilibrio,
      punto_equilibrio_frascos: puntoEquilibrio != null && precioFrasco > 0 ? Math.ceil(puntoEquilibrio / precioFrasco) : null,
      superado_el: superadoEl,
      margen_seguridad: puntoEquilibrio != null && ventas.ventas > 0
        ? Math.round(((ventas.ventas - puntoEquilibrio) / ventas.ventas) * 1000) / 10 : null,
      prestamo: {
        nombre: cfg.prestamo_nombre,
        total: num(cfg.prestamo_total),
        cuota,
        abonado,
        saldo: dinero(num(cfg.prestamo_total) - abonado),
      },
    },
    ventas_por_dia: ventas.por_dia,
    sin_costo: ventas.sin_costo,
    regalias,
    comisiones,
    comision_banco: { ...banco, repetidas: bancoRepetidas.map((g) => ({ id: g.id, descripcion: g.descripcion, monto_usd: g.monto_usd })) },
    comisiones_pagadas: { ...comisionesPagadas, repetidas_en_otros: otrosComision.map((g) => ({ id: g.id, descripcion: g.descripcion, monto_usd: g.monto_usd })) },
    mensuales,
    sueldos,
    dia,
    compras,
    otros,
    ingresos,
    recargos: recargos.lista,
    borrados,
  };
}

/** Lo que ve la tienda: solo el día a día y la mercancía del mes. */
async function resumenTienda(sql, mes) {
  await asegurarContabilidad(sql);
  const [gastos, cerrado, tasa, tasaUsdt] = await Promise.all([
    gastosDelMes(sql, mes, ['dia', 'compra']),
    mesCerrado(sql, mes),
    tasaActiva(sql),
    ultimaTasaUsdt(sql),
  ]);
  return {
    mes,
    tasa,
    tasa_usdt: tasaUsdt,
    hoy: hoy(),
    cerrado,
    cuentas: CUENTAS,
    categorias_dia: CATEGORIAS_DIA,
    dia: gastos.filter((g) => g.clase === 'dia'),
    compras: gastos.filter((g) => g.clase === 'compra'),
  };
}

module.exports = {
  ZONA,
  MONEDAS,
  CUENTAS,
  CLASES,
  CATEGORIAS_DIA,
  TIPOS_MENSUAL,
  hoy,
  mesActual,
  esMes,
  esFecha,
  sumarDias,
  lunesDe,
  mesDeSemana,
  semanasDelMes,
  limitesMes,
  tasaActiva,
  aDolares,
  asegurarContabilidad,
  leerConfig,
  mesCerrado,
  copiarMensuales,
  resumenMes,
  resumenTienda,
  COLUMNAS_GASTO,
  limpiarGasto,
  ultimaTasaUsdt,
};
