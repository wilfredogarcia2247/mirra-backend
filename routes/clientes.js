const express = require('express');
const router = express.Router();
const { neon } = require('@neondatabase/serverless');
const sql = neon(process.env.DATABASE_URL);
const { asegurarEsquemaDescuentoMayor } = require('../services/descuentoMayor');

async function clientesTableExists() {
    const rows = await sql`SELECT to_regclass('public.clientes') AS exists`;
    return !!(rows && rows[0] && rows[0].exists);
}

function normalizeCedula(value) {
    if (value == null) return '';
    return String(value).trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function normalizeClientePayload(body = {}) {
    const nombre = String(body.nombre || '').trim();
    const telefono = String(body.telefono || '').trim();
    const cedula = normalizeCedula(body.cedula);
    const email = String(body.email || '').trim() || null;
    const direccion = String(body.direccion || '').trim() || null;
    const ciudad = String(body.ciudad || '').trim() || null;

    return {
        nombre,
        telefono,
        cedula,
        email,
        direccion,
        ciudad,
    };
}

async function findClienteByCedula(cedula) {
    const cleanCedula = normalizeCedula(cedula);
    if (!cleanCedula) return null;
    if (!(await clientesTableExists())) return null;

    const rows = await sql`
    SELECT id, nombre, telefono, cedula
    FROM clientes
    WHERE REGEXP_REPLACE(UPPER(cedula), '[^A-Z0-9]', '', 'g') = ${cleanCedula}
    ORDER BY id
    LIMIT 1
  `;
    if (rows && rows[0]) return rows[0];

    // La tienda antes guardaba "V-12345678" y ahora el cliente escribe solo "12345678" (o al revés):
    // si no hay coincidencia exacta, comparamos solo los números. Preferimos la cédula venezolana (V) y el registro más antiguo.
    const digits = cleanCedula.replace(/[^0-9]/g, '');
    if (digits.length < 5) return null;
    const byDigits = await sql`
    SELECT id, nombre, telefono, cedula
    FROM clientes
    WHERE REGEXP_REPLACE(cedula, '[^0-9]', '', 'g') = ${digits}
    ORDER BY (UPPER(LEFT(TRIM(cedula), 1)) = 'V') DESC, id
    LIMIT 1
  `;

    return byDigits && byDigits[0] ? byDigits[0] : null;
}

const textoCorto = (value) => {
    const texto = value == null ? '' : String(value).trim();
    return texto ? texto.slice(0, 200) : null;
};

// Datos de entrega del ÚLTIMO pedido del cliente (solo ese, sea del tipo que sea), para llenar
// el checkout cuando elige el mismo tipo. Si el último fue delivery no se devuelve nada. La búsqueda por cédula es pública: solo se devuelven datos de
// sucursal o de agencia de envío (lugares públicos). La ubicación del delivery (casa del
// cliente) NUNCA se devuelve.
async function ultimaEntregaDe(clienteId, cedula) {
    try {
        const id = Number(clienteId);
        const digits = normalizeCedula(cedula).replace(/[^0-9]/g, '');
        const porCedula = digits.length >= 5 ? digits : null;
        const rows = await sql`
        SELECT tipo_entrega, datos_entrega
        FROM pedidos_venta
        WHERE tipo_entrega IS NOT NULL
          AND (
            cliente_id = ${Number.isFinite(id) ? id : null}
            OR (${porCedula}::text IS NOT NULL AND REGEXP_REPLACE(COALESCE(cedula, ''), '[^0-9]', '', 'g') = ${porCedula})
          )
        ORDER BY id DESC
        LIMIT 1
      `;
        const resultado = {};
        for (const row of rows || []) {
            const d = row.datos_entrega || {};
            if (row.tipo_entrega === 'tienda') {
                const sucursalId = Number(d.sucursal_id);
                if (Number.isFinite(sucursalId) && sucursalId > 0) resultado.tienda = { sucursal_id: sucursalId };
            } else if (row.tipo_entrega === 'envio_nacional') {
                const envio = {
                    estado: textoCorto(d.estado),
                    ciudad: textoCorto(d.ciudad),
                    transportista: textoCorto(d.transportista),
                    transportista_otro: textoCorto(d.transportista_otro),
                    agencia_codigo: textoCorto(d.agencia_codigo),
                    agencia_direccion: textoCorto(d.agencia_direccion),
                };
                if (envio.estado || envio.agencia_direccion) resultado.envio_nacional = envio;
            }
        }
        return Object.keys(resultado).length ? resultado : null;
    } catch (error) {
        // Si falla, la búsqueda por cédula sigue funcionando sin los datos de entrega
        console.error('No se pudo leer la última entrega del cliente:', error.message);
        return null;
    }
}

async function resolveClienteFromBody(body = {}) {
    const payload = normalizeClientePayload(body);
    const clienteIdFromBody = body.cliente_id != null && body.cliente_id !== ''
        ? Number(body.cliente_id)
        : null;

    if (clienteIdFromBody != null && Number.isFinite(clienteIdFromBody)) {
        if (!(await clientesTableExists())) {
            return {
                cliente_id: null,
                nombre_cliente: payload.nombre || body.nombre_cliente || null,
                telefono: payload.telefono || body.telefono || null,
                cedula: payload.cedula || normalizeCedula(body.cedula) || null,
            };
        }

        const rows = await sql`SELECT id, nombre, telefono, cedula FROM clientes WHERE id = ${clienteIdFromBody} LIMIT 1`;
        if (!rows || rows.length === 0) {
            const err = new Error('cliente_id no existe');
            err.status = 400;
            throw err;
        }
        return {
            cliente_id: clienteIdFromBody,
            nombre_cliente: payload.nombre || body.nombre_cliente || rows[0].nombre || null,
            telefono: payload.telefono || body.telefono || rows[0].telefono || null,
            cedula: payload.cedula || normalizeCedula(body.cedula) || rows[0].cedula || null,
        };
    }

    const cedula = payload.cedula || normalizeCedula(body.cedula);
    if (!cedula) {
        return {
            cliente_id: null,
            nombre_cliente: payload.nombre || body.nombre_cliente || null,
            telefono: payload.telefono || body.telefono || null,
            cedula: null,
        };
    }

    if (!(await clientesTableExists())) {
        return {
            cliente_id: null,
            nombre_cliente: payload.nombre || body.nombre_cliente || null,
            telefono: payload.telefono || body.telefono || null,
            cedula,
        };
    }

    const existing = await findClienteByCedula(cedula);
    if (existing) {
        return {
            cliente_id: Number(existing.id),
            nombre_cliente: payload.nombre || existing.nombre || body.nombre_cliente || null,
            telefono: payload.telefono || existing.telefono || body.telefono || null,
            cedula: existing.cedula || cedula,
        };
    }

    if (!payload.nombre && !payload.telefono) {
        return {
            cliente_id: null,
            nombre_cliente: body.nombre_cliente || null,
            telefono: body.telefono || null,
            cedula,
        };
    }

    const inserted = await sql`
    INSERT INTO clientes (nombre, telefono, cedula, email, direccion, ciudad)
    VALUES (${payload.nombre || body.nombre_cliente || 'Cliente'}, ${payload.telefono || body.telefono || null}, ${cedula}, ${payload.email || null}, ${payload.direccion || null}, ${payload.ciudad || null})
    RETURNING *
  `;

    const cliente = inserted && inserted[0] ? inserted[0] : null;
    if (!cliente) {
        const err = new Error('No se pudo crear el cliente');
        err.status = 500;
        throw err;
    }

    return {
        cliente_id: Number(cliente.id),
        nombre_cliente: cliente.nombre || payload.nombre || body.nombre_cliente || null,
        telefono: cliente.telefono || payload.telefono || body.telefono || null,
        cedula: cliente.cedula || cedula,
    };
}

// Freno a la búsqueda pública por cédula: máximo 5 búsquedas por minuto desde la misma conexión.
// Evita que un programa recorra cédulas y saque nombre, teléfono y entrega de los clientes.
// req.ip ya trae la IP real (server.js usa 'trust proxy'). El contador vive en memoria:
// si el servidor se reinicia vuelve a cero.
const MAX_BUSQUEDAS = 5;
const VENTANA_BUSQUEDAS_MS = 60 * 1000;
const busquedasPorIp = new Map();

function limiteBusquedas(req, res, next) {
    const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'desconocida';
    const ahora = Date.now();
    const r = busquedasPorIp.get(ip);
    if (!r || ahora - r.desde > VENTANA_BUSQUEDAS_MS) {
        busquedasPorIp.set(ip, { cantidad: 1, desde: ahora });
    } else if (r.cantidad >= MAX_BUSQUEDAS) {
        const esperar = Math.ceil((VENTANA_BUSQUEDAS_MS - (ahora - r.desde)) / 1000);
        res.set('Retry-After', String(Math.max(1, esperar)));
        return res.status(429).json({ error: 'Demasiadas búsquedas. Espera un momento e inténtalo de nuevo.' });
    } else {
        r.cantidad += 1;
    }
    // Limpieza simple para que el mapa no crezca sin límite
    if (busquedasPorIp.size > 5000) {
        for (const [k, v] of busquedasPorIp) if (ahora - v.desde > VENTANA_BUSQUEDAS_MS) busquedasPorIp.delete(k);
    }
    return next();
}

router.get('/lookup', limiteBusquedas, async (req, res) => {
    try {
        const cedula = normalizeCedula(req.query.cedula);
        if (!cedula) return res.status(400).json({ error: 'cedula requerida' });

        if (!(await clientesTableExists())) {
            return res.status(200).json({ exists: false, cliente: null, cedula, table_missing: true });
        }

        const cliente = await findClienteByCedula(cedula);
        const ultima_entrega = cliente ? await ultimaEntregaDe(cliente.id, cliente.cedula || cedula) : null;
        return res.json({ exists: !!cliente, cliente: cliente || null, cedula, table_missing: false, ultima_entrega });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

router.post('/lookup-or-create', limiteBusquedas, async (req, res) => {
    try {
        const body = normalizeClientePayload(req.body);
        const cedula = body.cedula;
        if (!cedula) return res.status(400).json({ error: 'cedula requerida' });

        if (!(await clientesTableExists())) {
            return res.status(200).json({ exists: false, cliente: null, table_missing: true, cedula });
        }

        const existing = await findClienteByCedula(cedula);
        if (existing) {
            return res.status(200).json({ exists: true, cliente: existing, table_missing: false });
        }

        if (!body.nombre) return res.status(400).json({ error: 'nombre requerido para crear cliente' });

        const inserted = await sql`
      INSERT INTO clientes (nombre, telefono, cedula, email, direccion, ciudad)
      VALUES (${body.nombre}, ${body.telefono || null}, ${cedula}, ${body.email || null}, ${body.direccion || null}, ${body.ciudad || null})
      RETURNING *
    `;

        return res.status(201).json({ exists: false, cliente: inserted && inserted[0] ? inserted[0] : null, table_missing: false });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

router.get('/resumen', async (req, res) => {
    try {
        await asegurarEsquemaDescuentoMayor();
        const limit = Number(req.query.limit || 10);
        const rows = await sql`
      WITH ordenes AS (
        SELECT pv.id,
               pv.cliente_id,
               COALESCE(SUM(pvp.cantidad * COALESCE(pvp.precio_venta, 0)), 0)::numeric AS bruto,
               (COALESCE(pv.descuento_cupon, 0) + COALESCE(pv.descuento_mayor, 0))::numeric AS descuento
        FROM pedidos_venta pv
        LEFT JOIN pedido_venta_productos pvp ON pvp.pedido_venta_id = pv.id
        GROUP BY pv.id, pv.cliente_id, pv.descuento_cupon, pv.descuento_mayor
      )
      SELECT c.id,
             c.nombre,
             c.cedula,
             c.telefono,
             COUNT(DISTINCT o.id)::int AS total_pedidos,
             COALESCE(SUM(o.bruto - o.descuento), 0)::numeric AS total_gastado,
             COALESCE(SUM(o.descuento), 0)::numeric AS total_descuentos,
             MAX(pv_fecha) AS ultima_compra
      FROM clientes c
      LEFT JOIN ordenes o ON o.cliente_id = c.id
      LEFT JOIN LATERAL (
        SELECT MAX(pv2.fecha) AS pv_fecha FROM pedidos_venta pv2 WHERE pv2.cliente_id = c.id
      ) ult ON TRUE
      GROUP BY c.id, c.nombre, c.cedula, c.telefono
      ORDER BY total_pedidos DESC, total_gastado DESC, c.nombre ASC
      LIMIT ${Number.isFinite(limit) && limit > 0 ? limit : 10}
    `;
        return res.json(rows || []);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

router.get('/', async (req, res) => {
    try {
        const limit = Number(req.query.limit || 50);
        const rows = await sql`
      SELECT *
      FROM clientes
      ORDER BY id DESC
      LIMIT ${Number.isFinite(limit) && limit > 0 ? limit : 50}
    `;
        return res.json(rows || []);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

router.get('/:id', async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isFinite(id)) return res.status(400).json({ error: 'id inválido' });

        const rows = await sql`SELECT * FROM clientes WHERE id = ${id} LIMIT 1`;
        if (!rows || rows.length === 0) return res.status(404).json({ error: 'Cliente no encontrado' });
        return res.json(rows[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

module.exports = router;
module.exports.normalizeCedula = normalizeCedula;
module.exports.findClienteByCedula = findClienteByCedula;
module.exports.resolveClienteFromBody = resolveClienteFromBody;
