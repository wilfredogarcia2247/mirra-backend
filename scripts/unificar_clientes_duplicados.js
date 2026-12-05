#!/usr/bin/env node
/**
 * UNIFICAR CLIENTES DUPLICADOS (misma cédula guardada con y sin "V", 2026-10-29).
 *
 * Paso 1 — SOLO MIRA (por defecto, no cambia nada):
 *   node scripts/unificar_clientes_duplicados.js [carpeta-de-salida]
 *   Arma "clientes-duplicados.csv" (para Excel, separado por ";") con cada grupo de clientes que
 *   tienen los mismos números de cédula, cuál se conserva, cuáles se unirían y cuántos pedidos tiene cada uno.
 *
 * Paso 2 — APLICA (después de revisar el Excel):
 *   node scripts/unificar_clientes_duplicados.js --aplicar [carpeta-de-salida]
 *   Por cada grupo: pasa los pedidos (pedidos_venta.cliente_id) y los usos de cupón (cupon_usos.cliente_id)
 *   de los repetidos al que se conserva, le completa los datos que le falten (nombre, teléfono, correo,
 *   dirección, ciudad, RIF; toma el dato más reciente) y borra los repetidos. Imprime lo que hizo.
 *
 * Reglas:
 * - Se agrupan por los NÚMEROS de la cédula (5 dígitos o más).
 * - Se conserva el de "V" más antiguo (la misma regla con la que la tienda busca la cédula).
 * - Si en un grupo hay letras distintas (por ejemplo V-123 y E-123) NO se toca: puede ser otra persona.
 *   Sale en el Excel como "revisar a mano".
 * - Ninguna tabla tiene llaves foráneas hacia clientes; solo usan cliente_id pedidos_venta y cupon_usos.
 *
 * Usa DATABASE_URL (o UNIFICAR_DATABASE_URL si existe). Imprime a qué servidor se conecta.
 * Con el driver HTTP de Neon cada consulta va por separado: si se corta a la mitad, volver a correrlo
 * (es seguro repetirlo: lo ya unido ya no sale como duplicado).
 */
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { neon } = require('@neondatabase/serverless');

const args = process.argv.slice(2);
const APLICAR = args.includes('--aplicar');
const carpetaArg = args.find((a) => !a.startsWith('--'));

const url = process.env.UNIFICAR_DATABASE_URL || process.env.DATABASE_URL;
if (!url) {
  console.error('Falta DATABASE_URL (o UNIFICAR_DATABASE_URL).');
  process.exit(1);
}
const sql = neon(url);

