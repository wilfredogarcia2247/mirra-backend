// Panel de contabilidad (/api/contabilidad). Ver services/contabilidad.js.
// Permisos: 'contabilidad' = ve y edita todo (Admin); 'gastos_registrar' = solo anota el día a día y la
// mercancía, y corrige o borra lo que anotó ese mismo día (tienda). El rol admin pasa siempre.
const express = require('express');
const { neon } = require('@neondatabase/serverless');
const { tienePermiso } = require('../services/permisos');
const { urlFirmada, subirFoto, upload } = require('./imagenes');
const c = require('../services/contabilidad');
const costoFrasco = require('../services/costoFrasco');
const comisionBanco = require('../services/comisionBanco');
const cuadreDiario = require('../services/cuadreDiario');
const cierreDia = require('../services/cierreDia');

const sql = neon(process.env.DATABASE_URL);
const router = express.Router();

const num = (v) => Number(v);
const texto = (v, max = 300) => {
  const t = String(v ?? '').trim();
  return t ? t.slice(0, max) : null;
};
function falla(status, mensaje) {
  return Object.assign(new Error(mensaje), { status });
}
function manejar(fn) {
  return async (req, res, next) => {
    try {
      await fn(req, res, next);
    } catch (error) {
      const status = Number.isInteger(error.status) ? error.status : 500;
      if (status === 500) console.error('Error en contabilidad:', error);
      res.status(status).json({ error: status === 500 ? 'Error en contabilidad' : error.message });
    }
  };
}

// Quién es: ver (Admin) o solo registrar (tienda)
router.use(manejar(async (req, res, next) => {
  const ver = await tienePermiso(req.user, 'contabilidad');
  const registrar = ver || await tienePermiso(req.user, 'gastos_registrar');
  if (!registrar) throw falla(403, 'No tienes permiso para contabilidad');
  req.contab = { ver, registrar, usuarioId: Number(req.user?.id) || null };
  await c.asegurarContabilidad(sql);
  next();
}));
function soloVer(req) {
  if (!req.contab.ver) throw falla(403, 'Solo el Admin puede hacer esto');
}
async function abierto(mes) {
  if (await c.mesCerrado(sql, mes)) throw falla(409, 'Ese mes está cerrado. Pídele al Admin que lo reabra.');
}
function leerMes(v) {
  const mes = String(v || '').trim() || c.mesActual();
  if (!c.esMes(mes)) throw falla(400, 'Mes inválido (AAAA-MM)');
  return mes;
}
function cuentaValida(v) {
  const id = texto(v, 40);
  if (id && !c.CUENTAS.some((x) => x.id === id)) throw falla(400, 'Cuenta inválida');
  return id;
}
function monedaValida(v) {
  const m = String(v || 'USD').toUpperCase();
  if (!c.MONEDAS.includes(m)) throw falla(400, 'Moneda inválida');
  return m;
}
function montoValido(v) {
  const m = num(v);
  if (!Number.isFinite(m) || m <= 0) throw falla(400, 'Indica un monto mayor que 0');
  return Math.round(m * 100) / 100;
}
async function tasaPara(req, moneda) {
  if (moneda !== 'BS') return null;
  const propia = num(req.body?.tasa);
  if (req.contab.ver && Number.isFinite(propia) && propia > 0) return propia;
  const tasa = await c.tasaActiva(sql);
  if (!(tasa > 0)) throw falla(400, 'No hay tasa activa para pasar los Bs a $');
  return tasa;
}
/**
 * Tasas de un pago en USDT: { tasaCompra: Bs que costó cada USDT, tasa: BCV }.
 * tasa_compra null = no se compraron (1 USDT = $1). Sin el campo, se queda lo que tenía el registro (previo).
 */
async function tasasUsdt(req, previo = {}) {
  const b = req.body || {};
  if (b.tasa_compra === undefined) return { tasa: previo.tasa ?? null, tasaCompra: previo.tasa_compra ?? null };
  if (b.tasa_compra === null || b.tasa_compra === '') return { tasa: null, tasaCompra: null };
  const tasaCompra = num(b.tasa_compra);
  if (!Number.isFinite(tasaCompra) || tasaCompra <= 0) throw falla(400, 'Escribe a cuántos Bs compraste cada USDT');
  const propia = req.contab.ver ? num(b.tasa) : NaN;
  const tasa = Number.isFinite(propia) && propia > 0 ? propia : (Number(previo.tasa) || await c.tasaActiva(sql));
  if (!(tasa > 0)) throw falla(400, 'No hay tasa BCV activa para pasar los USDT a $');
  // Un cero de más o de menos: ningún precio real del USDT está tan lejos de la BCV
  if (tasaCompra < tasa * 0.5 || tasaCompra > tasa * 3) {
    throw falla(400, `Revisa la tasa de compra: ${tasaCompra} Bs por USDT está muy lejos de la BCV (${tasa})`);
  }
  return { tasa, tasaCompra };
}

