const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { neon } = require('@neondatabase/serverless');
const sql = neon(process.env.DATABASE_URL);
const { sendTextMessage, formatOrderNotificationMessage } = require('../services/waha');
const { resolveClienteFromBody } = require('./clientes');
const { getAgotadoProductIds, getFormulaIdsSinEsencia, getEsenciasQueNoAlcanzan } = require('../services/productosAgotados');
const { faltanSieteMl, avisoSieteMl } = require('../services/minimoSieteMl');
const {
  normalizeCodigo,
  validarCupon,
  calcularDescuento,
  registrarUsoCupon,
} = require('../services/cupones');
const {
  calculateCommission,
  calculateCommissionableBase,
} = require('../services/influencerCommissions');
const { normalizeOrderFulfillment } = require('../services/orderFulfillment');
const { ensureSucursalesTable, sql: branchSql } = require('../services/sucursales');
const { asegurarColumnaSet, limpiarSetEtiqueta } = require('../services/setEtiqueta');
const { nombresParaCliente } = require('../services/nombrePerfumeCliente');
const { regalosPara, guardarRegalos } = require('../services/regaloRollon');
const {
  obtenerConfigDescuentoMayor,
  calcularDescuentoMayor,
  elegirDescuento,
  lineasDelPedido,
  reglasParaGuardar,
} = require('../services/descuentoMayor');

// Endpoint de solo lectura para la bandeja de seguimiento de la asesora.
// La clave compartida vive únicamente en Dokploy; nunca se envía al navegador.
function validarClaveAsesora(req, res, next) {
  const configurada = String(process.env.MIRRA_ASESORA_PEDIDOS_KEY || '');
  const enviada = String(req.get('x-mirra-asesora-key') || '');
  if (!configurada) return res.status(503).json({ error: 'Seguimiento de pedidos no configurado' });
  const a = Buffer.from(configurada);
  const b = Buffer.from(enviada);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);
  return next();
}

let ajustesSeguimientoAsegurados = false;
async function asegurarAjustesSeguimiento() {
  if (ajustesSeguimientoAsegurados) return;
  await sql`
    CREATE TABLE IF NOT EXISTS pedido_venta_ajustes (
      id SERIAL PRIMARY KEY,
      pedido_venta_id INT NOT NULL,
      tipo VARCHAR(20) NOT NULL,
      modo VARCHAR(20) NOT NULL,
      valor NUMERIC NOT NULL,
      motivo TEXT NOT NULL,
      created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT NOW()
    )
  `;
  ajustesSeguimientoAsegurados = true;
}

router.get('/seguimiento-asesora', validarClaveAsesora, async (req, res) => {
  try {
    const pedidos = await sql`
      SELECT pv.id, pv.estado, pv.nombre_cliente, pv.telefono, pv.fecha,
        COALESCE(
          json_agg(json_build_object(
            'producto_nombre', COALESCE(pvp.nombre_producto, prod.nombre),
            'cantidad', pvp.cantidad
          )) FILTER (WHERE pvp.id IS NOT NULL),
          '[]'::json
        ) AS productos
      FROM pedidos_venta pv
      LEFT JOIN pedido_venta_productos pvp ON pvp.pedido_venta_id = pv.id
      LEFT JOIN productos prod ON prod.id = pvp.producto_id
      WHERE pv.estado = 'Pendiente'
      GROUP BY pv.id
      ORDER BY pv.fecha DESC NULLS LAST, pv.id DESC
    `;
    return res.json((pedidos || []).map((p) => ({
      id: p.id,
      estado: p.estado,
      nombre_cliente: p.nombre_cliente,
      telefono: p.telefono,
      fecha: p.fecha,
      productos: p.productos || [],
    })));
  } catch (e) {
    console.error('Error listando pedidos para seguimiento de la asesora:', e);
    return res.status(500).json({ error: 'No se pudieron consultar los pedidos' });
  }
});

