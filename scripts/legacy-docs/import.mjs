/**
 * Carga los documentos del sistema anterior (extraidos con extract.py) como
 * adjuntos de produccion de la partida de cotizacion correspondiente.
 *
 * Ligado: carpeta GUID -> cotizacionesPartidas.token (respaldo SQL) ->
 * cotizacion (folio legacy) + posicion -> QuoteItem. Si la posicion no
 * coincide, se intenta por descripcion unica dentro de la cotizacion.
 * Al ser de audiencia PRODUCTION, tambien aparecen en la orden de produccion.
 *
 * Idempotente: el pathname es determinista y se omite si ya existe.
 *
 * Uso:
 *   DATABASE_URL=... BLOB_READ_WRITE_TOKEN=... node scripts/legacy-docs/import.mjs \
 *     <carpeta_extraida> <dump.sql> [--execute] [--limit=N]
 */
import fs from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { put } from "@vercel/blob";
import { extractTablesFromDump } from "../mysql-dump-parser.js";

const [, , dir, dumpFile, ...flags] = process.argv;
const EXECUTE = flags.includes("--execute");
const LIMIT = Number((flags.find((f) => f.startsWith("--limit=")) || "").split("=")[1]) || Infinity;
if (!dir || !dumpFile) {
  console.error("Uso: node scripts/legacy-docs/import.mjs <carpeta_extraida> <dump.sql> [--execute] [--limit=N]");
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error("Falta DATABASE_URL");
  process.exit(1);
}
if (EXECUTE && !process.env.BLOB_READ_WRITE_TOKEN) {
  console.error("Falta BLOB_READ_WRITE_TOKEN");
  process.exit(1);
}
const prisma = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });

const CONTENT_TYPES = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".dxf": "application/dxf",
  ".dwg": "application/acad",
  ".step": "application/step",
  ".stp": "application/step",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
};