// Agrega la URL de la foto a cada fila que tenga foto_key (firmada: la carpeta contabilidad/ es privada)
async function conFotos(lista) {
  return Promise.all((lista || []).map(async (x) => (x && x.foto_key
    ? { ...x, foto_url: await urlFirmada(x.foto_key).catch(() => null) } : x)));
}

// ---------------------------------------------------------------------------
// Resumen del mes
// ---------------------------------------------------------------------------
router.get('/resumen', manejar(async (req, res) => {
  const mes = leerMes(req.query.mes);
  if (req.contab.ver) {
    const r = await c.resumenMes(sql, mes);
    const [mensuales, dia, compras, otros, filas, borrados] = await Promise.all([
      conFotos(r.mensuales), conFotos(r.dia), conFotos(r.compras), conFotos(r.otros), conFotos(r.sueldos.filas), conFotos(r.borrados),
    ]);
    return res.json({ ...r, vista: 'admin', mensuales, dia, compras, otros, sueldos: { ...r.sueldos, filas }, borrados });
  }
  const r = await c.resumenTienda(sql, mes);
  const [dia, compras] = await Promise.all([conFotos(r.dia), conFotos(r.compras)]);
  return res.json({ ...r, vista: 'tienda', usuario_id: req.contab.usuarioId, dia, compras });
}));

// Foto de factura (va al almacenamiento de fotos, carpeta contabilidad/)
router.post('/fotos', upload.single('foto'), manejar(async (req, res) => {
  const key = await subirFoto(req.file, 'contabilidad');
  res.json({ key, url: await urlFirmada(key) });
}));

// ---------------------------------------------------------------------------
// Gastos
// ---------------------------------------------------------------------------
async function leerGasto(id) {
  const rows = await sql.query(`SELECT ${c.COLUMNAS_GASTO} FROM contab_gastos g
    LEFT JOIN usuarios u ON u.id = g.creado_por WHERE g.id = $1 AND g.borrado_en IS NULL`, [id]);
  if (!rows.length) throw falla(404, 'Gasto no encontrado');
  return c.limpiarGasto(rows[0]);
}
// La tienda solo toca lo que anotó ella misma, hoy, y solo día a día o mercancía
function puedeTocar(req, g) {
  if (req.contab.ver) return;
  if (!['dia', 'compra'].includes(g.clase) || g.creado_por !== req.contab.usuarioId || g.creado_dia !== c.hoy()) {
    throw falla(403, 'Solo puedes corregir o borrar lo que anotaste hoy. Pídele al Admin.');
  }
}
// La tienda puede anotar gastos de días anteriores (a veces no se suben el mismo día), hasta una semana atrás
const DIAS_ATRAS_TIENDA = 7;
function fechaTienda(f) {
  if (f === undefined || f === null || f === '') return c.hoy();
  if (!c.esFecha(f)) throw falla(400, 'Fecha inválida');
  const hoy = c.hoy();
  if (f > hoy) throw falla(400, 'La fecha no puede ser después de hoy');
  if (f < c.sumarDias(hoy, -DIAS_ATRAS_TIENDA)) throw falla(400, `Solo puedes anotar gastos de hasta ${DIAS_ATRAS_TIENDA} días atrás. Pídele al Admin.`);
  return f;
}
function categoriaDia(v) {
  const cat = texto(v, 40);
  if (!c.CATEGORIAS_DIA.some((x) => x.id === cat)) throw falla(400, 'Elige qué gasto es (envíos MRW / Zoom, delivery a clientes, papelería, agua u otros)');
  return cat;
}