router.get('/seguimiento-asesora/:id', validarClaveAsesora, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Número de pedido inválido' });
  const normalizarTelefono = (valor) => {
    let n = String(valor || '').replace(/\D/g, '');
    if (n.startsWith('00')) n = n.slice(2);
    if (n.length === 11 && n.startsWith('0')) n = `58${n.slice(1)}`;
    else if (n.length === 10 && /^[234]/.test(n)) n = `58${n}`;
    return /^\d{8,15}$/.test(n) ? n : '';
  };
  const telefonoChat = normalizarTelefono(req.query.telefono);
  if (!telefonoChat) return res.status(404).json({ error: 'No encontramos ese pedido asociado a este chat' });
  try {
    await asegurarAjustesSeguimiento();
    const rows = await sql`
      SELECT pv.id, pv.estado, pv.telefono, pv.tipo_entrega, pv.tasa_cambio_monto, pv.descuento_cupon, pv.descuento_mayor,
        COALESCE((
          SELECT SUM(COALESCE(pvp.precio_venta, 0) * COALESCE(pvp.cantidad, 0))
          FROM pedido_venta_productos pvp WHERE pvp.pedido_venta_id = pv.id
        ), 0) AS subtotal_usd,
        (SELECT tc.monto FROM tasas_cambio tc WHERE tc.activo = TRUE ORDER BY tc.id DESC LIMIT 1) AS tasa_actual,
        (SELECT tc.simbolo FROM tasas_cambio tc WHERE tc.activo = TRUE ORDER BY tc.id DESC LIMIT 1) AS tasa_simbolo,
        (SELECT COUNT(*) FROM pagos pg WHERE pg.pedido_venta_id = pv.id) AS pagos_registrados
      FROM pedidos_venta pv
      WHERE pv.id = ${id}
      LIMIT 1
    `;
    const pedido = rows?.[0];
    if (!pedido) return res.status(404).json({ error: 'No encontramos ese pedido' });
    if (normalizarTelefono(pedido.telefono) !== telefonoChat) return res.status(404).json({ error: 'No encontramos ese pedido asociado a este chat' });
    if (String(pedido.estado || '').toLowerCase() !== 'pendiente' || Number(pedido.pagos_registrados) > 0
      || String(pedido.tipo_entrega || '').toLowerCase() === 'delivery') {
      return res.json({ puede_responder: false, estado: pedido.estado, pagos_registrados: Number(pedido.pagos_registrados) });
    }

    const ajustes = await sql`
      SELECT tipo, modo, valor FROM pedido_venta_ajustes WHERE pedido_venta_id = ${id} ORDER BY created_at ASC, id ASC
    `;
    const redondear = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const subtotal = redondear(pedido.subtotal_usd);
    let descuentos = redondear(Number(pedido.descuento_cupon || 0) + Number(pedido.descuento_mayor || 0));
    let recargos = 0;
    for (const ajuste of ajustes || []) {
      const valor = Number(ajuste.valor || 0);
      const aplicado = String(ajuste.modo || '').toLowerCase() === 'porcentaje'
        ? redondear(subtotal * valor / 100)
        : redondear(valor);
      if (String(ajuste.tipo || '').toLowerCase() === 'descuento') descuentos = redondear(descuentos + aplicado);
      if (String(ajuste.tipo || '').toLowerCase() === 'recargo') recargos = redondear(recargos + aplicado);
    }
    const totalUsd = Math.max(0, redondear(subtotal - descuentos + recargos));
    const tasa = Number(pedido.tasa_actual || pedido.tasa_cambio_monto || 0);
    if (!(tasa > 0)) return res.json({ puede_responder: false, motivo: 'No hay una tasa vigente para calcular el monto en bolívares.' });
    const totalBs = redondear(totalUsd * tasa);
    const formato = (n) => Number(n).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return res.json({
      puede_responder: true,
      pedido_id: pedido.id,
      total_usd: totalUsd,
      total_usd_texto: `$${formato(totalUsd)}`,
      tasa,
      tasa_simbolo: pedido.tasa_simbolo || 'Bs',
      total_bs: totalBs,
      total_bs_texto: `${pedido.tasa_simbolo || 'Bs'} ${formato(totalBs)}`,
    });
  } catch (e) {
    console.error('Error consultando monto actual para la asesora:', e);
    return res.status(500).json({ error: 'No se pudo consultar el monto actual del pedido' });
  }
});