const celda = (v) => {
  const s = v == null ? '' : String(v);
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const fecha = (f) => (f ? new Date(f).toISOString().slice(0, 10) : '');
const letraDe = (cedula) => {
  const m = String(cedula || '').trim().toUpperCase().match(/^([A-Z])/);
  return m ? m[1] : '';
};
const vacio = (v) => v == null || String(v).trim() === '';
const CAMPOS = ['nombre', 'telefono', 'email', 'direccion', 'ciudad', 'rif'];

async function main() {
  let host = '?';
  try { host = new URL(url).host; } catch (e) { /* se deja ? */ }
  console.log(`Base: ${host}`);
  console.log(APLICAR ? 'Modo: APLICAR (cambia la base)' : 'Modo: SOLO MIRA (no cambia nada)');

  const filas = await sql`
    WITH c AS (
      SELECT cl.*, REGEXP_REPLACE(COALESCE(cl.cedula, ''), '[^0-9]', '', 'g') AS digitos
      FROM clientes cl
    ),
    dup AS (
      SELECT digitos FROM c WHERE LENGTH(digitos) >= 5 GROUP BY digitos HAVING COUNT(*) > 1
    )
    SELECT c.*,
           (SELECT COUNT(*) FROM pedidos_venta p WHERE p.cliente_id = c.id)::int AS pedidos,
           (SELECT COUNT(*) FROM cupon_usos u WHERE u.cliente_id = c.id)::int AS cupones
    FROM c JOIN dup USING (digitos)
    ORDER BY c.digitos, c.id
  `;

  const grupos = new Map();
  for (const f of filas) {
    if (!grupos.has(f.digitos)) grupos.set(f.digitos, []);
    grupos.get(f.digitos).push(f);
  }

  const planes = [];
  for (const [digitos, clientes] of grupos) {
    const letras = new Set(clientes.map((c) => letraDe(c.cedula)).filter(Boolean));
    const ordenados = [...clientes].sort((a, b) => {
      const av = letraDe(a.cedula) === 'V' ? 0 : 1;
      const bv = letraDe(b.cedula) === 'V' ? 0 : 1;
      return av - bv || Number(a.id) - Number(b.id);
    });
    const conserva = ordenados[0];
    const repetidos = ordenados.slice(1);
    planes.push({ digitos, clientes, conserva, repetidos, aMano: letras.size > 1 });
  }

  // Excel
  const carpeta = path.resolve(carpetaArg || `unificar-clientes-${new Date().toISOString().slice(0, 10)}`);
  fs.mkdirSync(carpeta, { recursive: true });
  const columnas = ['Cédula (números)', 'Acción', 'ID cliente', 'Cédula guardada', 'Nombre', 'Teléfono', 'Creado', 'Pedidos', 'Usos de cupón'];
  const lineas = [columnas.join(';')];
  for (const p of planes) {
    for (const c of p.clientes) {
      const accion = p.aMano ? 'REVISAR A MANO (letras distintas)' : c.id === p.conserva.id ? 'SE CONSERVA' : `se une al #${p.conserva.id}`;
      lineas.push([p.digitos, accion, c.id, c.cedula, c.nombre, c.telefono, fecha(c.created_at), c.pedidos, c.cupones].map(celda).join(';'));
    }
  }
  const archivo = path.join(carpeta, 'clientes-duplicados.csv');
  fs.writeFileSync(archivo, '﻿' + lineas.join('\r\n'), 'utf8');

  const aUnir = planes.filter((p) => !p.aMano);
  const aMano = planes.filter((p) => p.aMano);
  console.log(`Grupos duplicados: ${planes.length} (${aUnir.reduce((n, p) => n + p.repetidos.length, 0)} clientes a unir; ${aMano.length} grupos para revisar a mano)`);
  console.log(`Excel: ${archivo}`);

  if (!APLICAR) {
    console.log('No se cambió nada. Revisa el Excel y, si está bien, corre de nuevo con --aplicar.');
    return;
  }

  let pedidosMovidos = 0;
  let cuponesMovidos = 0;
  let borrados = 0;
  for (const p of aUnir) {
    const conservaId = Number(p.conserva.id);
    const idsRepetidos = p.repetidos.map((c) => Number(c.id));

    // Datos que le falten al que se conserva: el más reciente de los repetidos que lo tenga
    const recientes = [...p.repetidos].sort((a, b) => Number(b.id) - Number(a.id));
    const completar = {};
    for (const campo of CAMPOS) {
      if (!vacio(p.conserva[campo])) continue;
      const fuente = recientes.find((c) => !vacio(c[campo]));
      if (fuente) completar[campo] = fuente[campo];
    }
    if (Object.keys(completar).length > 0) {
      await sql`
        UPDATE clientes SET
          nombre = COALESCE(NULLIF(TRIM(nombre), ''), ${completar.nombre ?? null}),
          telefono = COALESCE(NULLIF(TRIM(telefono), ''), ${completar.telefono ?? null}),
          email = COALESCE(NULLIF(TRIM(email), ''), ${completar.email ?? null}),
          direccion = COALESCE(NULLIF(TRIM(direccion), ''), ${completar.direccion ?? null}),
          ciudad = COALESCE(NULLIF(TRIM(ciudad), ''), ${completar.ciudad ?? null}),
          rif = COALESCE(NULLIF(TRIM(rif), ''), ${completar.rif ?? null})
        WHERE id = ${conservaId}
      `;
    }

    const ped = await sql`UPDATE pedidos_venta SET cliente_id = ${conservaId} WHERE cliente_id = ANY(${idsRepetidos}) RETURNING id`;
    const cup = await sql`UPDATE cupon_usos SET cliente_id = ${conservaId} WHERE cliente_id = ANY(${idsRepetidos}) RETURNING cupon_id`;
    // Solo se borran si ya no les queda nada apuntando
    const quedan = await sql`
      SELECT (SELECT COUNT(*) FROM pedidos_venta WHERE cliente_id = ANY(${idsRepetidos}))
           + (SELECT COUNT(*) FROM cupon_usos WHERE cliente_id = ANY(${idsRepetidos})) AS n
    `;
    if (Number(quedan[0].n) > 0) {
      console.log(`Cédula ${p.digitos}: quedaron registros apuntando a los repetidos; no se borran (volver a correr).`);
      continue;
    }
    const del = await sql`DELETE FROM clientes WHERE id = ANY(${idsRepetidos}) RETURNING id`;
    pedidosMovidos += ped.length;
    cuponesMovidos += cup.length;
    borrados += del.length;
    console.log(`Cédula ${p.digitos}: se conserva #${conservaId}; unidos ${idsRepetidos.map((i) => `#${i}`).join(', ')} (${ped.length} pedidos, ${cup.length} cupones${Object.keys(completar).length ? `; completado: ${Object.keys(completar).join(', ')}` : ''})`);
  }
  console.log(`Listo: ${borrados} clientes repetidos unidos, ${pedidosMovidos} pedidos y ${cuponesMovidos} usos de cupón movidos.`);
  if (aMano.length > 0) console.log(`Quedan ${aMano.length} grupos para revisar a mano (ver Excel).`);
}

main().catch((err) => {
  console.error('Error:', err.message || err);
  process.exit(1);
});