router.post('/gastos', manejar(async (req, res) => {
  const b = req.body || {};
  const clase = String(b.clase || '');
  const permitidas = req.contab.ver ? ['dia', 'compra', 'otro'] : ['dia', 'compra'];
  if (!permitidas.includes(clase)) throw falla(400, 'Tipo de gasto inválido');
  // El Admin elige cualquier fecha; la tienda, de hoy hasta DIAS_ATRAS_TIENDA días atrás (sin fecha = hoy)
  const fecha = req.contab.ver ? (c.esFecha(b.fecha) ? b.fecha : c.hoy()) : fechaTienda(b.fecha);
  const mes = fecha.slice(0, 7);
  await abierto(mes);
  const categoria = clase === 'dia' ? categoriaDia(b.categoria) : texto(b.categoria, 40);
  const descripcion = texto(b.descripcion);
  if (clase !== 'dia' && !descripcion) throw falla(400, 'Escribe qué se compró o pagó');
  const moneda = monedaValida(b.moneda);
  const monto = montoValido(b.monto);
  const { tasa, tasaCompra } = moneda === 'USDT' ? await tasasUsdt(req) : { tasa: await tasaPara(req, moneda), tasaCompra: null };
  const rows = await sql`INSERT INTO contab_gastos
    (mes, fecha, clase, categoria, descripcion, estado, monto, moneda, tasa, tasa_compra, monto_usd, cuenta, guia, foto_key, nota, creado_por, actualizado_por)
    VALUES (${mes}, ${fecha}, ${clase}, ${categoria}, ${descripcion}, 'pagado', ${monto}, ${moneda}, ${tasa}, ${tasaCompra},
      ${c.aDolares(monto, moneda, tasa, tasaCompra)}, ${cuentaValida(b.cuenta)}, ${texto(b.guia, 60)}, ${texto(b.foto_key, 400)},
      ${texto(b.nota, 500)}, ${req.contab.usuarioId}, ${req.contab.usuarioId})
    RETURNING id`;
  res.status(201).json(await leerGasto(rows[0].id));
}));

// Cierre del día → deliverys pagados (services/cierreDia.js): cada uno queda como gasto "Delivery a clientes" (no resta).
// Misma regla de fechas que un gasto del día a día: la tienda, hasta DIAS_ATRAS_TIENDA días atrás.
router.post('/cierre/deliverys', manejar(async (req, res) => {
  const b = req.body || {};
  if (!c.esFecha(b.fecha)) throw falla(400, 'Fecha inválida');
  const fecha = req.contab.ver ? b.fecha : fechaTienda(b.fecha);
  await abierto(fecha.slice(0, 7));
  const lista = (v) => (Array.isArray(v) ? v.slice(0, 300) : []);
  const tasa = await cuadreDiario.tasaDelDia(sql, fecha) || await c.tasaActiva(sql);
  if (!(tasa > 0)) throw falla(400, 'No hay tasa activa para pasar los Bs a $');
  res.json(await cierreDia.guardarDeliverys(sql, {
    fecha, tasa, quien: { id: req.contab.usuarioId, ver: req.contab.ver },
    asignar: lista(b.asignar), pedidos: lista(b.pedidos), otros: lista(b.otros),
  }));
}));

// Cierre del día → "Hoy no hubo más gastos" (o quitar esa marca)
router.post('/cierre/gastos-listos', manejar(async (req, res) => {
  const b = req.body || {};
  if (!c.esFecha(b.fecha)) throw falla(400, 'Fecha inválida');
  if (typeof b.listos !== 'boolean') throw falla(400, 'Indica si ya están todos los gastos');
  await cierreDia.marcarGastosListos(sql, req.contab.ver ? b.fecha : fechaTienda(b.fecha), b.listos, req.contab.usuarioId);
  res.json({ ok: true });
}));