function formatOrderWhatsappNotificationPayload(pedido) {
  return {
    id: pedido.id,
    nombre_cliente: pedido.nombre_cliente,
    telefono: pedido.telefono,
    total: pedido.total,
    tasa_cambio_monto: pedido.tasa_cambio_monto,
    cupon_codigo: pedido.cupon_codigo,
    descuento_cupon: pedido.descuento_cupon,
    descuento_mayor: pedido.descuento_mayor,
    descuento_mayor_porcentaje: pedido.descuento_mayor_porcentaje,
    items: Array.isArray(pedido.productos)
      ? pedido.productos.map((p) => ({
        name: p.producto_nombre,
        quantity: Number(p.cantidad || 0),
        unitPrice: p.precio_venta,
        subtotal: p.subtotal,
      }))
      : [],
  };
}

async function notifyOrderCreatedByWhatsapp(pedido) {
  try {
    const order = formatOrderWhatsappNotificationPayload(pedido);
    const to = order.telefono;
    if (!to) return;
    const message = formatOrderNotificationMessage(order);
    await sendTextMessage({
      to,
      text: message,
      meta: { type: 'order-notification', orderId: pedido?.id || null },
    });
  } catch (error) {
    console.warn('[whatsapp] Error enviando alerta de nuevo pedido:', error.message);
  }
}

// Cantidad de una línea: número entero de 1 en adelante (acepta "2" como texto, no "-1", "0" ni "0,5")
function cantidadValida(valor) {
  if (valor == null || valor === '' || typeof valor === 'boolean') return false;
  const n = Number(valor);
  return Number.isInteger(n) && n >= 1;
}

function validarPedido(body) {
  // Para pedidos públicos `cliente_id` es opcional (puede venir null/0).
  if (body.cliente_id != null && body.cliente_id !== '' && isNaN(Number(body.cliente_id)))
    return 'ID de cliente inválido';
  if (body.entrega != null) {
    if (!String(body.nombre_cliente || '').trim()) return 'nombre_cliente requerido';
    if (!String(body.telefono || '').trim()) return 'telefono requerido';
    if (!String(body.cedula || '').trim()) return 'cedula requerida';
    if (!/^\d{11,}$/.test(String(body.telefono).trim())) {
      return 'teléfono debe contener al menos 11 dígitos numéricos';
    }
  }
  // Aceptamos compatiblemente `productos` o `lineas` como nombre del array enviado desde el front
  const productosArray = Array.isArray(body.productos)
    ? body.productos
    : Array.isArray(body.lineas)
      ? body.lineas
      : null;
  if (!Array.isArray(productosArray) || productosArray.length === 0)
    return 'Productos (array `productos` o `lineas`) requeridos';
  for (const p of productosArray) {
    if (!p.producto_id || isNaN(Number(p.producto_id))) return 'ID de producto requerido';
    // Solo cantidades enteras de 1 en adelante: con -1 o 0,5 alguien podía bajar el total del pedido
    if (!cantidadValida(p.cantidad)) return 'Cantidad inválida';
  }
  // estado es opcional para pedidos públicos (se fuerza a 'Pendiente' en la inserción)
  if (body.estado != null && !['Pendiente', 'Enviado', 'Completado'].includes(body.estado))
    return 'Estado inválido';
  // La tasa que manda la tienda ya no se usa (siempre se toma la activa), así que no se revisa
  // El cupón es opcional; si viene debe ser un código no vacío
  if (body.cupon_codigo != null && body.cupon_codigo !== '' && !normalizeCodigo(body.cupon_codigo))
    return 'cupon_codigo inválido';
  if (body.entrega != null) {
    const fulfillment = normalizeOrderFulfillment(body.entrega);
    if (fulfillment.error) return fulfillment.error;
  }
  return null;
}

