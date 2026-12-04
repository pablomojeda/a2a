// a2a audit — la calidad de las respuestas: junta lo que guarda la máquina que contesta (pregunta, respuesta,
// run.json con costo, tiempo y turnos, y la conversación entera del agente) con lo que guarda el relé (estado final,
// revisión y la nota de quien preguntó). Corre en la máquina que contesta; lo llama «a2a audit».
//   a2a audit [--days N] [--from <quien>]   tabla y resumen (30 días por defecto)
//   a2a audit <id>                          una respuesta en detalle: herramientas, archivos leídos, permisos negados
//   a2a audit --jsonl [--days N]            una línea JSON por pregunta, con los textos, para evaluarlas después
// Lee A2A_STATE (~/.local/state/a2a) y A2A_CLIENT_CONF (~/.config/a2a/client.conf).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const HOME = homedir();
const STATE = process.env.A2A_STATE ?? join(HOME, ".local/state/a2a");
const CLIENT_CONF = process.env.A2A_CLIENT_CONF ?? join(HOME, ".config/a2a/client.conf");
const ID = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/;

function die(m: string): never { console.error(`a2a: ${m}`); process.exit(2); }
const args = process.argv.slice(2);
let days = 30, from = "", jsonl = false, one = "";
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "--days") { days = Number(args[++i]); if (!Number.isInteger(days) || days < 1) die("--days tiene que ser un entero >= 1"); }
  else if (a === "--from") from = args[++i] ?? die("falta el nombre en --from");
  else if (a === "--jsonl") jsonl = true;
  else if (ID.test(a)) one = a;
  else die(`argumento desconocido: ${a} (a2a audit [--days N] [--from quien] [--jsonl] [<id>])`);
}

const idDate = (id: string) => new Date(id.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z.*/, "$1-$2-$3T$4:$5:$6Z"));
const since = new Date(Date.now() - days * 86_400_000);
const read = (p: string) => { try { return readFileSync(p, "utf8"); } catch { return null; } };
const readJson = (p: string): J | null => { const t = read(p); if (!t) return null; try { return JSON.parse(t); } catch { return null; } };
const tilde = (p: string) => p.startsWith(HOME) ? "~" + p.slice(HOME.length) : p;

async function relayRows(): Promise<Map<string, J>> {
  const out = new Map<string, J>();
  const line = read(CLIENT_CONF)?.split("\n").map((l) => l.trim().split(/\s+/)).find((w) => w[0] === "relay");
  if (!line?.[1] || !line[2]) return out;
  const tok = read(line[2].replace(/^~/, HOME))?.trim();
  if (!tok) { console.error(`a2a: no puedo leer el token del relé (${line[2]}); sigo sin el relé`); return out; }
  try {
    const r = await fetch(`${line[1].replace(/\/$/, "")}/v1/audit?days=${days}`, { headers: { authorization: `Bearer ${tok}` }, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) { console.error(`a2a: el relé respondió ${r.status} a /v1/audit; sigo sin el relé`); return out; }
    for (const row of await r.json() as J[]) out.set(row.id, row);
  } catch (e) { console.error(`a2a: el relé no contesta (${(e as Error).message}); sigo sin el relé`); }
  return out;
}

function transcript(dir: string): { tools: Record<string, number>; calls: string[]; files: string[] } {
  const tools: Record<string, number> = {}, calls: string[] = [], files = new Set<string>();
  const p = join(dir, "transcript.jsonl.gz");
  if (!existsSync(p)) return { tools, calls, files: [] };
  const text = new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(readFileSync(p))));
  for (const l of text.split("\n")) {
    if (!l.includes('"tool_use"')) continue;
    let ev: J; try { ev = JSON.parse(l); } catch { continue; }
    if (ev.type !== "assistant") continue;
    for (const c of ev.message?.content ?? []) {
      if (c.type !== "tool_use") continue;
      const name = String(c.name).replace(/^mcp__a2a__/, "");
      tools[name] = (tools[name] ?? 0) + 1;
      const i = c.input ?? {};
      const what = i.file_path ? tilde(i.file_path) : i.pattern ? `${i.pattern}${i.path ? " en " + tilde(i.path) : ""}`
        : Array.isArray(i.args) ? `${i.repo ? i.repo + ": " : ""}${i.args.join(" ")}` : i.description ?? i.prompt?.slice(0, 80) ?? "";
      calls.push(`${name} ${what}`.trim());
      if (name === "Read" && i.file_path) files.add(tilde(i.file_path));
    }
  }
  return { tools, calls, files: [...files] };
}

function record(id: string, rel: J | undefined): J {
  const dir = join(STATE, "archive", id);
  const local = existsSync(dir);
  const q = local ? readJson(join(dir, "question.json")) ?? {} : {};
  const run = local ? readJson(join(dir, "run.json")) : null;
  const answer = local ? read(join(dir, "answer.md")) : null;
  const t = local ? transcript(dir) : { tools: {}, calls: [], files: [] };
  return {
    id, created: rel?.created ?? q.created ?? idDate(id).toISOString(),
    from: rel?.sender ?? q.from ?? null, from_kind: rel?.sender_kind ?? q.from_kind ?? null, scope: rel?.scope ?? q.scope ?? null,
    status: rel?.status ?? (local ? read(join(dir, "status"))?.trim() : null) ?? null,
    courier_status: local ? read(join(dir, "status"))?.trim() ?? null : null,
    account: rel?.account ?? (local ? read(join(dir, "account"))?.trim() : null) ?? null,
    models: run?.modelUsage ? Object.keys(run.modelUsage) : [],
    cost_usd: run?.total_cost_usd ?? null, seconds: run?.duration_ms != null ? Math.round(run.duration_ms / 1000) : null,
    turns: run?.num_turns ?? null, error: run?.is_error ? run.subtype : null,
    denials: run?.permission_denials ?? [], tools: t.tools, calls: t.calls, files_read: t.files,
    has_sources: answer ? /^Fuentes:/m.test(answer) : null,
    rating: rel?.rating ?? null, rating_note: rel?.rating_note ?? null,
    reviewed_by: rel?.reviewed_by ?? null, review_note: rel?.review_note ?? null,
    question: q.question ?? null, context: q.context ?? null, answer,
    archive: local ? tilde(dir) : null,
  };
}