router.put('/gastos/:id', manejar(async (req, res) => {
  const g = await leerGasto(Number(req.params.id));
  puedeTocar(req, g);
  await abierto(g.mes);
  const b = req.body || {};
  const moneda = b.moneda !== undefined ? monedaValida(b.moneda) : g.moneda;
  const monto = b.monto !== undefined ? montoValido(b.monto) : g.monto;
  const usdt = moneda === 'USDT' ? await tasasUsdt(req, g.moneda === 'USDT' ? g : {}) : null;
  const tasaCompra = usdt ? usdt.tasaCompra : null;
  const tasa = usdt ? usdt.tasa : moneda === 'BS' ? (b.monto !== undefined || b.moneda !== undefined || b.tasa !== undefined || b.estado === 'pagado'
    ? await tasaPara(req, moneda) : g.tasa) : null;
  // La fecha se cambia dentro del mismo mes (la tienda, además, solo hasta DIAS_ATRAS_TIENDA días atrás).
  // Solo el Admin cambia el estado de los mensuales.
  let fecha = g.fecha;
  if (req.contab.ver && b.fecha === null && g.clase === 'mensual') {
    fecha = null; // al volver a "pendiente"
  } else if (b.fecha !== undefined && b.fecha !== g.fecha) {
    if (req.contab.ver) { if (!c.esFecha(b.fecha)) throw falla(400, 'Fecha inválida'); } else fechaTienda(b.fecha);
    if (b.fecha.slice(0, 7) !== g.mes) throw falla(400, 'La fecha debe ser del mismo mes');
    fecha = b.fecha;
  }
  let estado = g.estado;
  if (g.clase === 'mensual' && b.estado !== undefined) {
    if (!['pagado', 'pendiente'].includes(b.estado)) throw falla(400, 'Estado inválido');
    estado = b.estado;
    if (estado === 'pagado' && !fecha) fecha = c.hoy().slice(0, 7) === g.mes ? c.hoy() : `${g.mes}-01`;
  }
  const categoria = g.clase === 'dia' && b.categoria !== undefined ? categoriaDia(b.categoria) : g.categoria;
  const pick = (campo, max) => (b[campo] !== undefined ? texto(b[campo], max) : g[campo]);
  await sql`UPDATE contab_gastos SET
      fecha = ${fecha}, estado = ${estado}, categoria = ${categoria}, descripcion = ${pick('descripcion')},
      monto = ${monto}, moneda = ${moneda}, tasa = ${tasa}, tasa_compra = ${tasaCompra},
      monto_usd = ${c.aDolares(monto, moneda, tasa, tasaCompra)},
      cuenta = ${b.cuenta !== undefined ? cuentaValida(b.cuenta) : g.cuenta}, guia = ${pick('guia', 60)},
      foto_key = ${pick('foto_key', 400)}, nota = ${pick('nota', 500)},
      actualizado_por = ${req.contab.usuarioId}, actualizado_en = NOW()
    WHERE id = ${g.id}`;
  // "Usar este monto también en los próximos meses": cambia la lista mensual
  if (g.clase === 'mensual' && g.mensual_id && b.aplicar_a_lista === true) {
    await sql`UPDATE contab_gastos_mensuales SET monto = ${monto}, moneda = ${moneda},
        nombre = COALESCE(${pick('descripcion')}, nombre), cuenta = ${b.cuenta !== undefined ? cuentaValida(b.cuenta) : g.cuenta},
        actualizado_en = NOW()
      WHERE id = ${g.mensual_id}`;
  }
  res.json(await leerGasto(g.id));
}));

router.delete('/gastos/:id', manejar(async (req, res) => {
  const g = await leerGasto(Number(req.params.id));
  puedeTocar(req, g);
  await abierto(g.mes);
  if (g.clase === 'mensual') throw falla(400, 'Los gastos mensuales no se borran: quítalo de la lista o márcalo pendiente');
  // No se elimina: queda guardado (oculto) con quién y cuándo; el Admin lo ve en "Borrados" y lo puede recuperar
  await sql`UPDATE contab_gastos SET borrado_en = NOW(), borrado_por = ${req.contab.usuarioId} WHERE id = ${g.id}`;
  res.json({ ok: true });
}));

// Recuperar un gasto borrado (solo Admin, mes abierto)
router.post('/gastos/:id/recuperar', manejar(async (req, res) => {
  soloVer(req);
  const rows = await sql`SELECT id, mes FROM contab_gastos WHERE id = ${Number(req.params.id)} AND borrado_en IS NOT NULL`;
  if (!rows.length) throw falla(404, 'Gasto borrado no encontrado');
  await abierto(rows[0].mes);
  await sql`UPDATE contab_gastos SET borrado_en = NULL, borrado_por = NULL, actualizado_por = ${req.contab.usuarioId},
    actualizado_en = NOW() WHERE id = ${rows[0].id}`;
  res.json(await leerGasto(rows[0].id));
}));

// ---------------------------------------------------------------------------
// Lista de gastos mensuales (plantilla que se copia cada mes)
// ---------------------------------------------------------------------------
function tipoMensual(v) {
  const t = String(v || 'fijo');
  if (!c.TIPOS_MENSUAL.includes(t)) throw falla(400, 'Tipo inválido');
  return t;
}

function diaPago(v) {
  const d = Number(v);
  return Number.isInteger(d) && d >= 1 && d <= 31 ? d : null;
}

