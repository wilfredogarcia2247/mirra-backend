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

module.exports = { asegurarUsuarioMovimientos, usuarioDe };
