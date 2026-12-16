// Solo cálculo: no toca la base.
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://u:p@localhost/x';
const { tramosDe, pctDelDia, calcular } = require('../services/comisionBanco');

const pago = (dia, monto, extra = {}) => ({ dia, monto, moneda: 'BS', tasa: 1000, ...extra });

describe('comisión de Bancamiga', () => {
  test('1,5 % desde el 1 de diciembre; antes nada', () => {
    const t = tramosDe({});
    expect(pctDelDia(t, '2026-11-30')).toBe(0);
    expect(pctDelDia(t, '2026-12-01')).toBe(1.5);
    const r = calcular([pago('2026-11-30', 100000), pago('2026-12-01', 100000), pago('2026-12-16', 50000)], t);
    expect(r).toEqual({ total: 2.25, bs: 2250, recibido_bs: 150000, pagos: 2, sin_tasa: 0 });
  });
  test('cambiar el porcentaje no altera lo anterior', () => {
    const t = tramosDe({ comision_bancamiga: { tramos: [{ desde: '2027-01-15', pct: 2 }, { desde: '2026-12-01', pct: 1.5 }] } });
    expect(calcular([pago('2027-01-14', 100000), pago('2027-01-15', 100000)], t).total).toBe(3.5);
  });
  test('sin tasa en el pago usa la del pedido; sin ninguna, avisa', () => {
    const t = tramosDe({});
    expect(calcular([pago('2026-12-02', 100000, { tasa: null, tasa_pedido: 500 })], t).total).toBe(3);
    expect(calcular([pago('2026-12-02', 100000, { tasa: null })], t)).toMatchObject({ total: 0, sin_tasa: 1 });
  });
});
