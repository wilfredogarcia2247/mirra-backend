// Prueba de despliegue
require('dotenv').config();
const express = require('express');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const compression = require('compression');
const app = express();
// Respuestas comprimidas (br/gzip): el catálogo baja de ~618 KB a ~60 KB en el teléfono.
// Los datos llegan idénticos; las fotos y lo menor de 1 KB pasan sin tocar.
app.use(compression());
app.use(express.json());
// El catálogo de la tienda se guarda en memoria (services/memoriaCatalogo.js). Cualquier cambio
// (POST/PUT/PATCH/DELETE: pedido, pago, producción, precio, foto, ocultar...) lo borra al terminar,
// también si falló a mitad (pudo cambiar algo). El siguiente visitante recibe uno armado de nuevo.
const { borrarCatalogo } = require('./services/memoriaCatalogo');
app.use((req, res, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    res.on('finish', borrarCatalogo);
    res.on('close', () => {
      borrarCatalogo();
      // El teléfono se fue antes de la respuesta (recargó): el servidor puede seguir trabajando
      // (p. ej. cobrar con Cashea termina solo). Se borra otra vez un poco después.
      if (!res.writableFinished) setTimeout(borrarCatalogo, 30 * 1000).unref();
    });
  }
  next();
});
const corsOptions = {
  origin: (origin, callback) => {
    const allowedOrigins = [
      'https://www.mirraperfumeria.com',
      'https://mirraperfumeria.com',
      'https://s3.mirraperfumeria.com',
      'https://minio.mirraperfumeria.com',
      'http://localhost:5173',
      'http://localhost:8080',
      'http://localhost:8081',
      'http://localhost:3000',
      'http://192.168.0.254:8080'
    ];
    // Permitir si no hay origin (como apps móviles o curl) o si está en la lista
    // Solo el dominio real y sus subdominios (antes bastaba con "contener" mirraperfumeria.com)
    const esDominioMirra = /^https:\/\/([a-z0-9-]+\.)*mirraperfumeria\.com$/i.test(origin || '');
    if (!origin || allowedOrigins.includes(origin) || esDominioMirra) {
      callback(null, true);
    } else {
      callback(new Error('No permitido por CORS'));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin']
};
app.use(cors(corsOptions));
app.options('*', cors(corsOptions)); // Habilitar pre-flight para todas las rutas

// Errores del servidor (500 o más): el visitante sin sesión no ve el detalle técnico
// (p. ej. "column xyz does not exist"); el detalle queda en el registro del servidor.
// El personal con sesión sigue viendo el detalle (ayuda a saber qué pasó, p. ej. al completar un pedido).
// Los avisos normales (400, 404, 409...) no cambian.
const ERROR_GENERICO = 'Ocurrió un error. Intenta de nuevo en un momento.';
app.use((req, res, next) => {
  const json = res.json.bind(res);
  res.json = (datos) => {
    if (res.statusCode >= 500 && !req.user && datos && typeof datos === 'object' && !Array.isArray(datos)) {
      console.error(`[error oculto al visitante] ${req.method} ${req.originalUrl}:`, datos.error || datos.message || datos);
      const limpio = { ...datos, error: ERROR_GENERICO };
      for (const campo of ['message', 'detalle', 'details', 'detail', 'stack']) delete limpio[campo];
      return json(limpio);
    }
    return json(datos);
  };
  next();
});

// Human-friendly colorized console logger
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    let userId = '-';
    try {
      const auth = req.headers['authorization'];
      if (auth && auth.startsWith('Bearer ')) {
        const token = auth.split(' ')[1];
        const decoded = jwt.decode(token) || {};
        userId = decoded.id || decoded.userId || decoded.sub || '-';
      }
    } catch (e) { }

    const ip = (
      req.headers['x-forwarded-for'] ||
      req.ip ||
      (req.connection && req.connection.remoteAddress) ||
      '-'
    ).toString();
    const time = new Date().toISOString();
    const method = req.method;
    const url = req.originalUrl || req.url;
    const status = res.statusCode;

    const reset = '\u001b[0m';
    const red = '\u001b[31m';
    const yellow = '\u001b[33m';
    const green = '\u001b[32m';
    let color = green;
    if (status >= 500) color = red;
    else if (status >= 400) color = red;
    else if (status >= 300) color = yellow;

    const line = `${time} | ${method} ${url} | ${color}${status}${reset} | ${duration}ms | ip=${ip} | user=${userId}`;
    console.log(line);
  });
  next();
});

