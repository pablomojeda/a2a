// What a principal may send: pure functions, no I/O. Owners have no limits; guests do.
import type { Principal } from "./store.ts";

export const OWNER = { question: 100_000, context: 200_000 };
const SCOPE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const TARGET_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export interface AskInput {
  question: string;
  context: string | null;
  scope: string | null;
  to: string | null;
  asker_dir: string | null;
}
export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const str = (v: unknown, field: string): Parsed<string | null> =>
  v === undefined || v === null ? { ok: true, value: null }
  : typeof v === "string" ? { ok: true, value: v }
  : { ok: false, error: `${field} tiene que ser texto` };

/** Parses the body of an ask (HTTP or MCP) into an AskInput. Unknown fields are ignored. */
export function parseAsk(body: unknown): Parsed<AskInput> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, error: "el cuerpo tiene que ser un objeto JSON" };
  const b = body as Record<string, unknown>;
  const out: Record<string, string | null> = {};
  for (const f of ["question", "context", "scope", "to", "asker_dir"] as const) {
    const r = str(b[f], f);
    if (!r.ok) return r;
    out[f] = r.value?.trim() || null;
  }
  const question = out.question;
  if (!question) return { ok: false, error: "falta question" };
  return { ok: true, value: { question, context: out.context ?? null, scope: out.scope ?? null, to: out.to ?? null, asker_dir: out.asker_dir ?? null } };
}

export interface AskDecision { target: string; scope: string }

/** Decides where an ask goes, or why it is refused. counts: questions today and still open. */
export function decideAsk(p: Principal, a: AskInput, counts: { today: number; open: number }): Parsed<AskDecision> {
  if (p.kind === "owner") {
    if (a.question.length > OWNER.question || (a.context?.length ?? 0) > OWNER.context)
      return { ok: false, error: `la pregunta o el contexto son demasiado largos (máximo ${OWNER.question} y ${OWNER.context} caracteres)` };
    if (!a.to || !TARGET_RE.test(a.to)) return { ok: false, error: "falta to (la máquina que contesta, por ejemplo mac)" };
    if (!a.scope || !SCOPE_RE.test(a.scope)) return { ok: false, error: "falta scope (el tema, por ejemplo proyecto)" };
    return { ok: true, value: { target: a.to, scope: a.scope } };
  }
  // guest: the token decides target and scopes; the request can only pick among its scopes
  const maxQ = p.max_chars ?? OWNER.question, maxC = p.max_chars ?? OWNER.context;
  if (a.question.length > maxQ) return { ok: false, error: `la pregunta tiene ${a.question.length} caracteres (máximo ${maxQ}): preguntá por el concepto` };
  if ((a.context?.length ?? 0) > maxC) return { ok: false, error: `el contexto tiene ${a.context?.length} caracteres (máximo ${maxC})` };
  const scope = a.scope ?? (p.scopes.length === 1 ? p.scopes[0]! : null);
  if (!scope) return { ok: false, error: `elegí un tema (scope): ${p.scopes.join(", ") || "no tenés temas habilitados"}` };
  if (!p.scopes.includes(scope)) return { ok: false, error: `el tema '${scope}' no está habilitado para vos. Temas: ${p.scopes.join(", ") || "ninguno"}` };
  if (p.daily_limit !== null && counts.today >= p.daily_limit) return { ok: false, error: `llegaste al límite de ${p.daily_limit} preguntas por día; se renueva a las 00:00 UTC` };
  if (p.max_pending !== null && counts.open >= p.max_pending) return { ok: false, error: `ya tenés ${counts.open} preguntas sin terminar (máximo ${p.max_pending}); esperá alguna respuesta` };
  return { ok: true, value: { target: p.target, scope } };
}