router.get('/mensuales', manejar(async (req, res) => {
  soloVer(req);
  const rows = await sql`SELECT * FROM contab_gastos_mensuales WHERE activo = TRUE ORDER BY orden, id`;
  res.json(rows.map((r) => ({ ...r, monto: Number(r.monto) })));
}));

router.post('/mensuales', manejar(async (req, res) => {
  soloVer(req);
  const b = req.body || {};
  const nombre = texto(b.nombre, 120);
  if (!nombre) throw falla(400, 'Escribe el nombre del gasto');
  const mes = leerMes(b.mes);
  await abierto(mes);
  const moneda = monedaValida(b.moneda);
  const monto = Number.isFinite(num(b.monto)) && num(b.monto) >= 0 ? Math.round(num(b.monto) * 100) / 100 : 0;
  const orden = await sql`SELECT COALESCE(MAX(orden), 0) + 1 AS n FROM contab_gastos_mensuales`;
  const rows = await sql`INSERT INTO contab_gastos_mensuales (nombre, tipo, monto, moneda, cuenta, orden, desde_mes, grupo, dia_pago)
    VALUES (${nombre}, ${tipoMensual(b.tipo)}, ${monto}, ${moneda}, ${cuentaValida(b.cuenta)}, ${orden[0].n}, ${mes},
      ${texto(b.grupo, 60)}, ${diaPago(b.dia_pago)})
    RETURNING *`;
  await c.copiarMensuales(sql, mes);
  res.status(201).json({ ...rows[0], monto: Number(rows[0].monto) });
}));

router.put('/mensuales/:id', manejar(async (req, res) => {
  soloVer(req);
  const id = Number(req.params.id);
  const actual = await sql`SELECT * FROM contab_gastos_mensuales WHERE id = ${id}`;
  if (!actual.length) throw falla(404, 'Gasto mensual no encontrado');
  const a = actual[0];
  const b = req.body || {};
  const rows = await sql`UPDATE contab_gastos_mensuales SET
      nombre = ${b.nombre !== undefined ? (texto(b.nombre, 120) || a.nombre) : a.nombre},
      tipo = ${b.tipo !== undefined ? tipoMensual(b.tipo) : a.tipo},
      monto = ${b.monto !== undefined && Number.isFinite(num(b.monto)) && num(b.monto) >= 0 ? num(b.monto) : a.monto},
      moneda = ${b.moneda !== undefined ? monedaValida(b.moneda) : a.moneda},
      cuenta = ${b.cuenta !== undefined ? cuentaValida(b.cuenta) : a.cuenta},
      orden = ${Number.isInteger(b.orden) ? b.orden : a.orden},
      grupo = ${b.grupo !== undefined ? texto(b.grupo, 60) : a.grupo},
      dia_pago = ${b.dia_pago !== undefined ? diaPago(b.dia_pago) : a.dia_pago},
      actualizado_en = NOW()
    WHERE id = ${id} RETURNING *`;
  res.json({ ...rows[0], monto: Number(rows[0].monto) });
}));

