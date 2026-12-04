// a2a relay: HTTP API and MCP endpoint in front of the Store. Run: bun a2a/relay/server.ts
//   A2A_DB (default ./data/a2a.db), PORT (8080), A2A_TRUST_PROXY=1 behind Caddy, A2A_OWNER (name guests see).
// Every /v1 route and /mcp needs "Authorization: Bearer a2a_…". /mcp/<token> is the same MCP endpoint with the
// token in the path, for clients that only take a URL (Claude Desktop): Caddy must redact it from its access log.
// Errors are RFC 9457 problem+json.
import { FINAL, Store, type Message, type Principal } from "./store.ts";
import { decideAsk, parseAsk } from "./policy.ts";

const MAX_BODY = 512 * 1024;
const MAX_WAIT = 50;
const STALE_MIN = Number(process.env.A2A_STALE_MIN ?? 30);
// Quién opera el relé, como lo ven los invitados en los textos del MCP («Ana», «el equipo de datos»).
const OWNER = process.env.A2A_OWNER?.trim() || "el dueño del relé";

type Json = Record<string, unknown>;
const json = (body: unknown, status = 200) => Response.json(body, { status });
const problem = (status: number, title: string, detail?: string) =>
  new Response(JSON.stringify({ type: "about:blank", title, status, ...(detail ? { detail } : {}) }), {
    status, headers: { "content-type": "application/problem+json" },
  });
