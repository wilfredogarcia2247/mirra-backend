// "Costo por frasco" (Contabilidad, solo Admin): con la tasa de pesos, los precios del proveedor, el envío y la
// receta de cada tamaño calcula el costo de un frasco en USDT (1 USDT = $1) y lo pone en formulas.costo de
// todas las presentaciones de ese tamaño (el tamaño se lee del nombre: "... Presentación 30 ml").
// Las ventas ya hechas conservan el costo que guardaron al venderse; las que no tienen costo usan el de la fórmula.
// Se guarda en contab_config con la clave 'costos_frasco'.
const { mlDe } = require('./descuentoMayor');

const CLAVE = 'costos_frasco';

// Valores del análisis de las cotizaciones Timaran (dic 2026). Ver memoria / Excel "costos corregidos".
const CONFIG_INICIAL = {
  tasa_pesos: 3400,
  iva: 19,
  esencia_g: 170.18,
  alcohol_l: 5462.18,
  fijador_kg: 36000,
  sticker: 21.01,
  etiqueta: 76,
  envio_pesos: 250000,
  envio_usd: 80,
  pedido_pesos: 4992128,
  frascos: [
    { id: 'rollon', nombre: 'Roll-on 7 ml', precio: 579.83, de_colombia: true },
    { id: 'china', nombre: 'Frasco de China', precio: 2701, de_colombia: false },
    { id: 'imperial60', nombre: 'Imperial 60 ml', precio: 2352.94, de_colombia: true },
  ],
  tamanos: [
    { ml: 7, esencia_g: 2.5, alcohol_ml: 3.75, fijador_g: 0.05, frasco: 'rollon' },
    { ml: 30, esencia_g: 10, alcohol_ml: 15, fijador_g: 0.2, frasco: 'china' },
    { ml: 50, esencia_g: 17, alcohol_ml: 25.5, fijador_g: 0.34, frasco: 'china' },
    { ml: 60, esencia_g: 20, alcohol_ml: 30, fijador_g: 0.4, frasco: 'imperial60' },
    { ml: 100, esencia_g: 33, alcohol_ml: 50, fijador_g: 0.65, frasco: 'china' },
  ],
};

const r2 = (n) => Math.round(Number(n) * 100) / 100;

function falla(mensaje) {
  return Object.assign(new Error(mensaje), { status: 400 });
}

/** Número válido (≥ 0; > 0 si positivo). */
function numero(v, nombre, { positivo = false, max = 1e9 } = {}) {
  const n = Number(String(v ?? '').replace(',', '.'));
  if (!Number.isFinite(n) || n < 0 || (positivo && n <= 0) || n > max) {
    throw falla(`Revisa "${nombre}": ${positivo ? 'debe ser mayor que 0' : 'debe ser un número de 0 en adelante'}`);
  }
  return n;
}

/** Valida y ordena lo que llega del panel. Lanza error 400 con un mensaje para mostrar. */
function normalizar(b) {
  const c = {
    tasa_pesos: numero(b.tasa_pesos, 'Tasa: pesos por 1 USDT', { positivo: true }),
    iva: numero(b.iva, 'IVA', { max: 100 }),
    esencia_g: numero(b.esencia_g, 'Esencia por gramo'),
    alcohol_l: numero(b.alcohol_l, 'Alcohol por litro'),
    fijador_kg: numero(b.fijador_kg, 'Fijador por kilo'),
    sticker: numero(b.sticker, 'Sticker'),
    etiqueta: numero(b.etiqueta, 'Etiqueta'),
    envio_pesos: numero(b.envio_pesos, 'Envío Colombia → Maicao'),
    envio_usd: numero(b.envio_usd, 'Envío Maicao → Maracaibo'),
    pedido_pesos: numero(b.pedido_pesos, 'Lo que costó el pedido'),
  };
  if ((c.envio_pesos > 0 || c.envio_usd > 0) && !(c.pedido_pesos > 0)) {
    throw falla('Escribe lo que costó el pedido al proveedor para repartir el envío');
  }
  const frascos = Array.isArray(b.frascos) ? b.frascos.slice(0, 12) : [];
  if (!frascos.length) throw falla('Agrega al menos un frasco');
  c.frascos = frascos.map((f, i) => {
    const nombre = String(f?.nombre || '').trim().slice(0, 60);
    if (!nombre) throw falla('Cada frasco necesita un nombre');
    const id = String(f?.id || '').trim().slice(0, 40) || `frasco${i + 1}`;
    return { id, nombre, precio: numero(f.precio, `Precio de ${nombre}`), de_colombia: !!f.de_colombia };
  });
  if (new Set(c.frascos.map((f) => f.id)).size !== c.frascos.length) throw falla('Hay frascos repetidos');
  const tamanos = Array.isArray(b.tamanos) ? b.tamanos.slice(0, 20) : [];
  if (!tamanos.length) throw falla('Agrega al menos un tamaño');
  c.tamanos = tamanos.map((t) => {
    const ml = numero(t?.ml, 'Tamaño (ml)', { positivo: true, max: 1000 });
    const frasco = String(t?.frasco || '');
    if (!c.frascos.some((f) => f.id === frasco)) throw falla(`Elige el frasco del ${ml} ml`);
    return {
      ml,
      esencia_g: numero(t.esencia_g, `Esencia del ${ml} ml`),
      alcohol_ml: numero(t.alcohol_ml, `Alcohol del ${ml} ml`),
      fijador_g: numero(t.fijador_g, `Fijador del ${ml} ml`),
      frasco,
    };
  }).sort((a, b2) => a.ml - b2.ml);
  if (new Set(c.tamanos.map((t) => t.ml)).size !== c.tamanos.length) throw falla('Hay tamaños repetidos');
  return c;
}