const swaggerUi = require('swagger-ui-express');
const swaggerDocument = require('./swagger.json');
const whatsappRoutes = require('./routes/whatsapp');

const JWT_SECRET = process.env.JWT_SECRET;

function authMiddleware(req, res, next) {
  const authHeader = req.headers['authorization'];
  if (!authHeader) return res.status(401).json({ error: 'Token requerido' });
  const token = authHeader.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Token inválido' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Token inválido' });
  }
}

// Rutas públicas
app.use('/api/auth', require('./routes/auth'));
// Clientes: solo la búsqueda por cédula del checkout es pública.
// La lista, el resumen y el detalle exigen sesión del personal (no influencers).
function clientesSoloLookupPublico(req, res, next) {
  if (req.path === '/lookup' || req.path === '/lookup-or-create') return next();
  return authMiddleware(req, res, () => {
    if (req.user?.rol === 'influencer') return res.status(403).json({ error: 'No autorizado' });
    return next();
  });
}
app.use('/api/clientes', clientesSoloLookupPublico, require('./routes/clientes'));
// Mapa de rutas (Swagger): solo en local. En producción (NODE_ENV=production en el Dockerfile) no existe,
// para no darle a nadie la lista de todas las rutas del servidor.
if (process.env.NODE_ENV !== 'production') {
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
}

// Permitir creación pública de pedidos de venta sin token (POST)
// Montamos antes de las rutas protegidas para que solo el POST quede público
app.use('/api/pedidos-venta', require('./routes/pedidosVentaPublic'));
app.use('/api/cupones', require('./routes/cuponesPublic'));
app.use('/api/sucursales', require('./routes/sucursalesPublic'));

// Catálogo público de productos (no requiere token)
app.use('/api/productos/catalogo', require('./routes/productosCatalogo'));

// Endpoint público para obtener la tasa de cambio activa
app.use('/api/tasas-cambio/activa', require('./routes/tasasCambioPublic'));
app.use('/api/cintillo/activos', require('./routes/cintilloMensajesPublic'));
app.use('/api/descuento-mayor/activo', require('./routes/descuentoMayorPublic'));
// Reseñas de Google Maps para la página Comunidad (público, guardadas 6 h en memoria)
app.use('/api/resenas-google', require('./routes/resenasGooglePublic'));
app.post('/api/whatsapp/webhook', whatsappRoutes.webhookHandler);

// Enlace propio por perfume (vista previa para WhatsApp/Instagram): /p/ch-good-girl-33
app.get('/p/:slug', require('./routes/compartir').paginaCompartir);
// Foto armada para esa vista previa (1200 × 630 con "Huele a", nombre Mirra e inspirado en)
app.get('/p/:slug/foto.jpg', require('./routes/compartir').fotoCompartir);

// "Avísame cuando llegue": la tienda deja el aviso sin sesión; el panel lo gestiona con sesión (más abajo)
const avisosLlegadaRoutes = require('./routes/avisosLlegada');
app.post('/api/avisos-llegada', avisosLlegadaRoutes.crearAvisoPublico);

// Rastreo MRW Venezuela (público — clientes sin cuenta pueden rastrear)
app.use('/api/mrw', require('./routes/mrw'));

// Recuerda quién hace cada petición del panel: los movimientos de inventario lo guardan (Movimientos)
const { recordarUsuario } = require('./services/movimientosInventario');
app.use('/api', authMiddleware, recordarUsuario, (req, res, next) => {
  if (req.user?.rol === 'influencer' && !(req.method === 'GET' && req.path === '/cupones/influencer/dashboard')) {
    return res.status(403).json({ error: 'Tu usuario solo tiene acceso al panel de influencer' });
  }
  return next();
});

