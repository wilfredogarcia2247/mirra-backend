const { AsyncLocalStorage } = require('async_hooks');
const { neon } = require('@neondatabase/serverless');

const sql = neon(process.env.DATABASE_URL);

// Columna "usuario" en inventario_movimientos: el correo de quien hizo el cambio (2026-12-04).
// Los movimientos anteriores quedan sin usuario. Se crea sola (patrón asegurar* del proyecto).
let asegurada = null;
function asegurarUsuarioMovimientos() {
  if (!asegurada) {
    asegurada = sql`ALTER TABLE inventario_movimientos ADD COLUMN IF NOT EXISTS usuario TEXT`
      .catch((err) => {
        asegurada = null; // se vuelve a intentar la próxima vez
        throw err;
      });
  }
  return asegurada;
}

// Quién hace la petición (sale del token de sesión)
function usuarioDe(req) {
  const u = req && req.user;
  if (!u) return null;
  return String(u.email || (u.id != null ? `usuario #${u.id}` : '')).trim() || null;
}

// Quién hace la petición, disponible en cualquier parte del código mientras dura (2026-12-05).
// Así cada movimiento de inventario guarda el usuario aunque se anote dentro de funciones que no
// reciben la petición (completar, cancelar, producir...). Se pone con recordarUsuario en app.js.
const contexto = new AsyncLocalStorage();
function recordarUsuario(req, res, next) {
  // Primero se asegura la columna (una sola vez): los INSERT ya la usan
  asegurarUsuarioMovimientos()
    .catch(() => { /* si falla se reintenta en la próxima petición */ })
    .then(() => contexto.run({ usuario: usuarioDe(req) }, next));
}
function usuarioActual() {
  const c = contexto.getStore();
  return (c && c.usuario) || null;
}

module.exports = { asegurarUsuarioMovimientos, usuarioDe, recordarUsuario, usuarioActual };
