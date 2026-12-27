// Cuenta del Cierre del día (services/cierreDia.js). No toca la base de datos.
jest.mock('@neondatabase/serverless', () => ({ neon: () => jest.fn() }));
const { calcularCuenta, compararCierre, tipoMedio, montoBs } = require('../services/cierreDia');

const pedido = (id, total, ajustes = []) => ({
  id, cliente: `C${id}`, total_usd: total, ajustes,
  recargos_usd: ajustes.filter((a) => a.tipo === 'recargo').reduce((s, a) => s + a.monto_usd, 0),
});
const recargo = (id, motivo, monto) => ({ id, tipo: 'recargo', motivo, monto_usd: monto });
const pago = (pedidoId, usd, extra = {}) => ({ pedido_id: pedidoId, usd, monto: usd, moneda: '$', dia: '2026-12-24', tipo: 'Pago móvil', situacion: 'completado', ...extra });

describe('calcularCuenta', () => {
  test('separa perfumes, delivery y bolsas, y resta solo el delivery pagado', () => {
    const r = calcularCuenta({
      fecha: '2026-12-24',
      pedidos: [pedido(1, 23, [recargo(9, 'Delivery', 3)]), pedido(2, 21, [recargo(10, 'Bolsa de regalo', 1)])],
      pagos: [pago(1, 23), pago(2, 9), pago(2, 12, { tipo: 'Cashea', financiado: true })],
      deliveryPagado: 2.5,
    });
    expect(r).toMatchObject({ perfumes: 40, delivery_cobrado: 3, otros_recargos: 1, falta: 0, cobrado: 44, quedo: 41.5, cashea_despues: 12, recibido: 29.5 });
    expect(r.medios.map((m) => [m.tipo, m.usd])).toEqual([['Pago móvil', 32], ['Cashea', 12]]);
  });

  test('lo que falta por pagar se resta; los céntimos de redondeo no', () => {
    const r = calcularCuenta({ fecha: '2026-12-24', pedidos: [pedido(1, 20), pedido(2, 10)], pagos: [pago(1, 3), pago(2, 9.8)], deliveryPagado: 0 });
    expect(r.faltan).toEqual([{ pedido_id: 1, cliente: 'C1', usd: 17 }]);
    expect(r.cobrado).toBe(13);
  });

  test('la corrección del Admin manda sobre el motivo del recargo', () => {
    const r = calcularCuenta({ fecha: '2026-12-24', pedidos: [pedido(1, 13, [recargo(9, 'Delivery', 3)])], corregidos: new Map([[9, false]]), pagos: [pago(1, 13)], deliveryPagado: 0 });
    expect(r).toMatchObject({ delivery_cobrado: 0, otros_recargos: 3 });
  });

  test('pagos de otro día: explican, no cambian la cuenta', () => {
    const r = calcularCuenta({
      fecha: '2026-12-24', pedidos: [pedido(1, 10)],
      pagos: [pago(1, 10, { dia: '2026-12-23' }), pago(5, 13.6, { situacion: 'pendiente' }), pago(6, 4, { situacion: 'completado' })],
      deliveryPagado: 0,
    });
    expect(r.quedo).toBe(10);
    expect(r.otro_dia.antes).toEqual({ usd: 10, pagos: 1, pedidos: [1] });
    expect(r.otro_dia.sin_completar).toEqual({ usd: 13.6, pagos: 1, pedidos: [5] });
    expect(r.otro_dia.completados_otro_dia.usd).toBe(4);
  });
});

test('compararCierre dice qué pedidos entraron o salieron', () => {
  const r = compararCierre({ quedo: 100, pedidos: { 1: 60, 2: 40 } }, { quedo: 80.4, pedidos: { 1: 60, 3: 20.4 } });
  expect(r).toEqual({ antes: 100, ahora: 80.4, entraron: [3], entraron_usd: 20.4, salieron: [2], salieron_usd: 40 });
});

test('tipoMedio agrupa sin el banco', () => {
  expect(tipoMedio('Pago movil', 'BANCAMIGA', null, 'Bs')).toBe('Pago móvil');
  expect(tipoMedio('Tarjeta', 'PROVINCIAL', null, 'Bs')).toBe('Punto de venta');
  expect(tipoMedio('Efectivo', 'Efectivo $', null, '$')).toBe('Efectivo $');
  expect(tipoMedio('Transferencia', 'BINANCE', null, '$')).toBe('Binance');
  expect(tipoMedio('Cashea', 'Cashea', 'financiado', '$')).toBe('Cashea');
});

test('montoBs: vacío es sin anotar, 0 es que no hubo que pagar', () => {
  expect(montoBs(null)).toBeNull();
  expect(montoBs(0)).toBe(0);
  expect(montoBs('2400.556')).toBe(2400.56);
  for (const malo of ['abc', -1, '', undefined, true]) expect(() => montoBs(malo)).toThrow();
});
