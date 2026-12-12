// Los costos solo los ve quien tiene "Contabilidad (ver todo)" (hoy el Admin). Decisión del dueño 2026-12-12.
// A los demás el servidor les manda las respuestas sin costos, y si guardan algo,
// el costo que venga se ignora (así no se borra el que ya estaba).
const { tienePermiso } = require('./permisos');

// Campos que se quitan de cualquier respuesta (en cualquier nivel)
const CAMPOS_COSTO = new Set(['costo', 'costo_unitario', 'costo_pedido', 'costo_promedio']);

function quitarCostos(valor) {
  if (Array.isArray(valor)) return valor.map(quitarCostos);
  if (valor && typeof valor === 'object' && !(valor instanceof Date) && !Buffer.isBuffer(valor)) {
    const limpio = {};
    for (const [clave, v] of Object.entries(valor)) {
      if (!CAMPOS_COSTO.has(clave)) limpio[clave] = quitarCostos(v);
    }
    return limpio;
  }
  return valor;
}

async function puedeVerCostos(user) {
  try {
    return await tienePermiso(user, 'contabilidad');
  } catch {
    return false;
  }
}

// Middleware. `excepto`: rutas que no se tocan (p. ej. los reportes, que tienen su propio permiso).
function ocultarCostos({ excepto = null } = {}) {
  return async (req, res, next) => {
    if (excepto && excepto.test(req.path)) return next();
    if (await puedeVerCostos(req.user)) return next();
    req.sinCostos = true;
    if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
      for (const campo of CAMPOS_COSTO) delete req.body[campo];
    }
    const json = res.json.bind(res);
    res.json = (datos) => json(quitarCostos(datos));
    return next();
  };
}

module.exports = { ocultarCostos, quitarCostos, puedeVerCostos, CAMPOS_COSTO };
