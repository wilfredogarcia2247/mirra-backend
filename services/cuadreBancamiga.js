// Cierre diario → comparar con los movimientos de Bancamiga (2026-12-18, decisión del dueño: solo Bancamiga).
//
// La tienda descarga "Movimientos" de la banca en línea: un .xls que en realidad es una tabla HTML
// (Nro., Fecha dd/mm/aa, Referencia completa, Concepto, Débito, Crédito, Saldo; cada pago móvil de otro banco
// trae su comisión en la fila siguiente). El navegador lee la tabla y manda las filas. Desde 2026-12-18 los
// movimientos se guardan por día en `bancamiga_movimientos` (decisión del dueño): al volver al cierre de ese día
// la comparación sale sola, en cualquier aparato, y se recalcula con los pagos de ese momento. Subir otra vez el
// mismo archivo (o uno que comparte días) no repite nada.
//
// Se compara con los pagos de Bancamiga anotados en el panel (pago móvil o transferencia; no efectivo, no los
// pagos viejos de Cashea con "cashea" en la referencia). El panel suele guardar solo los últimos dígitos de la
// referencia, así que se casa por "termina en" + monto; luego solo por monto; luego un pago del panel que sea la
// suma de 2 entradas del banco (el cliente pagó en dos partes). Lo que sobra se busca en el día anterior y el
// siguiente (pagos anotados con un día de diferencia).
const { ESTADOS_COMPLETADOS } = require('./clientesFrecuentes');
const { asegurarPagoJunto } = require('./pagoJunto');
const comisionBanco = require('./comisionBanco');

const ZONA = 'America/Caracas';
// Diferencia aceptada entre el banco y lo anotado: unos Bs de redondeo (5 Bs o 0,3 %, lo que sea mayor)
const tolerancia = (monto) => Math.max(5, Math.abs(Number(monto || 0)) * 0.003);
const dinero = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;
const digitos = (v) => String(v ?? '').replace(/\D/g, '');
const limpiar = (t) => String(t ?? '')
  .replace(/&eacute;/gi, 'e').replace(/&aacute;/gi, 'a').replace(/&iacute;/gi, 'i').replace(/&oacute;/gi, 'o').replace(/&uacute;/gi, 'u')
  .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

function falla(mensaje) {
  return Object.assign(new Error(mensaje), { status: 400 });
}

/** "22.554,13" o "22554,13" → 22554.13; "116412.69" → 116412.69 */
function leerMonto(v) {
  const t = String(v ?? '').replace(/[^\d.,-]/g, '');
  if (!t) return 0;
  const n = t.includes(',') ? Number(t.replace(/\./g, '').replace(',', '.')) : Number(t);
  return Number.isFinite(n) ? n : 0;
}

