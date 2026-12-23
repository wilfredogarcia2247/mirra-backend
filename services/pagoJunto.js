// Pagos unidos (2026-12-23): con Cashea, el cliente a veces paga la inicial y el delivery (u otro recargo) en UNA sola
// transferencia. Se guardan dos pagos (la inicial para Cashea y lo de aparte como pago normal) con la misma referencia,
// y el de aparte apunta a la inicial con pagos.pago_junto_id. Así el Cierre diario no los avisa como referencia
// repetida y Comparar con Bancamiga los suma para casarlos con la única entrada del banco.
let asegurado = null;
function asegurarPagoJunto(sql) {
  if (!asegurado) {
    asegurado = sql`ALTER TABLE pagos ADD COLUMN IF NOT EXISTS pago_junto_id INTEGER`.catch((err) => {
      asegurado = null;
      throw err;
    });
  }
  return asegurado;
}

module.exports = { asegurarPagoJunto };