const rel = await relayRows();
const ids = new Set<string>(rel.keys());
const arch = join(STATE, "archive");
if (existsSync(arch)) for (const d of readdirSync(arch)) if (ID.test(d) && idDate(d) >= since) ids.add(d);
if (one) {
  if (!ids.has(one) && !existsSync(join(arch, one))) die(`no encuentro ${one} (ni en ${tilde(arch)} ni en el relé, últimos ${days} días)`);
  const r = record(one, rel.get(one));
  const line = (k: string, v: unknown) => v !== null && v !== undefined && v !== "" && console.log(`${k}: ${v}`);
  console.log(`── ${r.id} · ${r.from} (${r.from_kind}) · ${r.scope} · ${r.status}`);
  line("Cuenta y modelo", [r.account, ...r.models].filter(Boolean).join(" · "));
  line("Costo, tiempo y turnos", r.cost_usd !== null ? `USD ${r.cost_usd.toFixed(3)} · ${r.seconds} s · ${r.turns} turnos` : null);
  line("Error", r.error);
  line("Nota de quien preguntó", r.rating !== null ? `${r.rating}/5${r.rating_note ? " — " + r.rating_note : ""}` : null);
  line("Revisión", r.reviewed_by ? `${r.reviewed_by}${r.review_note ? " — " + r.review_note : ""}` : null);
  console.log(`\nPregunta:\n${r.question ?? "(no está en esta máquina)"}`);
  if (r.context) console.log(`\nContexto:\n${r.context}`);
  console.log(`\nRespuesta:\n${r.answer ?? "(no está en esta máquina)"}`);
  if (r.calls.length) console.log(`\nHerramientas (${r.calls.length}):\n${r.calls.map((c: string) => "- " + c).join("\n")}`);
  if (r.denials.length) console.log(`\nPermisos negados:\n${r.denials.map((d: J) => "- " + JSON.stringify(d)).join("\n")}`);
  if (r.archive) console.log(`\nArchivo: ${r.archive}`);
  process.exit(0);
}

const recs = [...ids].sort().reverse().map((id) => record(id, rel.get(id))).filter((r) => !from || r.from === from);
if (jsonl) { for (const r of recs) console.log(JSON.stringify(r)); process.exit(0); }
if (!recs.length) { console.log(`a2a: sin preguntas en los últimos ${days} días`); process.exit(0); }

const pad = (s: unknown, n: number) => String(s ?? "-").slice(0, n).padEnd(n);
console.log(`${pad("fecha (UTC)", 12)} ${pad("quién", 10)} ${pad("tema", 10)} ${pad("estado", 8)} ${pad("seg", 4)} ${pad("turn", 4)} ${pad("USD", 6)} ${pad("nota", 4)} id`);
for (const r of recs)
  console.log(`${pad(String(r.created).slice(5, 16).replace("T", " "), 12)} ${pad(r.from, 10)} ${pad(r.scope, 10)} ${pad(r.status, 8)} ${pad(r.seconds, 4)} ${pad(r.turns, 4)} ${pad(r.cost_usd?.toFixed(2), 6)} ${pad(r.rating, 4)} ${r.id}`);

const count = (f: (r: J) => unknown) => recs.reduce<Record<string, number>>((a, r) => { const k = String(f(r) ?? "-"); a[k] = (a[k] ?? 0) + 1; return a; }, {});
const fmt = (o: Record<string, number>) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ");
const withRun = recs.filter((r) => r.cost_usd !== null);
const secs = withRun.map((r) => r.seconds as number).sort((a, b) => a - b);
const rated = recs.filter((r) => r.rating !== null);
const answered = recs.filter((r) => r.answer);
console.log(`\n${recs.length} preguntas en ${days} días · estado: ${fmt(count((r) => r.status))} · quién: ${fmt(count((r) => r.from))}`);
if (withRun.length) {
  const cost = withRun.reduce((a, r) => a + r.cost_usd, 0);
  console.log(`Con métricas (${withRun.length}): USD ${cost.toFixed(2)} en total, ${(cost / withRun.length).toFixed(2)} por respuesta · mediana ${secs[Math.floor(secs.length / 2)]} s · máximo ${secs.at(-1)} s`);
}
if (rated.length) console.log(`Notas de quien preguntó (${rated.length}): promedio ${(rated.reduce((a, r) => a + r.rating, 0) / rated.length).toFixed(1)}/5 · bajas (≤2): ${rated.filter((r) => r.rating <= 2).map((r) => r.id).join(", ") || "ninguna"}`);
else console.log("Notas de quien preguntó: ninguna todavía");
const noSources = answered.filter((r) => r.has_sources === false), denied = recs.filter((r) => r.denials.length);
if (noSources.length) console.log(`Sin línea «Fuentes:» (${noSources.length}): ${noSources.map((r) => r.id).join(", ")}`);
if (denied.length) console.log(`Con permisos negados (${denied.length}): ${denied.map((r) => r.id).join(", ")}`);
console.log("Detalle: a2a audit <id> · para evaluarlas: a2a audit --jsonl");
