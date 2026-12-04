// a2a-relay admin: tokens and reviews, run where the database lives (for example: docker exec -i a2a-relay bun /app/admin.ts <command>).
//   token add <name> --owner [--answers]                       the operator's machines and apps: no limits
//   token add <name> --scopes a,b [--target mac] [--limit 20] [--open 2] [--chars 4000] [--review 10] [--days 90] [--note "…"]
//     --limit, --open, --chars and --days accept «none» (no limit)
//   token rotate|revoke <name>      token list      token set <name> --limit N|--scopes a,b|--review N|--days N
//   messages [n]                    metadata of the last n messages (no text)
// The token is printed once; only its hash is stored.
import { Store, type Principal } from "./store.ts";

const store = new Store(process.env.A2A_DB ?? "data/a2a.db");
const [cmd, sub, ...rest] = process.argv.slice(2);
function die(m: string): never { console.error(`a2a-relay: ${m}`); process.exit(2); }
function flags(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) die(`argumento de más: ${a}`);
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--")) out[a.slice(2)] = "1";
    else { out[a.slice(2)] = next; i++; }
  }
  return out;
}
const int = (v: string | undefined, name: string): number | null | undefined => {
  if (v === undefined) return undefined;
  if (v === "none") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) die(`--${name} tiene que ser un entero >= 0`);
  return n;
};
const days = (v: string | undefined): string | null | undefined => {
  const n = int(v, "days");
  return n === undefined || n === null ? n : new Date(Date.now() + n * 86_400_000).toISOString();
};
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

if (cmd === "token") {
  const [name, ...fl] = rest;
  if (sub === "list") {
    for (const p of store.principals())
      console.log([p.name, p.kind, p.revoked ? "REVOCADO" : "activo", p.kind === "guest" ? `temas=${p.scopes.join(",")} → ${p.target} límite=${p.daily_limit ?? "-"}/día abiertas=${p.max_pending ?? "-"} largo=${p.max_chars ?? "-"} revisión=${p.review_left}` : p.can_answer ? "contesta" : "", p.expires ? `vence ${p.expires.slice(0, 10)}` : "", p.note ?? ""].filter(Boolean).join("\t"));
    process.exit(0);
  }
  if (!name || !NAME_RE.test(name)) die("falta el nombre (minúsculas, números y guiones)");
  const f = flags(fl);
  if (sub === "add") {
    if (store.principal(name)) die(`${name} ya existe (token rotate ${name} para uno nuevo)`);
    let token: string;
    if (f.owner) token = store.addPrincipal({ name, kind: "owner", can_answer: !!f.answers, note: f.note ?? null });
    else {
      const scopes = (f.scopes ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (!scopes.length) die("un invitado necesita --scopes");
      token = store.addPrincipal({
        name, kind: "guest", scopes, target: f.target ?? "mac",
        daily_limit: f.limit ? int(f.limit, "limit") ?? null : 20, max_pending: f.open ? int(f.open, "open") ?? null : 2,
        max_chars: f.chars ? int(f.chars, "chars") ?? null : 4000,
        review_left: int(f.review, "review") ?? 10, expires: days(f.days ?? "90") ?? null, note: f.note ?? null,
      });
    }
    console.log(token);
    console.error(`a2a-relay: token de ${name} creado; se muestra una sola vez.`);
  } else if (sub === "rotate") {
    const t = store.rotate(name) ?? die(`no existe ${name}`);
    console.log(t);
    console.error(`a2a-relay: token nuevo para ${name}; el anterior ya no sirve.`);
  } else if (sub === "revoke") {
    if (!store.revoke(name)) die(`no existe ${name} o ya estaba revocado`);
    console.error(`a2a-relay: ${name} revocado.`);
  } else if (sub === "set") {
    const fields: Partial<Principal> = {};
    if (f.scopes) fields.scopes = f.scopes.split(",").map((s) => s.trim()).filter(Boolean);
    if (f.target) fields.target = f.target;
    if (f.limit) fields.daily_limit = int(f.limit, "limit") ?? null;
    if (f.open) fields.max_pending = int(f.open, "open") ?? null;
    if (f.chars) fields.max_chars = int(f.chars, "chars") ?? null;
    if (f.review) fields.review_left = int(f.review, "review") ?? 0;
    if (f.days) fields.expires = days(f.days) ?? null;
    if (f.note) fields.note = f.note;
    if (!store.update(name, fields)) die(`no existe ${name} o no hay nada para cambiar`);
    console.error(`a2a-relay: ${name} actualizado.`);
  } else die("token add|rotate|revoke|set|list");
} else if (cmd === "messages") {
  const n = Number(sub ?? 30);
  const rows = store.db.query<{ id: string; sender: string; target: string; scope: string; status: string; created: string }, { n: number }>(
    `SELECT id, sender, target, scope, status, created FROM messages ORDER BY created DESC LIMIT $n`).all({ n });
  for (const r of rows) console.log([r.created, r.id, `${r.sender}→${r.target}`, r.scope, r.status].join("\t"));
} else {
  console.error("a2a-relay token add|rotate|revoke|set|list · a2a-relay messages [n]");
  process.exit(cmd ? 2 : 0);
}
