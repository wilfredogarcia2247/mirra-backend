// Cierre diario → comparar con los movimientos de Bancamiga (2026-12-18, decisión del dueño: solo Bancamiga).
//
// La tienda descarga "Movimientos" de la banca en línea: un .xls que en realidad es una tabla HTML
// (Nro., Fecha dd/mm/aa, Referencia completa, Concepto, Débito, Crédito, Saldo; cada pago móvil de otro banco
// trae su comisión en la fila siguiente). El navegador lee la tabla y manda las filas; el archivo no se guarda.
//
// Se compara con los pagos de Bancamiga anotados en el panel (pago móvil o transferencia; no efectivo, no los
// pagos viejos de Cashea con "cashea" en la referencia). El panel suele guardar solo los últimos dígitos de la
// referencia, así que se casa por "termina en" + monto; luego solo por monto; luego un pago del panel que sea la
// suma de 2 entradas del banco (el cliente pagó en dos partes). Lo que sobra se busca en el día anterior y el
// siguiente (pagos anotados con un día de diferencia).
const { ESTADOS_COMPLETADOS } = require('./clientesFrecuentes');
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
  const movimientos = leerMovimientos(filas);
  const entradas = movimientos.map((m, i) => ({ ...m, i })).filter((m) => m.credito > 0);
  const comisionesBanco = movimientos.filter((m) => m.debito > 0 && /comision/.test(limpiar(m.concepto)));
  const otrasSalidas = movimientos.filter((m) => m.debito > 0 && !/comision/.test(limpiar(m.concepto)));
  const dias = Array.from(new Set(movimientos.map((m) => m.fecha))).sort();
  const desde = dias[0];
  const hasta = dias[dias.length - 1];

  const hayCashea = (await sql`SELECT 1 FROM information_schema.columns WHERE table_name = 'pagos' AND column_name = 'cashea_parte'`).length > 0;
  // Pagos de Bancamiga desde un día antes hasta un día después (los de los bordes solo para explicar sobrantes)
  const pagos = await sql.query(`
    SELECT p.id, p.pedido_venta_id, p.monto, p.referencia, pv.nombre_cliente, pv.estado,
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

module.exports = { compararBancamiga, leerMovimientos, leerMonto, leerFecha, mismaReferencia, referenciasDe };