// Rutas protegidas
// cambiosConPermiso: consultar es libre para el personal; crear, editar o borrar pide el permiso
// de la pantalla (el admin siempre pasa). Ver services/permisos.js.
const { cambiosConPermiso } = require('./services/permisos');
// ocultarCostos: los costos solo los ve quien tiene "Contabilidad (ver todo)" (Admin); ver services/ocultarCostos.js
const { ocultarCostos } = require('./services/ocultarCostos');
const SIN_TOCAR_REPORTES = /^\/(stats|cupones-resumen|cierre-diario|reportes-|reporte-comparativo|rentabilidad|ranking-fragancias|clientes-)/;
// Lista para "Agregar producto" en un pedido del panel: con ocultos y sin agotados (antes de /api/productos)
app.use('/api/productos/para-pedido', authMiddleware, ocultarCostos(), require('./routes/productosCatalogo').paraPedido);
app.use('/api/productos', authMiddleware, cambiosConPermiso(['productos']), ocultarCostos(), require('./routes/productos'));
app.use('/api/almacenes', authMiddleware, cambiosConPermiso(['almacenes']), ocultarCostos(), require('./routes/almacenes'));
app.use('/api/sucursales', authMiddleware, require('./routes/sucursales'));
// Usuarios (lista) - requiere token
app.use('/api/users', authMiddleware, require('./routes/users'));
app.use('/api/formulas', authMiddleware, cambiosConPermiso(['formulas']), ocultarCostos(), require('./routes/formulas'));
app.use('/api/ordenes-produccion', authMiddleware, cambiosConPermiso(['pedidos']), ocultarCostos(), require('./routes/ordenesProduccion'));
app.use('/api/inventario', authMiddleware, cambiosConPermiso(['productos', 'almacenes']), ocultarCostos(), require('./routes/inventario'));
app.use('/api/pedidos-venta', authMiddleware, cambiosConPermiso(['pedidos'], (req) => (/^\/\d+\/(pagos|pago-cashea)\/?$/.test(req.path) ? ['pagos'] : /^\/cierre-diario\/(banco|cerrar)\/?$/.test(req.path) ? ['rep_cierre_diario'] : [])), ocultarCostos({ excepto: SIN_TOCAR_REPORTES }), require('./routes/pedidosVenta'));
app.use('/api/bancos', authMiddleware, cambiosConPermiso(['bancos']), require('./routes/bancos'));
app.use('/api/formas-pago', authMiddleware, cambiosConPermiso(['bancos']), require('./routes/formasPago'));
app.use('/api/pagos', authMiddleware, cambiosConPermiso(['pedidos', 'pagos'], (req) => (/^\/\d+\/corregir\/?$/.test(req.path) ? ['pagos_editar'] : [])), require('./routes/pagos'));
// Contabilidad: gastos y resultado del mes (permisos contabilidad / gastos_registrar)
app.use('/api/contabilidad', authMiddleware, require('./routes/contabilidad'));
app.use('/api/cupones', authMiddleware, require('./routes/cupones'));
// Precios calculados por el motor de reglas
app.use('/api/precios', authMiddleware, require('./routes/precios'));
// Tasas de cambio
app.use('/api/tasas-cambio', authMiddleware, cambiosConPermiso(['tasas_cambio']), require('./routes/tasasCambio'));
app.use('/api/cintillo', authMiddleware, cambiosConPermiso(['cintillo']), require('./routes/cintilloMensajes'));
// Descuento al mayor (reglas editables por el administrador)
app.use('/api/descuento-mayor', authMiddleware, cambiosConPermiso(['descuento_mayor']), require('./routes/descuentoMayor'));
// Categorias
app.use('/api/categorias', authMiddleware, cambiosConPermiso(['categorias', 'productos']), require('./routes/categorias'));
// Marcas
app.use('/api/marcas', authMiddleware, cambiosConPermiso(['marcas', 'productos']), require('./routes/marcas'));
// Imágenes
app.use('/api/images', require('./routes/imagenes'));
app.use('/api/whatsapp', authMiddleware, cambiosConPermiso([]), whatsappRoutes);
// Nota: tamaños removidos — las presentaciones se manejan ahora vía `formulas`.

app.use('/api/dashboard', authMiddleware, require('./routes/dashboard'));
app.use('/api/alertas', authMiddleware, require('./routes/alertas'));
app.use('/api/avisos-llegada', authMiddleware, cambiosConPermiso(['avisos']), avisosLlegadaRoutes);

app.get('/', (req, res) => {
  res.send('API REST Aromas funcionando');
});

app.use((err, req, res, next) => {
  const status = err && Number.isInteger(err.status) ? err.status : 500;
  const message = err && err.message ? err.message : 'Error interno';
  console.error('API error:', message);
  return res.status(status).json({ ok: false, error: message });
});

module.exports = app;
