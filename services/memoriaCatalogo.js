// Memoria del catálogo de la tienda (2026-12-17).
// Cada visita pedía el catálogo completo y el servidor lo armaba desde cero (~8 consultas a Neon, ~600 KB).
// Ahora el primero lo arma y los siguientes reciben el mismo, sin tocar la base.
// Se borra:
//  - con cualquier cambio que pase por el servidor (POST/PUT/PATCH/DELETE: pedidos, pagos, producción,
//    precios, fotos, ocultar perfumes...), ver borrarCatalogo en app.js;
//  - y, por seguridad, a los 5 minutos (cambios hechos directo en la base).
// Un solo servidor: la memoria es de este proceso (como el candado de cobrar()).

const DURA_MS = 5 * 60 * 1000;
const MAX_ENTRADAS = 20; // una por variante de la dirección (limit, includeOutOfStock)

let generacion = 0;
const memoria = new Map(); // clave -> { generacion, desde, promesa }

function borrarCatalogo() {
  generacion += 1;
  memoria.clear();
}

// Devuelve lo guardado o lo arma con `armar()` (una sola vez aunque lleguen muchos a la vez)
function catalogoGuardado(clave, armar) {
  const ahora = Date.now();
  const e = memoria.get(clave);
  if (e && e.generacion === generacion && ahora - e.desde < DURA_MS) return e.promesa;

  const gen = generacion;
  const promesa = Promise.resolve().then(armar);
  // Si falla, no se guarda el error: el siguiente lo intenta otra vez
  promesa.catch(() => {
    if (memoria.get(clave)?.promesa === promesa) memoria.delete(clave);
  });
  if (memoria.size >= MAX_ENTRADAS && !memoria.has(clave)) memoria.clear();
  memoria.set(clave, { generacion: gen, desde: ahora, promesa });
  return promesa;
}

// Copia mezclada: el orden de la tienda sigue siendo distinto en cada visita (antes ORDER BY RANDOM())
function mezclado(lista) {
  const copia = lista.slice();
  for (let i = copia.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copia[i], copia[j]] = [copia[j], copia[i]];
  }
  return copia;
}

module.exports = { catalogoGuardado, borrarCatalogo, mezclado };
