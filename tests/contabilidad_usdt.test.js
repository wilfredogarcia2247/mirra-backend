// Solo cálculo: no toca la base.
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://u:p@localhost/x';
const { aDolares } = require('../services/contabilidad');

describe('USDT a $ en Contabilidad', () => {
  test('comprados: USDT × tasa de compra ÷ tasa BCV', () => {
    expect(aDolares(100, 'USDT', 949.2226, 1100)).toBe(115.88);
    expect(aDolares(100, 'USDT', 1000, 1000)).toBe(100);
  });
  test('sin tasa de compra (pagados por un cliente o gastos viejos): 1 a 1', () => {
    expect(aDolares(700, 'USDT', null)).toBe(700);
    expect(aDolares(700, 'USDT', 949.2226, null)).toBe(700);
  });
  test('Bs y $ no cambian aunque llegue una tasa de compra', () => {
    expect(aDolares(94922.26, 'BS', 949.2226, 1100)).toBe(100);
    expect(aDolares(50, 'USD', 949.2226, 1100)).toBe(50);
  });
});