// Endpoint público para crear pedidos de venta (no requiere token)
router.post('/', async (req, res) => {
  console.log('Public POST /api/pedidos-venta body:', req.body);
  const error = validarPedido(req.body);
  if (error) return res.status(400).json({ error });
  try {
    // Asegurar columnas de snapshot por si la migración no se ejecutó en este entorno
    try {
      await sql`ALTER TABLE pedido_venta_productos ADD COLUMN IF NOT EXISTS costo_unitario NUMERIC;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE pedido_venta_productos ADD COLUMN IF NOT EXISTS precio_venta NUMERIC;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE pedido_venta_productos ADD COLUMN IF NOT EXISTS nombre_producto TEXT;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE pedido_venta_productos ADD COLUMN IF NOT EXISTS formula_id INT;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE pedido_venta_productos ADD COLUMN IF NOT EXISTS formula_nombre TEXT;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE pedido_venta_productos ADD COLUMN IF NOT EXISTS orden_produccion_id INT;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE pedido_venta_productos ADD COLUMN IF NOT EXISTS produccion_creada BOOLEAN DEFAULT FALSE;`;
    } catch (e) { }
    // Etiqueta del Set toda ocasión (para mostrar el pedido agrupado)
    await asegurarColumnaSet();
    // Columnas de cupón en pedidos_venta (por si la migración no se ejecutó en este entorno)
    try {
      await sql`ALTER TABLE pedidos_venta ADD COLUMN IF NOT EXISTS cupon_id INTEGER;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE pedidos_venta ADD COLUMN IF NOT EXISTS cupon_codigo TEXT;`;
    } catch (e) { }
    try {
      await sql`ALTER TABLE pedidos_venta ADD COLUMN IF NOT EXISTS descuento_cupon NUMERIC(12, 2) NOT NULL DEFAULT 0;`;
    } catch (e) { }
    await sql`ALTER TABLE pedidos_venta ADD COLUMN IF NOT EXISTS tipo_entrega TEXT;`;
    await sql`ALTER TABLE pedidos_venta ADD COLUMN IF NOT EXISTS datos_entrega JSONB NOT NULL DEFAULT '{}'::jsonb;`;
    // Note: no legacy tamano columns required here.
    const { cliente_id, estado, nombre_cliente, telefono, cedula } = req.body;
    // Compatibilidad: aceptar `productos` o `lineas`
    const productos = Array.isArray(req.body.productos)
      ? req.body.productos
      : Array.isArray(req.body.lineas)
        ? req.body.lineas
        : [];
    const fulfillmentInput = req.body.entrega == null ? null : normalizeOrderFulfillment(req.body.entrega).value;
    let fulfillmentDetails = fulfillmentInput;
    if (fulfillmentInput?.tipo === 'tienda') {
      await ensureSucursalesTable();
      const branchRows = await branchSql`
        SELECT id, nombre, direccion
        FROM sucursales
        WHERE id = ${fulfillmentInput.sucursal_id} AND activa = TRUE
        LIMIT 1
      `;
      if (!branchRows.length) {
        return res.status(400).json({ error: 'La sucursal elegida ya no está disponible' });
      }
      fulfillmentDetails = {
        ...fulfillmentInput,
        sucursal_nombre: branchRows[0].nombre,
        sucursal_direccion: branchRows[0].direccion,
      };
    }

    // Validar el cupón en el servidor: el cliente nunca decide el monto del descuento
    const cuponCodigo = normalizeCodigo(req.body.cupon_codigo);
    let cuponAplicado = null;
    if (cuponCodigo) {
      const resultadoCupon = await validarCupon(cuponCodigo);
      if (!resultadoCupon.ok) {
        // 400: el cupón viene en el cuerpo de la petición y no se pudo aplicar
        return res.status(400).json({ error: resultadoCupon.error, cupon_invalido: true });
      }
      cuponAplicado = resultadoCupon.cupon;
    }

    // No se aceptan perfumes ocultos de la tienda ni tamaños desactivados, aunque sigan en el
    // carrito guardado del cliente (el panel usa otra ruta y no pasa por aquí).
    const idsPedidos = [...new Set(productos.map((p) => Number(p.producto_id)))];
    const idsFormPedidas = [...new Set(productos.map((p) => Number(p.formula_id)).filter((n) => Number.isInteger(n) && n > 0))];
    const filasProd = await sql`SELECT id, nombre, COALESCE(visible_en_catalogo, TRUE) AS visible FROM productos WHERE id = ANY(${idsPedidos})`;
    const filasForm = idsFormPedidas.length
      ? await sql`SELECT id, nombre, producto_terminado_id, COALESCE(activo, FALSE) AS activo FROM formulas WHERE id = ANY(${idsFormPedidas})`
      : [];
    const prodPorId = new Map((filasProd || []).map((r) => [Number(r.id), r]));
    const formPorId = new Map((filasForm || []).map((r) => [Number(r.id), r]));
    const noDisponibles = productos.filter((p) => {
      const prod = prodPorId.get(Number(p.producto_id));
      if (!prod || !prod.visible) return true;
      const fid = Number(p.formula_id);
      if (!(Number.isInteger(fid) && fid > 0)) return false;
      const f = formPorId.get(fid);
      return !f || !f.activo || Number(f.producto_terminado_id) !== Number(p.producto_id);
    });
    if (noDisponibles.length > 0) {
      const nombres = await nombresParaCliente(sql, noDisponibles);
      return res.status(400).json({
        error: `Ya no está disponible: ${nombres.join(', ')}. Quítalo del carrito para continuar.`,
        productos_no_disponibles: [...new Set(noDisponibles.map((p) => Number(p.producto_id)))],
      });
    }

    // No se aceptan tamaños sin esencia suficiente, aunque estén en el carrito.
    // Cada línea se revisa por su presentación (formula_id); si no trae, por el perfume completo.
    const idsProducto = productos.map((p) => p.producto_id);
    const formulasSinEsencia = await getFormulaIdsSinEsencia(idsProducto);
    const agotados = await getAgotadoProductIds(idsProducto);
    const lineasSinEsencia = productos.filter((p) => {
      const fid = Number(p.formula_id);
      return Number.isInteger(fid) && fid > 0 ? formulasSinEsencia.has(fid) : agotados.has(Number(p.producto_id));
    });
    if (lineasSinEsencia.length > 0) {
      const idsF = [...new Set(lineasSinEsencia.map((p) => Number(p.formula_id)).filter((n) => Number.isInteger(n) && n > 0))];
      const idsP = [...new Set(lineasSinEsencia.map((p) => Number(p.producto_id)))];
      const lista = await nombresParaCliente(sql, lineasSinEsencia);
      return res.status(400).json({
        error: `Ya no queda esencia para: ${lista.join(', ')}. Quítalo del carrito o elige otro tamaño para continuar.`,
        productos_agotados: idsP,
        formulas_agotadas: idsF,
      });
    }

    // Todo el pedido junto: la esencia que piden todas las líneas (p. ej. 2 de 50 ml, o 50 ml + 30 ml
    // del mismo perfume) no puede pasar de lo que queda
    const noAlcanzan = await getEsenciasQueNoAlcanzan(productos);
    if (noAlcanzan.length > 0) {
      const idsF = [...new Set(noAlcanzan.flatMap((x) => x.formulas))];
      // Perfume de cada esencia que no alcanza (sin tamaño: la esencia es la misma para todos)
      const lineasPerfume = productos.filter((p) => idsF.includes(Number(p.formula_id))).map((p) => ({ producto_id: p.producto_id }));
      const nombres = lineasPerfume.length
        ? await nombresParaCliente(sql, lineasPerfume)
        : [...new Set(noAlcanzan.map((x) => x.nombre).filter(Boolean))];
      return res.status(400).json({
        error: `No queda esencia suficiente para la cantidad pedida de: ${nombres.join(', ')}. Baja la cantidad o elige otro tamaño para continuar.`,
        formulas_sin_esencia_suficiente: idsF,
      });
    }

    // Mínimo de 4 perfumes de 7 ml si el pedido no trae ninguno de 30 ml o más (el tamaño sale de la fórmula)
    const idsFormula = [...new Set(productos.map((p) => Number(p.formula_id)).filter((n) => Number.isInteger(n) && n > 0))];
    if (idsFormula.length > 0) {
      const formulas = await sql`SELECT id, nombre FROM formulas WHERE id = ANY(${idsFormula})`;
      const nombrePorId = new Map((formulas || []).map((f) => [Number(f.id), f.nombre]));
      const faltan = faltanSieteMl(productos.map((p) => ({ nombre: nombrePorId.get(Number(p.formula_id)), cantidad: p.cantidad })));
      if (faltan > 0) return res.status(400).json({ error: avisoSieteMl(faltan), faltan_7ml: faltan });
    }

    // Campaña "Sube de tamaño": roll-on de 7 ml de regalo por cada 100 ml (se calcula con la esencia que sobra).
    // Si falla, el pedido se crea igual, sin regalo.
    const regalos = await regalosPara(productos).catch((e) => {
      console.error('[regalo] No se pudo calcular el roll-on de regalo:', e.message || e);
      return [];
    });

    const resolvedCliente = await resolveClienteFromBody(req.body);
    const clienteIdValue =
      resolvedCliente && resolvedCliente.cliente_id != null ? Number(resolvedCliente.cliente_id) : null;
    const forcedEstado = 'Pendiente';
    // Capturar IP y User-Agent para trazabilidad
    const origenIp = (req.headers['x-forwarded-for'] || req.ip || '').toString();
    const userAgent = (req.headers['user-agent'] || '').toString();

    // Reglas del descuento al mayor (también crea sus columnas la primera vez).
    // Si no se pueden leer, el pedido se crea igual, sin descuento al mayor.
    let configMayor = null;
    try {
      configMayor = await obtenerConfigDescuentoMayor();
    } catch (error) {
      console.error('[descuento-mayor] No se pudieron leer las reglas; pedido sin descuento al mayor:', error.message || error);
    }

    // Ejecutar en transacción: crear pedido público y guardar snapshots por línea
    await sql`BEGIN`;
    try {
      // Tasa del pedido: siempre la tasa activa del sistema. La que manda el teléfono se ignora,
      // porque alguien podía mandar una tasa inventada y el pedido mostraba menos bolívares.
      let tasaMontoVal = null;
      const activa = await sql`SELECT monto FROM tasas_cambio WHERE activo = TRUE ORDER BY id DESC LIMIT 1`;
      const montoActivo = activa?.[0]?.monto != null ? Number(activa[0].monto) : null;
      if (montoActivo != null && Number.isFinite(montoActivo) && montoActivo > 0) tasaMontoVal = montoActivo;

      // Insertar pedido público (sin validar ni reservar stock)
      const pedido = await sql`
        INSERT INTO pedidos_venta (cliente_id, nombre_cliente, telefono, cedula, estado, fecha, origen_ip, user_agent, tasa_cambio_monto, tipo_entrega, datos_entrega)
        VALUES (
          ${clienteIdValue},
          ${resolvedCliente?.nombre_cliente || nombre_cliente || null},
          ${resolvedCliente?.telefono || telefono || null},
          ${resolvedCliente?.cedula || cedula || null},
          ${forcedEstado},
          CURRENT_TIMESTAMP AT TIME ZONE 'America/Caracas',
          ${origenIp || null},
          ${userAgent || null},
          ${tasaMontoVal},
          ${fulfillmentDetails?.tipo || null},
          ${JSON.stringify(fulfillmentDetails || {})}::jsonb
        ) RETURNING *
      `;

      for (const p of productos) {
        // Obtener snapshot: preferir fórmula si se provee, sino datos del producto
        let precioUnitario = null;
        let costoUnitario = null;
        let nombreProducto = null;
        let formulaIdToSave = null;
        let formulaNombreToSave = null;
        if (p.formula_id != null) {
          const fRow = await sql`SELECT precio_venta, costo, nombre FROM formulas WHERE id = ${p.formula_id} LIMIT 1`;
          if (fRow && fRow[0]) {
            precioUnitario = fRow[0].precio_venta != null ? fRow[0].precio_venta : null;
            costoUnitario = fRow[0].costo != null ? fRow[0].costo : null;
            nombreProducto = fRow[0].nombre != null ? fRow[0].nombre : null;
            formulaIdToSave = Number(p.formula_id);
            formulaNombreToSave = fRow[0].nombre != null ? fRow[0].nombre : null;
          }
        }
        if (precioUnitario == null || costoUnitario == null || nombreProducto == null) {
          const prodRow =
            await sql`SELECT precio_venta, costo, nombre FROM productos WHERE id = ${p.producto_id}`;
          if (prodRow && prodRow[0]) {
            precioUnitario = precioUnitario == null ? prodRow[0].precio_venta : precioUnitario;
            costoUnitario = costoUnitario == null ? prodRow[0].costo : costoUnitario;
            nombreProducto = nombreProducto == null ? prodRow[0].nombre : nombreProducto;
          }
        }
        // insertar la línea (guardando formula_id/formula_nombre si se proporcionó)
        await sql`INSERT INTO pedido_venta_productos (pedido_venta_id, producto_id, cantidad, costo_unitario, precio_venta, nombre_producto, formula_id, formula_nombre, orden_produccion_id, produccion_creada, set_etiqueta) VALUES (${pedido[0].id}, ${p.producto_id}, ${p.cantidad}, ${costoUnitario}, ${precioUnitario}, ${nombreProducto}, ${formulaIdToSave}, ${formulaNombreToSave}, ${null}, ${false}, ${limpiarSetEtiqueta(p.set_etiqueta)})`;
      }
      try {
        await guardarRegalos(pedido[0].id, regalos);
      } catch (e) {
        console.error('[regalo] No se pudo guardar el roll-on de regalo del pedido', pedido[0].id, e.message || e);
      }

      // Calcular el total bruto de las líneas ya guardadas (mismo criterio que el detalle final)
      const totalRow = await sql`
        SELECT COALESCE(SUM(pv.cantidad * COALESCE(pv.precio_venta, prod.precio_venta, 0)), 0) AS total
        FROM pedido_venta_productos pv
        LEFT JOIN productos prod ON prod.id = pv.producto_id
        WHERE pv.pedido_venta_id = ${pedido[0].id}
      `;
      const totalBase = totalRow && totalRow[0] ? Number(totalRow[0].total) || 0 : 0;

      // Descuento al mayor (solo perfumes de los tamaños configurados) frente al cupón:
      // se aplica únicamente el que descuenta más; nunca los dos.
      const mayor = configMayor
        ? calcularDescuentoMayor(await lineasDelPedido(pedido[0].id), configMayor)
        : { unidades: 0, base: 0, porcentaje: 0, descuento: 0, siguiente: null };
      const descuentoCuponPosible = cuponAplicado
        ? calcularDescuento(totalBase, cuponAplicado.descuento_porcentaje)
        : 0;
      const descuentoElegido = elegirDescuento(descuentoCuponPosible, mayor.descuento);
      let cuponNoAplicado = null;
      if (descuentoElegido === 'mayor' && cuponAplicado) {
        cuponNoAplicado = { codigo: cuponAplicado.codigo, descuento_porcentaje: cuponAplicado.descuento_porcentaje };
        cuponAplicado = null;
      }
      const descuentoMayor = descuentoElegido === 'mayor' ? mayor.descuento : 0;
      const porcentajeMayor = descuentoElegido === 'mayor' ? mayor.porcentaje : null;
      if (configMayor) {
        // Porcentaje 0 = pedido evaluado sin descuento: así, si el panel le agrega perfumes,
        // el descuento al mayor se recalcula (los pedidos viejos, con NULL, no se tocan).
        // Se guarda una copia de las reglas de hoy: si cambian en el panel, este pedido no cambia.
        await sql`
          UPDATE pedidos_venta
          SET descuento_mayor = ${descuentoMayor}, descuento_mayor_porcentaje = ${porcentajeMayor ?? 0},
              descuento_mayor_reglas = ${JSON.stringify(reglasParaGuardar(configMayor))}::jsonb
          WHERE id = ${pedido[0].id}
        `;
      }

      // Aplicar el cupón: descuento calculado en el servidor y registrado en el canje
      let descuentoCupon = 0;
      if (cuponAplicado) {
        descuentoCupon = descuentoCuponPosible;
        const esInfluencer = cuponAplicado.colaborador_tipo === 'influencer';
        const baseComisionable = esInfluencer
          ? calculateCommissionableBase(Math.max(0, totalBase - descuentoCupon), 0)
          : 0;
        const porcentajeComision = esInfluencer ? cuponAplicado.porcentaje_comision : 0;
        const comisionMonto = calculateCommission(baseComisionable, porcentajeComision);
        const uso = await registrarUsoCupon(
          cuponAplicado,
          pedido[0].id,
          descuentoCupon,
          clienteIdValue,
          {
            base_comisionable: baseComisionable,
            porcentaje_comision: porcentajeComision,
            comision_monto: comisionMonto,
          }
        );
        if (!uso.ok) {
          await sql`ROLLBACK`;
          return res.status(400).json({ error: uso.error, cupon_invalido: true });
        }
        await sql`
          UPDATE pedidos_venta
          SET cupon_id = ${cuponAplicado.id},
              cupon_codigo = ${cuponAplicado.codigo},
              descuento_cupon = ${descuentoCupon}
          WHERE id = ${pedido[0].id}
        `;
      }
      await sql`COMMIT`;

      const productosDetalle = await sql`
        SELECT pv.id, pv.pedido_venta_id, pv.producto_id, pv.cantidad, pv.formula_id, pv.formula_nombre, pv.set_etiqueta,
               COALESCE(pv.nombre_producto, prod.nombre) AS producto_nombre,
               COALESCE(pv.precio_venta, prod.precio_venta) AS precio_venta,
               COALESCE(pv.costo_unitario, prod.costo) AS costo,
               pv.orden_produccion_id,
               COALESCE(pv.produccion_creada, FALSE) AS produccion_creada,
               prod.ficha->'fotos'->>'huele' AS foto_huele,
               (COALESCE(op.produced_total,0) >= pv.cantidad) AS produccion_completada
        FROM pedido_venta_productos pv
        LEFT JOIN productos prod ON prod.id = pv.producto_id
        LEFT JOIN (
          SELECT producto_terminado_id, COALESCE(SUM(cantidad),0) AS produced_total
          FROM ordenes_produccion WHERE estado = 'Completada' GROUP BY producto_terminado_id
        ) op ON op.producto_terminado_id = prod.id
        WHERE pv.pedido_venta_id = ${pedido[0].id}
      `;
      let total = 0;
      const productosMapeados = productosDetalle.map((item) => {
        const cantidad = Number(item.cantidad);
        const precio = item.precio_venta != null ? parseFloat(item.precio_venta) : 0;
        const costo = item.costo != null ? parseFloat(item.costo) : null;
        const subtotal = cantidad * (isNaN(precio) ? 0 : precio);
        total += subtotal;
        return {
          id: item.id,
          pedido_venta_id: item.pedido_venta_id,
          producto_id: item.producto_id,
          formula_id: item.formula_id || null,
          formula_nombre: item.formula_nombre || null,
          set_etiqueta: item.set_etiqueta || null,
          orden_produccion_id: item.orden_produccion_id || null,
          produccion_creada: !!item.produccion_creada,
          cantidad,
          producto_nombre: item.producto_nombre,
          precio_venta: isNaN(precio) ? null : precio,
          costo: costo,
          image_url: item.foto_huele || null, // nunca la foto vieja (frasco original de la marca)
          subtotal,
        };
      });
      // El total devuelto es el neto: ya incluye el descuento aplicado (cupón o al mayor)
      const totalFinal = Math.max(0, Number((total - descuentoCupon - descuentoMayor).toFixed(2)));
      // No incluir componentes en la respuesta pública: el front usará `formula_id` para crear la orden de producción
      const pedidoObj = {
        ...pedido[0],
        productos: productosMapeados,
        total: totalFinal,
        total_base: Number(total.toFixed(2)),
        descuento_cupon: Number(descuentoCupon.toFixed(2)),
        cupon_id: cuponAplicado ? cuponAplicado.id : (pedido[0].cupon_id ?? null),
        cupon_codigo: cuponAplicado ? cuponAplicado.codigo : (pedido[0].cupon_codigo ?? null),
        cupon_descuento_porcentaje: cuponAplicado ? cuponAplicado.descuento_porcentaje : null,
        descuento_mayor: Number(descuentoMayor.toFixed(2)),
        descuento_mayor_porcentaje: porcentajeMayor,
        descuento_mayor_unidades: mayor.unidades,
        // Si el cliente escribió un cupón pero el descuento al mayor era más alto, el cupón no se usó
        cupon_no_aplicado: cuponNoAplicado,
        // Compatibilidad cliente: antiguamente se devolvía `produccionesCreadas`.
        // Aquí no creamos producciones al momento de crear el pedido, así que devolvemos arreglo vacío.
        produccionesCreadas: [],
        producciones: [],
      };

      notifyOrderCreatedByWhatsapp(pedidoObj);
      res.status(201).json(pedidoObj);
    } catch (errTx) {
      try {
        await sql`ROLLBACK`;
      } catch (e) { }
      throw errTx;
    }
  } catch (err) {
    console.error('Error creating public pedido:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.cantidadValida = cantidadValida;
module.exports.validarPedido = validarPedido;
