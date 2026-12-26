// Solo cálculo: no toca la base.
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://x:y@localhost/z';
const { calcularRegalos, campanaActiva, esRegalo } = require('../services/regaloRollon');

const rollon = (extra = {}) => ({ formula_id: 9, esencia_id: 1, esencia_g: 2.5, esencia_libre: 1000, envase_id: 50, envase_u: 1, envase_libre: 100, ...extra });
const linea = (ml, cantidad, extra = {}) => ({ producto_id: 7, cantidad, ml, esencia_id: 1, esencia_g: ml * 0.35, ...extra });
const cuantos = (lineas, r) => calcularRegalos(lineas, new Map([[7, r]])).reduce((s, x) => s + x.cantidad, 0);

describe('Roll-on de regalo', () => {
  test('uno por cada 100 ml; 30 y 50 ml no llevan', () => {
    expect(cuantos([linea(100, 2), linea(50, 1), linea(30, 3)], rollon())).toBe(2);
    expect(cuantos([linea(50, 2), linea(30, 1)], rollon())).toBe(0);
  });
  test('primero se aparta la esencia de todo lo comprado', () => {
    expect(cuantos([linea(100, 1)], rollon({ esencia_libre: 37.5 }))).toBe(1);
    expect(cuantos([linea(100, 1)], rollon({ esencia_libre: 37 }))).toBe(0);
    expect(cuantos([linea(100, 1), linea(30, 1)], rollon({ esencia_libre: 40 }))).toBe(0);
  });
  test('no regala más envases de los que hay, tampoco entre dos perfumes', () => {
    expect(cuantos([linea(100, 5)], rollon({ envase_libre: 3 }))).toBe(3);
    const dos = new Map([[7, rollon({ envase_libre: 1 })], [8, rollon({ envase_libre: 1, esencia_id: 2 })]]);
    const r = calcularRegalos([linea(100, 1), linea(100, 1, { producto_id: 8, esencia_id: 2 })], dos);
    expect(r.reduce((s, x) => s + x.cantidad, 0)).toBe(1);
  });
  test('fechas en hora de Venezuela', () => {
    const env = process.env.PROBAR_REGALO; delete process.env.PROBAR_REGALO;
    expect(campanaActiva(new Date('2027-01-11T03:59:00Z'))).toBe(false);
    expect(campanaActiva(new Date('2027-01-11T04:01:00Z'))).toBe(true);
    expect(campanaActiva(new Date('2027-02-01T03:59:00Z'))).toBe(true);
    expect(campanaActiva(new Date('2027-02-01T04:01:00Z'))).toBe(false);
    if (env !== undefined) process.env.PROBAR_REGALO = env;
  });
  test('regalo = 7 ml a precio 0; un 7 ml vendido no', () => {
    expect(esRegalo({ formula_nombre: 'X Presentación 7ml', precio_venta: '0' })).toBe(true);
    expect(esRegalo({ formula_nombre: 'X Presentación 7ml', precio_venta: '2' })).toBe(false);
    expect(esRegalo({ formula_nombre: 'X Presentación 7ml', precio_venta: null })).toBe(false);
  });
});