// Quitar de la lista: deja de copiarse y se borra lo que estaba pendiente en meses abiertos desde este mes
router.delete('/mensuales/:id', manejar(async (req, res) => {
  soloVer(req);
  const id = Number(req.params.id);
  const desde = leerMes(req.query.mes);
  await sql`UPDATE contab_gastos_mensuales SET activo = FALSE, actualizado_en = NOW() WHERE id = ${id}`;
  await sql`DELETE FROM contab_gastos g
    WHERE g.mensual_id = ${id} AND g.estado = 'pendiente' AND g.mes >= ${desde}
      AND NOT EXISTS (SELECT 1 FROM contab_meses m WHERE m.mes = g.mes AND m.cerrado = TRUE)`;
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Empleados y sueldos semanales
// ---------------------------------------------------------------------------
router.get('/empleados', manejar(async (req, res) => {
  soloVer(req);
  const rows = await sql`SELECT id, nombre, sueldo_semanal, cuenta, activo, TO_CHAR(desde, 'YYYY-MM-DD') AS desde
    FROM contab_empleados ORDER BY activo DESC, nombre`;
  res.json(rows.map((r) => ({ ...r, sueldo_semanal: Number(r.sueldo_semanal) })));
}));

router.post('/empleados', manejar(async (req, res) => {
  soloVer(req);
  const b = req.body || {};
  const nombre = texto(b.nombre, 80);
  if (!nombre) throw falla(400, 'Escribe el nombre');
  const desde = c.esFecha(b.desde) ? b.desde : null;
  const rows = await sql`INSERT INTO contab_empleados (nombre, sueldo_semanal, cuenta, desde)
    VALUES (${nombre}, ${montoValido(b.sueldo_semanal)}, ${cuentaValida(b.cuenta)}, ${desde}) RETURNING id`;
  res.status(201).json({ id: rows[0].id });
}));

router.put('/empleados/:id', manejar(async (req, res) => {
  soloVer(req);
  const id = Number(req.params.id);
  const actual = await sql`SELECT * FROM contab_empleados WHERE id = ${id}`;
  if (!actual.length) throw falla(404, 'Empleado no encontrado');
  const a = actual[0];
  const b = req.body || {};
  await sql`UPDATE contab_empleados SET
      nombre = ${b.nombre !== undefined ? (texto(b.nombre, 80) || a.nombre) : a.nombre},
      sueldo_semanal = ${b.sueldo_semanal !== undefined ? montoValido(b.sueldo_semanal) : a.sueldo_semanal},
      cuenta = ${b.cuenta !== undefined ? cuentaValida(b.cuenta) : a.cuenta},
      activo = ${typeof b.activo === 'boolean' ? b.activo : a.activo},
      desde = ${b.desde !== undefined ? (c.esFecha(b.desde) ? b.desde : null) : a.desde}
    WHERE id = ${id}`;
  res.json({ ok: true });
}));

// Pagar (o corregir) el sueldo de una semana
router.post('/sueldos', manejar(async (req, res) => {
  soloVer(req);
  const b = req.body || {};
  const empleadoId = Number(b.empleado_id);
  const emp = await sql`SELECT * FROM contab_empleados WHERE id = ${empleadoId}`;
  if (!emp.length) throw falla(404, 'Empleado no encontrado');
  if (!c.esFecha(b.semana_inicio)) throw falla(400, 'Indica la semana');
  const lunes = c.lunesDe(b.semana_inicio);
  const mes = b.mes ? leerMes(b.mes) : c.mesDeSemana(lunes);
  await abierto(mes);
  const anterior = await sql`SELECT mes FROM contab_sueldos WHERE empleado_id = ${empleadoId} AND semana_inicio = ${lunes}`;
  if (anterior.length && anterior[0].mes !== mes) await abierto(anterior[0].mes);
  // En USDT llega monto_usdt (y a cuántos Bs se compraron); en $ o Bs, monto_usd
  const montoUsdt = b.monto_usdt !== undefined && b.monto_usdt !== null ? montoValido(b.monto_usdt) : null;
  const usdt = montoUsdt ? await tasasUsdt(req) : null;
  const montoUsd = usdt ? c.aDolares(montoUsdt, 'USDT', usdt.tasa, usdt.tasaCompra) : b.monto_usd !== undefined ? montoValido(b.monto_usd) : Number(emp[0].sueldo_semanal);
  const cuenta = b.cuenta !== undefined ? cuentaValida(b.cuenta) : emp[0].cuenta;
  const enBs = c.CUENTAS.find((x) => x.id === cuenta)?.moneda === 'BS';
  if (usdt && enBs) throw falla(400, 'Elige la cuenta de USDT de donde salió');
  const tasa = usdt ? usdt.tasa : enBs ? await tasaPara(req, 'BS') : null;
  const fechaPago = c.esFecha(b.fecha_pago) ? b.fecha_pago : c.hoy();
  const rows = await sql`INSERT INTO contab_sueldos
      (empleado_id, semana_inicio, mes, monto_usd, tasa, monto_bs, monto_usdt, tasa_compra, cuenta, fecha_pago, foto_key, nota, creado_por)
    VALUES (${empleadoId}, ${lunes}, ${mes}, ${montoUsd}, ${tasa}, ${enBs ? Math.round(montoUsd * tasa * 100) / 100 : null},
      ${montoUsdt}, ${usdt ? usdt.tasaCompra : null},
      ${cuenta}, ${fechaPago}, ${texto(b.foto_key, 400)}, ${texto(b.nota, 500)}, ${req.contab.usuarioId})
    ON CONFLICT (empleado_id, semana_inicio) DO UPDATE SET
      mes = EXCLUDED.mes, monto_usd = EXCLUDED.monto_usd, tasa = EXCLUDED.tasa, monto_bs = EXCLUDED.monto_bs,
      monto_usdt = EXCLUDED.monto_usdt, tasa_compra = EXCLUDED.tasa_compra,
      cuenta = EXCLUDED.cuenta, fecha_pago = EXCLUDED.fecha_pago, foto_key = EXCLUDED.foto_key, nota = EXCLUDED.nota
    RETURNING id`;
  res.status(201).json({ id: rows[0].id, mes });
}));

router.delete('/sueldos/:id', manejar(async (req, res) => {
  soloVer(req);
  const id = Number(req.params.id);
  const rows = await sql`SELECT mes FROM contab_sueldos WHERE id = ${id}`;
  if (!rows.length) throw falla(404, 'Pago no encontrado');
  await abierto(rows[0].mes);
  await sql`DELETE FROM contab_sueldos WHERE id = ${id}`;
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Corregir si un recargo de un pedido es delivery (no suma) o no (suma). No cambia el pedido.
// ---------------------------------------------------------------------------
router.put('/recargos/:id', manejar(async (req, res) => {
  soloVer(req);
  const id = Number(req.params.id);
  const { delivery } = req.body || {};
  if (!Number.isInteger(id) || typeof delivery !== 'boolean') throw falla(400, 'Indica si el recargo es delivery o no');
  const rows = await sql`SELECT TO_CHAR(COALESCE(pv.completado_en, pv.fecha), 'YYYY-MM') AS mes
    FROM pedido_venta_ajustes a JOIN pedidos_venta pv ON pv.id = a.pedido_venta_id
    WHERE a.id = ${id} AND a.tipo = 'recargo'`;
  if (!rows.length) throw falla(404, 'Recargo no encontrado');
  await abierto(rows[0].mes);
  await sql`INSERT INTO contab_recargos (ajuste_id, delivery, usuario_id) VALUES (${id}, ${delivery}, ${req.contab.usuarioId})
    ON CONFLICT (ajuste_id) DO UPDATE SET delivery = EXCLUDED.delivery, usuario_id = EXCLUDED.usuario_id, actualizado_en = NOW()`;
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Otros ingresos (aporte de capital, etc.)
// ---------------------------------------------------------------------------
router.post('/ingresos', manejar(async (req, res) => {
  soloVer(req);
  const b = req.body || {};
  const fecha = c.esFecha(b.fecha) ? b.fecha : c.hoy();
  const mes = fecha.slice(0, 7);
  await abierto(mes);
  const concepto = texto(b.concepto, 120);
  if (!concepto) throw falla(400, 'Escribe el concepto');
  const moneda = monedaValida(b.moneda);
  const monto = montoValido(b.monto);
  const tasa = await tasaPara(req, moneda);
  const rows = await sql`INSERT INTO contab_ingresos (mes, fecha, concepto, monto, moneda, tasa, monto_usd, cuenta, nota, creado_por)
    VALUES (${mes}, ${fecha}, ${concepto}, ${monto}, ${moneda}, ${tasa}, ${c.aDolares(monto, moneda, tasa)},
      ${cuentaValida(b.cuenta)}, ${texto(b.nota, 500)}, ${req.contab.usuarioId}) RETURNING id`;
  res.status(201).json({ id: rows[0].id });
}));

router.put('/ingresos/:id', manejar(async (req, res) => {
  soloVer(req);
  const id = Number(req.params.id);
  const rows = await sql`SELECT *, TO_CHAR(fecha, 'YYYY-MM-DD') AS fecha_txt FROM contab_ingresos WHERE id = ${id}`;
  if (!rows.length) throw falla(404, 'Ingreso no encontrado');
  const a = rows[0];
  await abierto(a.mes);
  const b = req.body || {};
  const fechaTxt = c.esFecha(b.fecha) ? b.fecha : a.fecha_txt;
  if (fechaTxt.slice(0, 7) !== a.mes) throw falla(400, 'La fecha debe ser del mismo mes');
  const moneda = b.moneda !== undefined ? monedaValida(b.moneda) : a.moneda;
  const monto = b.monto !== undefined ? montoValido(b.monto) : Number(a.monto);
  const tasa = moneda === 'BS' ? await tasaPara(req, moneda) : null;
  await sql`UPDATE contab_ingresos SET fecha = ${fechaTxt},
      concepto = ${b.concepto !== undefined ? (texto(b.concepto, 120) || a.concepto) : a.concepto},
      monto = ${monto}, moneda = ${moneda}, tasa = ${tasa}, monto_usd = ${c.aDolares(monto, moneda, tasa)},
      cuenta = ${b.cuenta !== undefined ? cuentaValida(b.cuenta) : a.cuenta},
      nota = ${b.nota !== undefined ? texto(b.nota, 500) : a.nota}
    WHERE id = ${id}`;
  res.json({ ok: true });
}));

router.delete('/ingresos/:id', manejar(async (req, res) => {
  soloVer(req);
  const id = Number(req.params.id);
  const rows = await sql`SELECT mes FROM contab_ingresos WHERE id = ${id}`;
  if (!rows.length) throw falla(404, 'Ingreso no encontrado');
  await abierto(rows[0].mes);
  await sql`DELETE FROM contab_ingresos WHERE id = ${id}`;
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Préstamo y cierre de mes
// ---------------------------------------------------------------------------
router.get('/config', manejar(async (req, res) => {
  soloVer(req);
  res.json(await c.leerConfig(sql));
}));

router.put('/config', manejar(async (req, res) => {
  soloVer(req);
  const b = req.body || {};
  const valores = {};
  for (const clave of ['prestamo_total', 'prestamo_cuota']) {
    if (b[clave] !== undefined) {
      const v = num(b[clave]);
      if (!Number.isFinite(v) || v < 0) throw falla(400, 'Monto inválido');
      valores[clave] = Math.round(v * 100) / 100;
    }
  }
  if (b.prestamo_nombre !== undefined) valores.prestamo_nombre = texto(b.prestamo_nombre, 80) || 'Préstamo';
  for (const [clave, valor] of Object.entries(valores)) {
    await sql`INSERT INTO contab_config (clave, valor) VALUES (${clave}, ${JSON.stringify(valor)}::jsonb)
      ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, actualizado_en = NOW()`;
  }
  res.json(await c.leerConfig(sql));
}));

// Porcentaje que cobra Bancamiga por pago móvil, desde una fecha (lo anterior no cambia)
router.put('/comision-banco', manejar(async (req, res) => {
  soloVer(req);
  const pct = num(req.body?.pct);
  const desde = String(req.body?.desde || '');
  if (req.body?.pct == null || !Number.isFinite(pct) || pct < 0 || pct > 20) throw falla(400, 'Escribe un porcentaje entre 0 y 20');
  if (!c.esFecha(desde)) throw falla(400, 'Elige desde qué día');
  if (desde < comisionBanco.DESDE) throw falla(400, 'La comisión se cuenta desde el 1 de diciembre de 2026');
  await abierto(desde.slice(0, 7));
  res.json({ tramos: await comisionBanco.guardarPorcentaje(sql, await c.leerConfig(sql), pct, desde) });
}));

// ---------------------------------------------------------------------------
// Costo por frasco (tasa de pesos, precios de Timaran, receta por tamaño)
// ---------------------------------------------------------------------------
router.get('/costos', manejar(async (req, res) => {
  soloVer(req);
  res.json(await costoFrasco.vista(sql));
}));

router.put('/costos', manejar(async (req, res) => {
  soloVer(req);
  res.json(await costoFrasco.guardarYAplicar(sql, req.body, req.contab.usuarioId));
}));

router.post('/meses/:mes/cerrar', manejar(async (req, res) => {
  soloVer(req);
  const mes = leerMes(req.params.mes);
  if (mes > c.mesActual()) throw falla(400, 'No se puede cerrar un mes que no ha empezado');
  const r = await c.resumenMes(sql, mes);
  const foto = { ...r.cifras, indicadores: r.indicadores };
  await sql`INSERT INTO contab_meses (mes, cerrado, cerrado_en, cerrado_por, resumen)
    VALUES (${mes}, TRUE, NOW(), ${req.contab.usuarioId}, ${JSON.stringify(foto)}::jsonb)
    ON CONFLICT (mes) DO UPDATE SET cerrado = TRUE, cerrado_en = NOW(), cerrado_por = EXCLUDED.cerrado_por, resumen = EXCLUDED.resumen`;
  res.json({ ok: true, mes, cerrado: true });
}));

router.post('/meses/:mes/reabrir', manejar(async (req, res) => {
  soloVer(req);
  const mes = leerMes(req.params.mes);
  await sql`UPDATE contab_meses SET cerrado = FALSE WHERE mes = ${mes}`;
  res.json({ ok: true, mes, cerrado: false });
}));

module.exports = router;