/** "16/12/26" → "2026-12-16" */
function leerFecha(v) {
  const m = String(v ?? '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (!m) return null;
  const anio = m[3].length === 2 ? `20${m[3]}` : m[3];
  return `${anio}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

/** Filas de la tabla (arreglos de textos) → movimientos. */
function leerMovimientos(filas) {
  if (!Array.isArray(filas) || filas.length === 0) throw falla('El archivo no tiene movimientos');
  const iCab = filas.findIndex((f) => Array.isArray(f) && f.some((c) => limpiar(c) === 'referencia') && f.some((c) => limpiar(c).startsWith('credito')));
  if (iCab < 0) throw falla('No parece el archivo de movimientos de Bancamiga (falta la fila con Referencia y Crédito)');
  const cab = filas[iCab].map(limpiar);
  const col = (nombre) => cab.findIndex((c) => c.startsWith(nombre));
  const c = { fecha: col('fecha'), ref: col('referencia'), concepto: col('concepto'), debito: col('debito'), credito: col('credito') };
  if (Object.values(c).some((i) => i < 0)) throw falla('Al archivo le faltan columnas (Fecha, Referencia, Concepto, Débito o Crédito)');
  const movimientos = [];
  for (const f of filas.slice(iCab + 1)) {
    if (!Array.isArray(f) || f.length < cab.length) continue;
    const fecha = leerFecha(f[c.fecha]);
    if (!fecha) continue;
    movimientos.push({
      fecha,
      referencia: digitos(f[c.ref]),
      concepto: String(f[c.concepto] ?? '').replace(/&[a-z]+;/gi, '').trim().slice(0, 80),
      debito: dinero(leerMonto(f[c.debito])),
      credito: dinero(leerMonto(f[c.credito])),
    });
  }
  if (!movimientos.length) throw falla('El archivo no tiene movimientos');
  return movimientos;
}

/** Referencias que casan: una termina en la otra (el panel suele tener solo los últimos dígitos). */
function mismaReferencia(banco, panel) {
  if (!banco || !panel) return false;
  if (panel.length < 4) return false;
  return banco.endsWith(panel) || (banco.length >= 6 && panel.endsWith(banco));
}

/** Números de referencia escritos en un pago (a veces dos: "50494 --46442" cuando se pagó en dos partes). */
function referenciasDe(texto) {
  return (String(texto ?? '').match(/\d{4,}/g) || []);
}
const casaConAlguna = (banco, refs) => refs.some((r) => mismaReferencia(banco, r));

async function compararBancamiga(sql, filas) {
  return compararMovimientos(sql, leerMovimientos(filas));
}

let tablaLista = false;
async function asegurarMovimientosBancamiga(sql) {
  if (tablaLista) return;
  await sql`CREATE TABLE IF NOT EXISTS bancamiga_movimientos (
    id SERIAL PRIMARY KEY,
    fecha DATE NOT NULL,
    referencia TEXT NOT NULL DEFAULT '',
    concepto TEXT NOT NULL DEFAULT '',
    debito NUMERIC(14,2) NOT NULL DEFAULT 0,
    credito NUMERIC(14,2) NOT NULL DEFAULT 0,
    repeticion INTEGER NOT NULL DEFAULT 1,
    subido_por TEXT,
    subido_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  // Un movimiento = fecha + referencia + concepto + montos; "repeticion" separa dos filas idénticas del mismo día
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS bancamiga_movimientos_unico
    ON bancamiga_movimientos (fecha, referencia, concepto, debito, credito, repeticion)`;
  tablaLista = true;
}

/** Guarda los movimientos del archivo; los que ya estaban no se repiten. Devuelve cuántos eran nuevos. */
async function guardarMovimientos(sql, movimientos, usuario) {
  await asegurarMovimientosBancamiga(sql);
  const vistos = new Map();
  const filas = movimientos.map((m) => {
    const clave = [m.fecha, m.referencia, m.concepto, m.debito, m.credito].join('|');
    const n = (vistos.get(clave) || 0) + 1;
    vistos.set(clave, n);
    return { ...m, repeticion: n };
  });
  const col = (k) => filas.map((f) => f[k]);
  const nuevos = await sql.query(`
    INSERT INTO bancamiga_movimientos (fecha, referencia, concepto, debito, credito, repeticion, subido_por)
    SELECT f, r, c, d, cr, n, $7
    FROM unnest($1::date[], $2::text[], $3::text[], $4::numeric[], $5::numeric[], $6::int[]) AS t(f, r, c, d, cr, n)
    ON CONFLICT (fecha, referencia, concepto, debito, credito, repeticion) DO NOTHING
    RETURNING id`, [col('fecha'), col('referencia'), col('concepto'), col('debito'), col('credito'), col('repeticion'), usuario || null]);
  return nuevos.length;
}

/** Movimientos guardados de unos días (en el formato de leerMovimientos) y quién los subió por última vez. */
async function movimientosGuardados(sql, desde, hasta) {
  await asegurarMovimientosBancamiga(sql);
  const filas = await sql.query(`
    SELECT to_char(fecha, 'YYYY-MM-DD') AS fecha, referencia, concepto, debito, credito
    FROM bancamiga_movimientos WHERE fecha BETWEEN $1::date AND $2::date ORDER BY fecha, id`, [desde, hasta]);
  if (!filas.length) return { movimientos: [], subido: null };
  const [u] = await sql.query(`
    SELECT subido_por, to_char(subido_en AT TIME ZONE '${ZONA}', 'YYYY-MM-DD HH24:MI') AS subido_en
    FROM bancamiga_movimientos WHERE fecha BETWEEN $1::date AND $2::date ORDER BY subido_en DESC, id DESC LIMIT 1`, [desde, hasta]);
  return {
    movimientos: filas.map((f) => ({ ...f, debito: dinero(f.debito), credito: dinero(f.credito) })),
    subido: u ? { por: u.subido_por || null, en: u.subido_en } : null,
  };
}

/** Sube el archivo: guarda sus movimientos y compara. Si el archivo trae el día del cierre, compara solo ese día
 *  (igual que al volver a entrar); si no, compara los días del archivo. */
async function subirYComparar(sql, filas, fechaCierre, usuario) {
  const movimientos = leerMovimientos(filas);
  const nuevos = await guardarMovimientos(sql, movimientos, usuario);
  const dia = /^\d{4}-\d{2}-\d{2}$/.test(String(fechaCierre || '')) ? fechaCierre : null;
  const delDia = dia && movimientos.some((m) => m.fecha === dia);
  const dias = movimientos.map((m) => m.fecha).sort();
  const g = delDia ? await movimientosGuardados(sql, dia, dia) : await movimientosGuardados(sql, dias[0], dias[dias.length - 1]);
  const r = await compararMovimientos(sql, g.movimientos);
  return { ...r, guardado: { nuevos, total_archivo: movimientos.length, subido: g.subido } };
}

/** Al abrir el cierre de un día: la comparación con lo guardado, o null si ese día no tiene movimientos. */
async function compararGuardado(sql, fecha) {
  const g = await movimientosGuardados(sql, fecha, fecha);
  if (!g.movimientos.length) return null;
  const r = await compararMovimientos(sql, g.movimientos);
  return { ...r, guardado: { nuevos: 0, total_archivo: g.movimientos.length, subido: g.subido } };
}

async function compararMovimientos(sql, movimientos) {
  const entradas = movimientos.map((m, i) => ({ ...m, i })).filter((m) => m.credito > 0);
  const comisionesBanco = movimientos.filter((m) => m.debito > 0 && /comision/.test(limpiar(m.concepto)));
  const otrasSalidas = movimientos.filter((m) => m.debito > 0 && !/comision/.test(limpiar(m.concepto)));
  const dias = Array.from(new Set(movimientos.map((m) => m.fecha))).sort();
  const desde = dias[0];
  const hasta = dias[dias.length - 1];

  const hayCashea = (await sql`SELECT 1 FROM information_schema.columns WHERE table_name = 'pagos' AND column_name = 'cashea_parte'`).length > 0;
  await asegurarPagoJunto(sql);
  // Pagos de Bancamiga desde un día antes hasta un día después (los de los bordes solo para explicar sobrantes)
  const pagos = await sql.query(`
    SELECT p.id, p.pedido_venta_id, p.monto, p.referencia, p.pago_junto_id, pv.nombre_cliente, pv.estado,
      to_char((p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date, 'YYYY-MM-DD') AS dia
    FROM pagos p
    JOIN bancos b ON b.id = p.banco_id
    LEFT JOIN formas_pago f ON f.id = p.forma_pago_id
    LEFT JOIN pedidos_venta pv ON pv.id = p.pedido_venta_id
    WHERE b.nombre ILIKE '%bancamiga%'
      AND COALESCE(p.monto, 0) > 0
      AND translate(LOWER(COALESCE(f.nombre, '')), 'ó', 'o') !~ 'efectivo'
      ${hayCashea ? "AND NOT (p.cashea_parte IS NULL AND COALESCE(p.referencia, '') ILIKE '%cashea%')" : ''}
      ${hayCashea ? "AND COALESCE(p.cashea_parte, '') <> 'financiado'" : ''}
      AND (p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date BETWEEN $1::date - 1 AND $2::date + 1
    ORDER BY p.fecha, p.id`, [desde, hasta]);
  // Pagos unidos (inicial de Cashea + delivery en una sola transferencia): en el banco es UNA entrada, se suman
  const porId = new Map(pagos.map((p) => [p.id, p]));
  for (const p of pagos) {
    const madre = p.pago_junto_id != null ? porId.get(Number(p.pago_junto_id)) : null;
    if (madre && madre !== p) {
      madre.monto = Number(madre.monto || 0) + Number(p.monto || 0);
      p.unido = true;
    }
  }
  for (let k = pagos.length - 1; k >= 0; k--) if (pagos[k].unido) pagos.splice(k, 1);

  const conRefs = (p) => ({ ...p, monto: dinero(p.monto), refs: referenciasDe(p.referencia) });
  const delPeriodo = pagos.filter((p) => p.dia >= desde && p.dia <= hasta).map(conRefs);
  const vecinos = pagos.filter((p) => p.dia < desde || p.dia > hasta).map(conRefs);
  const usadas = new Set();
  const casados = new Map(); // pago.id → entrada
  const montoDistinto = [];
  const libre = (e) => !usadas.has(e.i);
  const casar = (p, e) => {
    usadas.add(e.i);
    casados.set(p.id, e);
  };

  const sumas = [];
  // 0) Un pago con varias referencias: cada una es una entrada del banco y juntas dan el monto
  for (const p of delPeriodo) {
    if (p.refs.length < 2) continue;
    const par = [];
    for (const r of p.refs) {
      const e = entradas.find((x) => libre(x) && !par.includes(x) && mismaReferencia(x.referencia, r));
      if (e) par.push(e);
    }
    if (par.length === p.refs.length && Math.abs(par.reduce((s, e) => s + e.credito, 0) - p.monto) <= tolerancia(p.monto)) {
      par.forEach((e) => usadas.add(e.i));
      casados.set(p.id, par[0]);
      sumas.push({ p, par });
    }
  }
  // 1) Por referencia (termina en) — con el monto parecido primero, luego aunque el monto no coincida
  for (const p of delPeriodo) {
    if (casados.has(p.id)) continue;
    const e = entradas.find((x) => libre(x) && casaConAlguna(x.referencia, p.refs) && Math.abs(x.credito - p.monto) <= tolerancia(p.monto));
    if (e) casar(p, e);
  }
  for (const p of delPeriodo) {
    if (casados.has(p.id)) continue;
    const e = entradas.find((x) => libre(x) && casaConAlguna(x.referencia, p.refs));
    if (e) {
      casar(p, e);
      montoDistinto.push({ p, e });
    }
  }
  // 2) Solo por monto exacto
  for (const p of delPeriodo) {
    if (casados.has(p.id)) continue;
    const e = entradas.find((x) => libre(x) && Math.abs(x.credito - p.monto) < 0.01);
    if (e) casar(p, e);
  }
  // 3) Un pago del panel = suma de 2 entradas del banco (sin referencias que lo digan)
  for (const p of delPeriodo) {
    if (casados.has(p.id)) continue;
    const libres = entradas.filter(libre);
    let par = null;
    for (let a = 0; a < libres.length && !par; a++) {
      for (let b = a + 1; b < libres.length; b++) {
        if (Math.abs(libres[a].credito + libres[b].credito - p.monto) <= tolerancia(p.monto)) { par = [libres[a], libres[b]]; break; }
      }
    }
    if (par) {
      par.forEach((e) => usadas.add(e.i));
      casados.set(p.id, par[0]);
      sumas.push({ p, par });
    }
  }

  const pagoVista = (p) => ({
    pago_id: p.id,
    pedido_id: p.pedido_venta_id ?? null,
    cliente: p.nombre_cliente || null,
    estado: p.estado || null,
    dia: p.dia,
    monto: p.monto,
    referencia: p.referencia || '',
  });
  const entradaVista = (e) => ({ fecha: e.fecha, referencia: e.referencia, concepto: e.concepto, monto: e.credito });

  const noEnBanco = delPeriodo.filter((p) => !casados.has(p.id)).map((p) => ({
    ...pagoVista(p),
    nota: ESTADOS_COMPLETADOS.includes(String(p.estado || '').toLowerCase().trim()) ? null : 'El pedido no está completado.',
  }));
  // 4) Entradas sobrantes: ¿anotadas el día anterior o el siguiente? ¿o en otro banco (p. ej. como punto de Provincial)?
  const sobrantes = entradas.filter(libre);
  const otrosBancos = sobrantes.length ? (await sql.query(`
    SELECT p.id, p.pedido_venta_id, p.monto, p.referencia, pv.nombre_cliente, pv.estado, b.nombre AS banco, f.nombre AS forma,
      to_char((p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date, 'YYYY-MM-DD') AS dia
    FROM pagos p
    LEFT JOIN bancos b ON b.id = p.banco_id
    LEFT JOIN formas_pago f ON f.id = p.forma_pago_id
    LEFT JOIN pedidos_venta pv ON pv.id = p.pedido_venta_id
    WHERE COALESCE(b.nombre, '') NOT ILIKE '%bancamiga%'
      AND COALESCE(p.monto, 0) > 0
      AND (p.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')::date BETWEEN $1::date - 1 AND $2::date + 1`, [desde, hasta]))
    .map((p) => ({ ...p, monto: dinero(p.monto), refs: referenciasDe(p.referencia) })) : [];
  const usadosVecinos = new Set();
  const noAnotados = sobrantes.map((e) => {
    const parecido = (p) => !usadosVecinos.has(p.id) && (casaConAlguna(e.referencia, p.refs) || Math.abs(e.credito - p.monto) < 0.01);
    const v = vecinos.find(parecido);
    if (v) usadosVecinos.add(v.id);
    const o = v ? null : otrosBancos.find(parecido);
    if (o) usadosVecinos.add(o.id);
    return {
      ...entradaVista(e),
      anotado_otro_dia: v ? pagoVista(v) : null,
      anotado_otro_banco: o ? { ...pagoVista(o), banco: o.banco || 'Sin banco', forma: o.forma || null } : null,
    };
  });

  const totalEntradas = dinero(entradas.reduce((s, e) => s + e.credito, 0));
  const totalPanel = dinero(delPeriodo.reduce((s, p) => s + p.monto, 0));
  const llegaron = delPeriodo.filter((p) => casados.has(p.id));

  // Comisión: la que cobró el banco contra la que calcula Contabilidad para esos días
  let comisionContab = null;
  try {
    const cfgFilas = (await sql`SELECT to_regclass('public.contab_config') AS t`)[0]?.t
      ? await sql`SELECT clave, valor FROM contab_config` : [];
    const cfg = Object.fromEntries(cfgFilas.map((r) => [r.clave, r.valor]));
    comisionContab = (await comisionBanco.comisionBanco(sql, cfg, desde, hasta)).bs;
  } catch (err) {
    console.error('Comisión de Contabilidad en el cuadre de Bancamiga:', err && err.message ? err.message : err);
  }

  return {
    desde,
    hasta,
    banco: {
      entradas: entradas.length,
      total_bs: totalEntradas,
      comision_bs: dinero(comisionesBanco.reduce((s, m) => s + m.debito, 0)),
      otras_salidas: otrasSalidas.length,
      otras_salidas_bs: dinero(otrasSalidas.reduce((s, m) => s + m.debito, 0)),
    },
    panel: { pagos: delPeriodo.length, total_bs: totalPanel },
    diferencia_bs: dinero(totalEntradas - totalPanel),
    llegaron: { cantidad: llegaron.length, total_bs: dinero(llegaron.reduce((s, p) => s + p.monto, 0)) },
    monto_distinto: montoDistinto.map(({ p, e }) => ({ ...pagoVista(p), monto_banco: e.credito, referencia_banco: e.referencia })),
    sumas: sumas.map(({ p, par }) => ({ ...pagoVista(p), entradas: par.map(entradaVista) })),
    no_en_banco: noEnBanco,
    no_anotados: noAnotados,
    comision: { banco_bs: dinero(comisionesBanco.reduce((s, m) => s + m.debito, 0)), contabilidad_bs: comisionContab },
  };
}

module.exports = { compararBancamiga, compararMovimientos, subirYComparar, compararGuardado, asegurarMovimientosBancamiga, leerMovimientos, leerMonto, leerFecha, mismaReferencia, referenciasDe };