/**
 * Costo de cada tamaño. Lo de Colombia (esencia, alcohol, fijador, sticker y los frascos marcados "de Colombia")
 * lleva IVA y su parte del envío; el frasco de China ya trae todo; la etiqueta va tal cual.
 */
function calcular(c) {
  const envio = c.pedido_pesos > 0 ? (c.envio_pesos + c.envio_usd * c.tasa_pesos) / c.pedido_pesos : 0;
  const factor = (1 + c.iva / 100) * (1 + envio);
  const tamanos = c.tamanos.map((t) => {
    const fr = c.frascos.find((f) => f.id === t.frasco);
    const partes = {
      esencia: t.esencia_g * c.esencia_g * factor,
      alcohol: (t.alcohol_ml * c.alcohol_l / 1000) * factor,
      fijador: (t.fijador_g * c.fijador_kg / 1000) * factor,
      frasco: fr ? fr.precio * (fr.de_colombia ? factor : 1) : 0,
      sticker: c.sticker * factor,
      etiqueta: c.etiqueta,
    };
    const pesos = Object.values(partes).reduce((a, x) => a + x, 0);
    return {
      ml: t.ml,
      pesos: Math.round(pesos),
      usdt: r2(pesos / c.tasa_pesos),
      partes: Object.fromEntries(Object.entries(partes).map(([k, v]) => [k, Math.round(v)])),
    };
  });
  return { envio_pct: envio, envio_total: Math.round(c.envio_pesos + c.envio_usd * c.tasa_pesos), tamanos };
}

async function leer(sql) {
  try {
    const rows = await sql`SELECT valor, actualizado_en FROM contab_config WHERE clave = ${CLAVE}`;
    if (!rows[0]) return null;
    return { ...rows[0].valor, actualizado_en: rows[0].actualizado_en };
  } catch (e) {
    return null; // la tabla aún no existe
  }
}

/** Costo (USDT) que le toca a una presentación por su nombre, o null si su tamaño no está en la tabla o no se ha guardado. */
async function costoPara(sql, nombre) {
  const ml = mlDe(nombre);
  if (ml == null) return null;
  const cfg = await leer(sql);
  if (!cfg) return null;
  const t = calcular(cfg).tamanos.find((x) => Math.abs(x.ml - ml) < 0.001);
  return t ? t.usdt : null;
}

/** Cuántas presentaciones hay de cada tamaño y con qué costo están hoy. */
async function presentaciones(sql) {
  const rows = await sql`SELECT id, nombre, costo FROM formulas`;
  const porMl = new Map();
  let sinTamano = 0;
  for (const f of rows) {
    const ml = mlDe(f.nombre);
    if (ml == null) { sinTamano += 1; continue; }
    if (!porMl.has(ml)) porMl.set(ml, []);
    porMl.get(ml).push({ id: f.id, costo: f.costo == null ? null : Number(f.costo) });
  }
  return { porMl, sinTamano };
}

/** Lo que muestra la pantalla: datos, costo calculado y qué presentaciones cambiarían. */
async function vista(sql) {
  const guardado = await leer(sql);
  const config = guardado || CONFIG_INICIAL;
  const calc = calcular(config);
  const { porMl, sinTamano } = await presentaciones(sql);
  const tamanos = calc.tamanos.map((t) => {
    const lista = porMl.get(t.ml) || [];
    const costos = lista.map((x) => x.costo || 0);
    return {
      ...t,
      presentaciones: lista.length,
      al_dia: lista.filter((x) => x.costo != null && Math.abs(x.costo - t.usdt) < 0.005).length,
      costo_hoy_min: costos.length ? r2(Math.min(...costos)) : null,
      costo_hoy_max: costos.length ? r2(Math.max(...costos)) : null,
    };
  });
  const enTabla = new Set(config.tamanos.map((t) => t.ml));
  const otros = [...porMl.entries()].filter(([ml]) => !enTabla.has(ml))
    .map(([ml, l]) => ({ ml, presentaciones: l.length })).sort((a, b) => a.ml - b.ml);
  return {
    config,
    guardado: !!guardado,
    actualizado_en: guardado?.actualizado_en || null,
    envio_pct: calc.envio_pct,
    envio_total: calc.envio_total,
    tamanos,
    otros_tamanos: otros,
    sin_tamano: sinTamano,
  };
}

/** Guarda los datos y pone el costo nuevo en todas las presentaciones de cada tamaño. */
async function guardarYAplicar(sql, body, usuarioId) {
  const config = normalizar(body || {});
  const valor = { ...config, guardado_por: usuarioId || null };
  await sql`INSERT INTO contab_config (clave, valor) VALUES (${CLAVE}, ${JSON.stringify(valor)}::jsonb)
    ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, actualizado_en = NOW()`;
  const calc = calcular(config);
  const { porMl } = await presentaciones(sql);
  let cambiadas = 0;
  for (const t of calc.tamanos) {
    const ids = (porMl.get(t.ml) || []).filter((x) => x.costo == null || Math.abs(x.costo - t.usdt) >= 0.005).map((x) => x.id);
    if (!ids.length) continue;
    const r = await sql`UPDATE formulas SET costo = ${t.usdt} WHERE id = ANY(${ids}::int[]) RETURNING id`;
    cambiadas += r.length;
  }
  return { cambiadas, vista: await vista(sql) };
}

module.exports = { CLAVE, CONFIG_INICIAL, normalizar, calcular, leer, costoPara, vista, guardarYAplicar };