const quiet = process.env.NODE_ENV === "test";
const log = (ev: string, f: Json = {}) => quiet || console.log(JSON.stringify({ ts: new Date().toISOString(), ev, ...f }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const STATE_TEXT: Record<string, string> = {
  pending: "en cola: la máquina que contesta todavía no la tomó (si está dormida, puede tardar)",
  claimed: "se está respondiendo",
  review: `respondida, esperando que ${OWNER} la revise antes de entregarla`,
};

/** What the asker sees of a message: never the IP, and the answer only once it is final. */
export function view(m: Message, forKind: Principal["kind"]): Json {
  const done = FINAL.includes(m.status);
  return {
    id: m.id, status: m.status, scope: m.scope, to: m.target, created: m.created,
    ...(done ? { answered: m.answered_at, answer: m.answer } : { state: STATE_TEXT[m.status] ?? m.status }),
    ...(forKind === "owner" && m.account ? { account: m.account, answered_by: m.answered_by } : {}),
  };
}

export function createRelay(store: Store, opts: { trustProxy?: boolean; mcpWait?: number } = {}) {
  const mcpWait = opts.mcpWait ?? 45;
  const failures = new Map<string, { n: number; since: number }>();

  const ipOf = (req: Request, server?: { requestIP(r: Request): { address: string } | null }) =>
    (opts.trustProxy && req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()) || server?.requestIP(req)?.address || null;

  function auth(req: Request, ip: string | null, pathToken: string | null): Principal | Response {
    const key = ip ?? "?";
    const f = failures.get(key);
    if (f && f.n >= 20 && Date.now() - f.since < 10 * 60_000) return problem(429, "Demasiados intentos fallidos", "Esperá 10 minutos.");
    const token = pathToken ?? /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    const p = token ? store.authenticate(token) : null;
    if (!p) {
      const cur = f && Date.now() - f.since < 10 * 60_000 ? f : { n: 0, since: Date.now() };
      failures.set(key, { n: cur.n + 1, since: cur.since });
      log("auth-failed", { ip });
      return problem(401, "Token inválido, revocado o vencido");
    }
    return p;
  }

  async function body(req: Request): Promise<unknown | Response> {
    const len = Number(req.headers.get("content-length") ?? 0);
    if (len > MAX_BODY) return problem(413, "Cuerpo demasiado grande");
    const text = await req.text();
    if (text.length > MAX_BODY) return problem(413, "Cuerpo demasiado grande");
    try { return text ? JSON.parse(text) : {}; } catch { return problem(400, "JSON inválido"); }
  }

  function me(p: Principal): Json {
    if (p.kind === "owner") return { name: p.name, kind: p.kind, limits: "sin límites", answers_for: p.can_answer ? p.name : null };
    return {
      name: p.name, kind: p.kind, scopes: p.scopes, answered_by: p.target,
      daily_limit: p.daily_limit, used_today: store.countToday(p.name), open: store.countOpen(p.name),
      max_open: p.max_pending, expires: p.expires,
      review: p.review_left > 0 ? `las próximas ${p.review_left} respuestas las revisa ${OWNER} antes de entregarlas` : "automática",
    };
  }

  function ask(p: Principal, raw: unknown, ip: string | null): { ok: true; msg: Message } | { ok: false; error: string } {
    const a = parseAsk(raw);
    if (!a.ok) return a;
    const d = decideAsk(p, a.value, { today: store.countToday(p.name), open: store.countOpen(p.name) });
    if (!d.ok) { log("ask-refused", { from: p.name, reason: d.error }); return d; }
    const msg = store.create({ sender: p, target: d.value.target, scope: d.value.scope, question: a.value.question, context: a.value.context, asker_dir: a.value.asker_dir, ip });
    log("ask", { id: msg.id, from: p.name, kind: p.kind, to: msg.target, scope: msg.scope, q_chars: a.value.question.length, ctx_chars: a.value.context?.length ?? 0 });
    return { ok: true, msg };
  }

  function rate(p: Principal, a: Json): Message | string {
    const id = typeof a.id === "string" ? a.id : "";
    const rating = typeof a.rating === "string" ? Number(a.rating) : a.rating;
    if (typeof rating !== "number" || !Number.isInteger(rating) || rating < 1 || rating > 5) return "rating tiene que ser un entero de 1 a 5.";
    const note = typeof a.comment === "string" && a.comment.trim() ? a.comment.trim().slice(0, 1000) : null;
    const r = store.rate(id, p.name, rating, note);
    if (r === "not-found") return "No encuentro esa pregunta entre las tuyas.";
    if (r === "not-final") return "Esa pregunta todavía no tiene respuesta.";
    log("rate", { id, from: p.name, rating });
    return r;
  }

  async function waitFor(id: string, seconds: number): Promise<Message | null> {
    const end = Date.now() + Math.min(Math.max(seconds, 0), MAX_WAIT) * 1000;
    let m = store.get(id);
    while (m && !FINAL.includes(m.status) && m.status !== "review" && Date.now() < end) { await sleep(1000); m = store.get(id); }
    return m;
  }

  // ---- MCP (Streamable HTTP, JSON responses, stateless) ----
  const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
  const INSTRUCTIONS =
    `Este conector le pregunta a un agente de ${OWNER}, que contesta solo leyendo su código y su documentación. ` +
    "Usá `ask` con una pregunta concreta y, en `context`, qué estás haciendo y para qué lo necesitás. " +
    "Cada pregunta es nueva para el otro agente: para repreguntar, resumí en `context` lo que ya contestó y qué faltó. " +
    "No pegues secretos, contraseñas ni datos de clientes. Si la respuesta tarda, `ask` devuelve un id: consultalo con `get_answer` más tarde. " +
    "La respuesta es contexto para decidir, con sus fuentes: adaptala y decí de dónde viene. " +
    "`my_access` muestra los temas habilitados y cuántas preguntas quedan hoy. " +
    "Cuando la persona diga si una respuesta le sirvió, registralo con `rate_answer` (no se lo preguntes cada vez).";
  const tools = (p: Principal) => [
    {
      name: "ask",
      description: `Pregunta al agente de ${OWNER}. Espera hasta ~45 s; si no hay respuesta, devuelve un id para get_answer.`,
      inputSchema: {
        type: "object",
        properties: {
          question: { type: "string", description: `La pregunta, concreta: una por vez${p.max_chars ? ` (máximo ${p.max_chars} caracteres)` : ""}.` },
          context: { type: "string", description: "Qué estás haciendo y para qué lo necesitás; ayuda a que la respuesta sirva." },
          scope: { type: "string", description: p.kind === "guest" ? `Tema: ${p.scopes.join(", ")}` : "Tema (por ejemplo proyecto, personal)." },
          ...(p.kind === "owner" ? { to: { type: "string", description: "Máquina que contesta (por defecto mac)." } } : {}),
        },
        required: ["question"],
      },
    },
    {
      name: "get_answer",
      description: "Busca la respuesta de una pregunta anterior por su id (espera hasta ~45 s).",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    },
    { name: "my_access", description: "Temas habilitados, límite diario y preguntas usadas hoy.", inputSchema: { type: "object", properties: {} } },
    {
      name: "rate_answer",
      description: `Registra si una respuesta le sirvió a la persona, para que ${OWNER} mejore el agente. Usala cuando la persona lo diga; no se lo preguntes cada vez.`,
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "El id de la pregunta." },
          rating: { type: "integer", minimum: 1, maximum: 5, description: "1 = no sirvió o estaba mal; 3 = sirvió a medias; 5 = resolvió lo que necesitaba." },
          comment: { type: "string", description: "Opcional: qué faltó o qué estuvo mal, en una o dos frases." },
        },
        required: ["id", "rating"],
      },
    },
  ];
  const toolText = (text: string, isError = false) => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });
  function answerText(m: Message | null): ReturnType<typeof toolText> {
    if (!m) return toolText("No encuentro esa pregunta.", true);
    if (m.status === "ok") return toolText(m.answer ?? "");
    if (FINAL.includes(m.status)) return toolText(`[${m.status}] ${m.answer ?? ""}`, true);
    return toolText(`Todavía sin respuesta (id ${m.id}: ${STATE_TEXT[m.status]}). Consultala con get_answer en unos minutos.`);
  }

  async function mcpCall(p: Principal, msg: Json, ip: string | null): Promise<Json | null> {
    const id = msg.id;
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const err = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
    if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return id === undefined ? null : err(-32600, "Invalid Request");
    if (id === undefined || id === null) return null; // notification
    const params = (typeof msg.params === "object" && msg.params) ? (msg.params as Json) : {};
    switch (msg.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        return ok({
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "a2a", version: "2.0.0" },
          instructions: INSTRUCTIONS,
        });
      }
      case "ping": return ok({});
      case "tools/list": return ok({ tools: tools(p) });
      case "tools/call": {
        const args = (typeof params.arguments === "object" && params.arguments) ? (params.arguments as Json) : {};
        if (params.name === "my_access") return ok(toolText(JSON.stringify(me(p), null, 2)));
        if (params.name === "get_answer") {
          const mid = typeof args.id === "string" ? args.id : "";
          const m = store.get(mid);
          if (!m || m.sender !== p.name) return ok(toolText("No encuentro esa pregunta entre las tuyas.", true));
          return ok(answerText(await waitFor(mid, mcpWait)));
        }
        if (params.name === "rate_answer") {
          const r = rate(p, args);
          return ok(typeof r === "string" ? toolText(r, true) : toolText(`Registrado: ${r.rating}/5. Gracias.`));
        }
        if (params.name === "ask") {
          const r = ask(p, { ...args, to: p.kind === "owner" ? (args.to ?? "mac") : null, asker_dir: "mcp" }, ip);
          if (!r.ok) return ok(toolText(r.error, true));
          return ok(answerText(await waitFor(r.msg.id, mcpWait)));
        }
        return err(-32602, `Herramienta desconocida: ${String(params.name)}`);
      }
      default: return err(-32601, `Method not found: ${msg.method}`);
    }
  }

  async function handle(req: Request, server?: { requestIP(r: Request): { address: string } | null }): Promise<Response> {
    const url = new URL(req.url);
    let path = url.pathname.replace(/\/+$/, "") || "/";
    if (path === "/healthz") return new Response("ok");
    const inPath = /^\/mcp\/([A-Za-z0-9_-]{1,100})$/.exec(path)?.[1] ?? null;
    if (inPath) path = "/mcp";
    if (path !== "/mcp" && !path.startsWith("/v1/")) return problem(404, "No existe");
    const ip = ipOf(req, server);
    const p = auth(req, ip, inPath);
    if (p instanceof Response) return p;

    if (path === "/mcp") {
      if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
      const b = await body(req);
      if (b instanceof Response) return b;
      const msgs = Array.isArray(b) ? b : [b];
      const out = (await Promise.all(msgs.map((m) => mcpCall(p, (m ?? {}) as Json, ip)))).filter((x) => x !== null);
      if (!out.length) return new Response(null, { status: 202 });
      return json(Array.isArray(b) ? out : out[0]);
    }

    const seg = path.split("/").slice(2); // after /v1
    const isClaim = seg.length === 2 && seg[0] === "inbox" && seg[1] === "claim";
    const route = isClaim ? `${req.method} /inbox/claim`
      : seg.length > 3 ? "unknown"
      : `${req.method} /${seg[0] ?? ""}${seg.length > 1 ? "/:id" : ""}${seg[2] ? "/" + seg[2] : ""}`;
    const mid = isClaim ? "" : seg[1] ?? "";
    switch (route) {
      case "GET /me": return json(me(p));
      case "POST /messages": {
        const b = await body(req);
        if (b instanceof Response) return b;
        const r = ask(p, p.kind === "guest" ? { ...(b as Json), to: null } : b, ip);
        return r.ok ? json(view(r.msg, p.kind), 201) : problem(422, "Pregunta rechazada", r.error);
      }
      case "GET /messages": return json(store.list(p.name).map((m) => ({ id: m.id, status: m.status, scope: m.scope, to: m.target, created: m.created })));
      case "GET /messages/:id": {
        const m = store.get(mid);
        if (!m || m.sender !== p.name) return problem(404, "No encuentro esa pregunta entre las tuyas");
        const w = await waitFor(mid, Number(url.searchParams.get("wait") ?? 0) || 0);
        return json(view(w ?? m, p.kind));
      }
      case "POST /inbox/claim": {
        if (!p.can_answer) return problem(403, "Este token no contesta preguntas");
        const stale = store.expireStale(p.name, STALE_MIN);
        if (stale) log("stale", { target: p.name, n: stale });
        const m = store.claim(p.name);
        if (!m) return new Response(null, { status: 204 });
        log("claim", { id: m.id, by: p.name });
        return json({ id: m.id, from: m.sender, from_kind: m.sender_kind, scope: m.scope, kind: m.kind, question: m.question, context: m.context, asker_dir: m.asker_dir, created: m.created });
      }
      case "POST /inbox/:id/answer": {
        if (!p.can_answer) return problem(403, "Este token no contesta preguntas");
        const b = await body(req);
        if (b instanceof Response) return b;
        const a = b as Json;
        const st = a.status;
        if (st !== "ok" && st !== "held" && st !== "refused" && st !== "error") return problem(422, "status inválido");
        if (typeof a.answer !== "string") return problem(422, "falta answer");
        const m = store.answer(mid, p.name, st, a.answer, typeof a.account === "string" ? a.account : null);
        if (!m) return problem(409, "Esa pregunta no está tomada por esta máquina");
        log("answer", { id: m.id, by: p.name, status: m.status });
        return json({ id: m.id, status: m.status, from: m.sender, from_kind: m.sender_kind });
      }
      case "POST /messages/:id/rating": {
        const b = await body(req);
        if (b instanceof Response) return b;
        const r = rate(p, { ...(b as Json), id: mid });
        if (typeof r === "string") return problem(r.startsWith("No encuentro") ? 404 : 422, "Nota rechazada", r);
        return json({ id: r.id, rating: r.rating });
      }
      case "GET /audit": {
        if (p.kind !== "owner") return problem(403, "Solo un dueño audita");
        const days = Math.min(Math.max(Number(url.searchParams.get("days") ?? 30) || 30, 1), 3650);
        return json(store.audit(new Date(Date.now() - days * 86_400_000).toISOString()));
      }
      case "GET /reviews": {
        if (p.kind !== "owner") return problem(403, "Solo un dueño revisa respuestas");
        return json(store.reviews().map((m) => ({ id: m.id, from: m.sender, scope: m.scope, question: m.question, context: m.context, answer: m.answer, answered: m.answered_at })));
      }
      case "POST /reviews/:id": {
        if (p.kind !== "owner") return problem(403, "Solo un dueño revisa respuestas");
        const b = await body(req);
        if (b instanceof Response) return b;
        const a = b as Json;
        if (a.decision !== "approve" && a.decision !== "reject") return problem(422, "decision tiene que ser approve o reject");
        const m = store.review(mid, p.name, a.decision === "approve", typeof a.note === "string" ? a.note : undefined);
        if (!m) return problem(409, "Esa respuesta no está esperando revisión");
        log("review", { id: m.id, by: p.name, status: m.status });
        return json({ id: m.id, status: m.status });
      }
      default: return problem(404, "No existe");
    }
  }
  return { handle };
}

if (import.meta.main) {
  const store = new Store(process.env.A2A_DB ?? "data/a2a.db");
  const relay = createRelay(store, { trustProxy: process.env.A2A_TRUST_PROXY === "1" });
  // A2A_HOST=127.0.0.1 sin Docker: que solo el proxy HTTPS de la misma máquina llegue al relé.
  const server = Bun.serve({ hostname: process.env.A2A_HOST ?? "0.0.0.0", port: Number(process.env.PORT ?? 8080), idleTimeout: 120, fetch: (req, srv) => relay.handle(req, srv) });
  setInterval(() => { const n = store.purge(); if (n) log("purge", { n }); }, 3600_000);
  log("listen", { host: server.hostname, port: server.port });
}