const norm = (s) =>
  String(s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();

function buildFolio(cot) {
  const px = String(cot.folioPx ?? "").trim();
  const n = String(cot.folio ?? "").trim();
  const ser = String(cot.serie || "A").trim() || "A";
  return px && n ? `${px}-${n}-${ser}` : null;
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")).filter((m) => m.guid);
  console.log(`Archivos en manifiesto: ${manifest.length}`);

  const t = await extractTablesFromDump(dumpFile, ["cotizacionesPartidas", "cotizaciones"]);
  const partidas = new Map(t.cotizacionesPartidas.map((r) => [String(r.token || "").toUpperCase(), r]));
  const cots = new Map(t.cotizaciones.map((r) => [r.token, r]));

  const quotes = await prisma.quote.findMany({
    where: { internalObservations: { startsWith: "[legacy:" }, deletedAt: null },
    select: {
      id: true,
      folio: true,
      internalObservations: true,
      items: { select: { id: true, position: true, description: true } },
    },
  });
  const byFolio = new Map(quotes.map((q) => [q.folio, q]));
  // Varias versiones pueden heredar la misma marca legacy; se prefiere el folio.
  const byToken = new Map();
  for (const q of quotes) {
    const token = q.internalObservations.match(/^\[legacy:([^\]]+)\]/)?.[1];
    if (token && !byToken.has(token)) byToken.set(token, q);
  }

  const itemCache = new Map();
  function resolve(guid) {
    if (itemCache.has(guid)) return itemCache.get(guid);
    let res;
    const pa = partidas.get(guid);
    if (!pa) res = { reason: "La carpeta no es una partida del respaldo" };
    else {
      const cot = cots.get(pa.relCot);
      const folio = cot ? buildFolio(cot) : null;
      const q = (folio && byFolio.get(folio)) || byToken.get(pa.relCot);
      if (!q) res = { reason: `Cotizacion ${folio || pa.relCot} no esta en el ERP`, folio };
      else {
        let it = q.items.find((i) => i.position === Number(pa.posicion));
        let method = "posicion";
        if (!it || (norm(it.description) !== norm(pa.descripcion) && norm(pa.descripcion))) {
          const hits = q.items.filter((i) => norm(i.description) === norm(pa.descripcion));
          if (hits.length === 1) {
            it = hits[0];
            method = "descripcion";
          } else if (!it) {
            it = null;
          }
        }
        res = it
          ? { quote: q, item: it, method }
          : { reason: `Partida "${pa.descripcion}" (pos ${pa.posicion}) no encontrada en ${q.folio}`, folio: q.folio };
      }
    }
    itemCache.set(guid, res);
    return res;
  }

  const existing = new Set(
    (await prisma.quoteItemAttachment.findMany({
      where: { pathname: { contains: "/legacy-" } },
      select: { pathname: true },
    })).map((a) => a.pathname)
  );

  const plan = [];
  const failures = [];
  for (const m of manifest) {
    const r = resolve(m.guid);
    if (!r.item) {
      failures.push({ ...m, reason: r.reason, folio: r.folio || "" });
      continue;
    }
    const pathname = `quotes/${r.quote.id}/items/${r.item.id}/legacy-${m.guid.slice(0, 8)}-${m.file}`;
    plan.push({ ...m, pathname, quoteId: r.quote.id, folio: r.quote.folio, itemId: r.item.id, method: r.method, exists: existing.has(pathname) });
  }

  const byMethod = plan.reduce((acc, p) => ((acc[p.method] = (acc[p.method] || 0) + 1), acc), {});
  const pending = plan.filter((p) => !p.exists);
  const reasons = failures.reduce((acc, f) => {
    const k = f.reason.replace(/".*"|\d{4}-\d+-\w+|pos \d+/g, "…");
    acc[k] = (acc[k] || 0) + 1;
    return acc;
  }, {});
  console.log({
    ligados: plan.length,
    porMetodo: byMethod,
    yaCargados: plan.length - pending.length,
    porSubir: pending.length,
    mbPorSubir: Math.round(pending.reduce((s, p) => s + p.size, 0) / 1e6),
    sinLigar: failures.length,
    partidasLigadas: new Set(plan.map((p) => p.itemId)).size,
    cotizaciones: new Set(plan.map((p) => p.quoteId)).size,
  });
  console.log("Motivos sin ligar:", reasons);

  const csv = [
    "estado,carpeta,archivo,cotizacion,metodo_o_motivo,zip",
    ...plan.map((p) => ["ligado", p.guid, p.file, p.folio, p.method, p.zip].join(",")),
    ...failures.map((f) => ["sin ligar", f.guid, f.file, f.folio, `"${f.reason.replace(/"/g, "'")}"`, f.zip].join(",")),
  ].join("\n");
  const reportPath = path.join(dir, "reporte-ligado.csv");
  fs.writeFileSync(reportPath, "﻿" + csv);
  console.log(`Reporte: ${reportPath}`);

  if (!EXECUTE) {
    console.log("Simulacion: no se subio nada. Agrega --execute para cargar.");
    return;
  }

  const todo = pending.slice(0, LIMIT);
  const sortByItem = new Map();
  let done = 0;
  let failed = 0;
  const CONCURRENCY = 6;
  let cursor = 0;
  async function worker() {
    while (cursor < todo.length) {
      const p = todo[cursor++];
      try {
        const body = fs.readFileSync(path.join(dir, p.path));
        const blob = await put(p.pathname, body, {
          access: "private",
          contentType: CONTENT_TYPES[p.ext] || "application/octet-stream",
          addRandomSuffix: false,
          allowOverwrite: true,
          token: process.env.BLOB_READ_WRITE_TOKEN,
        });
        const order = sortByItem.get(p.itemId) ?? (await prisma.quoteItemAttachment.count({ where: { quoteItemId: p.itemId } }));
        sortByItem.set(p.itemId, order + 1);
        await prisma.quoteItemAttachment.upsert({
          where: { pathname: blob.pathname || p.pathname },
          update: {},
          create: {
            quoteItemId: p.itemId,
            pathname: blob.pathname || p.pathname,
            url: blob.url || null,
            fileName: p.file,
            contentType: CONTENT_TYPES[p.ext] || "application/octet-stream",
            sizeBytes: p.size,
            audience: "PRODUCTION",
            sortOrder: order,
          },
        });
        done++;
      } catch (err) {
        failed++;
        console.error(`\nError ${p.folio} ${p.file}: ${err.message}`);
      }
      if ((done + failed) % 25 === 0) process.stdout.write(`\rSubidos ${done}/${todo.length} · errores ${failed}`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  console.log(`\nListo. Subidos ${done}, errores ${failed}. Si hubo errores, vuelve a correr: solo sube lo que falte.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
