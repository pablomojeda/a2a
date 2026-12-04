import { beforeEach, describe, expect, test } from "bun:test";
import { Store } from "../store.ts";
import { createRelay } from "../server.ts";

let store: Store;
let relay: ReturnType<typeof createRelay>;
let mac: string, laptop: string, ana: string, otro: string;

// Tests read loosely typed JSON from the relay's responses.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
const call = (token: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  relay.handle(new Request(`http://relay${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }));
const ask = (t: string, b: Record<string, unknown>) => call(t, "POST", "/v1/messages", b);
const claim = () => call(mac, "POST", "/v1/inbox/claim");
const answer = (id: string, status = "ok", text = "respuesta") => call(mac, "POST", `/v1/inbox/${id}/answer`, { status, answer: text, account: "proyecto" });
const mcp = (t: string, method: string, params: unknown = {}, id: number | null = 1) =>
  call(t, "POST", "/mcp", { jsonrpc: "2.0", ...(id !== null ? { id } : {}), method, params });

beforeEach(() => {
  store = new Store(":memory:");
  relay = createRelay(store, { mcpWait: 0 });
  mac = store.addPrincipal({ name: "mac", kind: "owner", can_answer: true });
  laptop = store.addPrincipal({ name: "laptop", kind: "owner" });
  ana = store.addPrincipal({ name: "ana", kind: "guest", scopes: ["precios"], target: "mac", daily_limit: 3, max_pending: 2, max_chars: 4000, review_left: 1 });
  otro = store.addPrincipal({ name: "otro", kind: "guest", scopes: ["precios", "proyecto"], daily_limit: 20, max_pending: 2, max_chars: 4000 });
});

describe("auth", () => {
  test("sin token, token desconocido o con otro formato: 401", async () => {
    expect((await call(null, "GET", "/v1/me")).status).toBe(401);
    expect((await call("a2a_nope", "GET", "/v1/me")).status).toBe(401);
    expect((await call("xyz", "GET", "/mcp")).status).toBe(401);
  });
  test("healthz no pide token; lo demás que no existe da 404", async () => {
    expect((await call(null, "GET", "/healthz")).status).toBe(200);
    expect((await call(null, "GET", "/")).status).toBe(404);
  });
  test("revocado y vencido: 401; rotar da un token nuevo y el viejo deja de servir", async () => {
    store.revoke("otro");
    expect((await call(otro, "GET", "/v1/me")).status).toBe(401);
    const nuevo = store.rotate("otro")!;
    expect((await call(nuevo, "GET", "/v1/me")).status).toBe(200);
    expect((await call(otro, "GET", "/v1/me")).status).toBe(401);
    store.update("otro", { expires: "2000-01-01T00:00:00Z" });
    expect((await call(nuevo, "GET", "/v1/me")).status).toBe(401);
  });
  test("20 fallos desde la misma IP: 429 aunque después venga un token bueno", async () => {
    const r = createRelay(store, { trustProxy: true });
    const req = (t: string) => r.handle(new Request("http://relay/v1/me", { headers: { authorization: `Bearer ${t}`, "x-forwarded-for": "1.2.3.4" } }));
    for (let i = 0; i < 20; i++) await req("a2a_mal");
    expect((await req(ana)).status).toBe(429);
  });
  test("el error es problem+json sin detalles internos", async () => {
    const res = await call(null, "GET", "/v1/me");
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    expect(await res.json() as J).toEqual({ type: "about:blank", title: "Token inválido, revocado o vencido", status: 401 });
  });
});

describe("invitado", () => {
  test("con un solo tema no hace falta elegirlo; el destino lo pone el token, no el pedido", async () => {
    const res = await ask(ana, { question: "¿cómo?", to: "laptop" });
    expect(res.status).toBe(201);
    const m = await res.json() as J;
    expect(m.scope).toBe("precios");
    expect(m.to).toBe("mac");
  });
  test("tema fuera de su token: rechazado; con varios temas tiene que elegir", async () => {
    expect((await ask(ana, { question: "q", scope: "proyecto" })).status).toBe(422);
    const r = await ask(otro, { question: "q" });
    expect(r.status).toBe(422);
    expect((await r.json() as J).detail).toContain("elegí un tema");
  });
  test("pregunta o contexto largos: rechazados", async () => {
    expect((await ask(ana, { question: "x".repeat(4001) })).status).toBe(422);
    expect((await ask(ana, { question: "q", context: "x".repeat(4001) })).status).toBe(422);
    expect((await ask(ana, { question: "x".repeat(4000) })).status).toBe(201);
  });
  test("pregunta vacía o con tipos raros: rechazada", async () => {
    expect((await ask(ana, { question: "   " })).status).toBe(422);
    expect((await ask(ana, { question: 5 })).status).toBe(422);
    expect((await call(ana, "POST", "/v1/messages", [1])).status).toBe(422);
  });
  test("tope de abiertas y tope diario", async () => {
    expect((await ask(ana, { question: "1" })).status).toBe(201);
    expect((await ask(ana, { question: "2" })).status).toBe(201);
    const r3 = await ask(ana, { question: "3" });
    expect((await r3.json() as J).detail).toContain("sin terminar");
    for (const m of [await (await claim()).json() as J, await (await claim()).json() as J]) await answer(m.id, "error");
    expect((await ask(ana, { question: "3" })).status).toBe(201);
    const r4 = await ask(ana, { question: "4" });
    expect((await r4.json() as J).detail).toContain("límite de 3");
  });
  test("no ve preguntas ajenas, no contesta, no revisa", async () => {
    const m = await (await ask(laptop, { question: "q", scope: "proyecto", to: "mac" })).json() as J;
    expect((await call(ana, "GET", `/v1/messages/${m.id}`)).status).toBe(404);
    expect((await call(ana, "POST", "/v1/inbox/claim")).status).toBe(403);
    expect((await call(ana, "GET", "/v1/reviews")).status).toBe(403);
    expect((await call(ana, "POST", `/v1/reviews/${m.id}`, { decision: "approve" })).status).toBe(403);
  });
  test("invitado sin topes (como Ana con proyecto): muchas preguntas, abiertas y largas", async () => {
    const libre = store.addPrincipal({ name: "libre", kind: "guest", scopes: ["proyecto"], daily_limit: null, max_pending: null, max_chars: null });
    for (let i = 0; i < 25; i++) expect((await ask(libre, { question: `q${i}` })).status).toBe(201);
    expect((await ask(libre, { question: "x".repeat(50_000), context: "y".repeat(150_000) })).status).toBe(201);
    expect((await ask(libre, { question: "x".repeat(100_001) })).status).toBe(422);
  });
  test("me: temas, uso del día y revisión", async () => {
    await ask(ana, { question: "q" });
    const me = await (await call(ana, "GET", "/v1/me")).json() as J;
    expect(me).toMatchObject({ kind: "guest", scopes: ["precios"], used_today: 1, open: 1, daily_limit: 3 });
    expect(me.review).toContain("próximas 1");
  });
});

describe("dueño", () => {
  test("sin topes de cantidad y con contexto largo", async () => {
    for (let i = 0; i < 30; i++) expect((await ask(laptop, { question: `q${i}`, scope: "proyecto", to: "mac" })).status).toBe(201);
    expect((await ask(laptop, { question: "q", context: "x".repeat(150_000), scope: "proyecto", to: "mac" })).status).toBe(201);
  });
  test("tiene que decir a quién y de qué tema", async () => {
    expect((await ask(laptop, { question: "q", scope: "proyecto" })).status).toBe(422);
    expect((await ask(laptop, { question: "q", to: "mac" })).status).toBe(422);
    expect((await ask(laptop, { question: "q", to: "Mac;rm", scope: "proyecto" })).status).toBe(422);
  });
  test("un dueño que no contesta no puede tomar preguntas", async () => {
    expect((await call(laptop, "POST", "/v1/inbox/claim")).status).toBe(403);
  });
});

describe("courier y revisión", () => {
  test("ciclo completo: la respuesta aparece solo cuando es final", async () => {
    const m = await (await ask(laptop, { question: "q", context: "ctx", scope: "proyecto", to: "mac" })).json() as J;
    expect(m.answer).toBeUndefined();
    const c = await (await claim()).json() as J;
    expect(c).toMatchObject({ id: m.id, from: "laptop", from_kind: "owner", scope: "proyecto", question: "q", context: "ctx" });
    expect((await claim()).status).toBe(204);
    expect((await (await answer(m.id)).json() as J).status).toBe("ok");
    const v = await (await call(laptop, "GET", `/v1/messages/${m.id}`)).json() as J;
    expect(v).toMatchObject({ status: "ok", answer: "respuesta", account: "proyecto" });
  });
  test("solo la máquina destino contesta, y solo lo que tomó", async () => {
    const otraMaquina = store.addPrincipal({ name: "servidor", kind: "owner", can_answer: true });
    const m = await (await ask(laptop, { question: "q", scope: "proyecto", to: "mac" })).json() as J;
    expect((await call(otraMaquina, "POST", "/v1/inbox/claim")).status).toBe(204);
    expect((await answer(m.id)).status).toBe(409); // todavía no la tomó
    await claim();
    expect((await call(otraMaquina, "POST", `/v1/inbox/${m.id}/answer`, { status: "ok", answer: "x" })).status).toBe(409);
    expect((await call(mac, "POST", `/v1/inbox/${m.id}/answer`, { status: "maybe", answer: "x" })).status).toBe(422);
  });
  test("invitado con revisión: queda retenida hasta el OK, y después ya no", async () => {
    const m = await (await ask(ana, { question: "q" })).json() as J;
    await claim();
    expect((await (await answer(m.id)).json() as J).status).toBe("review");
    const v = await (await call(ana, "GET", `/v1/messages/${m.id}`)).json() as J;
    expect(v.answer).toBeUndefined();
    expect(v.account).toBeUndefined();
    const revs = await (await call(laptop, "GET", "/v1/reviews")).json() as J;
    expect(revs.map((r: { id: string }) => r.id)).toEqual([m.id]);
    expect((await (await call(laptop, "POST", `/v1/reviews/${m.id}`, { decision: "approve" })).json() as J).status).toBe("ok");
    expect((await call(laptop, "POST", `/v1/reviews/${m.id}`, { decision: "approve" })).status).toBe(409);
    expect((await (await call(ana, "GET", `/v1/messages/${m.id}`)).json() as J).answer).toBe("respuesta");
    const m2 = await (await ask(ana, { question: "q2" })).json() as J;
    await claim();
    expect((await (await answer(m2.id)).json() as J).status).toBe("ok");
  });
  test("rechazar deja una nota y no descuenta revisiones", async () => {
    const m = await (await ask(ana, { question: "q" })).json() as J;
    await claim(); await answer(m.id);
    await call(laptop, "POST", `/v1/reviews/${m.id}`, { decision: "reject", note: "muy detallada" });
    const v = await (await call(ana, "GET", `/v1/messages/${m.id}`)).json() as J;
    expect(v).toMatchObject({ status: "refused", answer: "La respuesta no se aprobó. Nota: muy detallada" });
    expect(store.principal("ana")!.review_left).toBe(1);
  });
  test("retenida por el courier (held) no pasa por revisión", async () => {
    const m = await (await ask(ana, { question: "q" })).json() as J;
    await claim();
    expect((await (await answer(m.id, "held", "retenida")).json() as J).status).toBe("held");
  });
  test("tomada hace mucho: se marca como interrumpida en el próximo claim", async () => {
    const m = await (await ask(laptop, { question: "q", scope: "proyecto", to: "mac" })).json() as J;
    await claim();
    store.db.run(`UPDATE messages SET claimed_at = '2000-01-01T00:00:00Z' WHERE id = ?`, [m.id]);
    expect((await claim()).status).toBe(204);
    expect(store.get(m.id)!.status).toBe("error");
  });
  test("purge borra el texto de lo terminado y deja los datos de control", async () => {
    const m = await (await ask(ana, { question: "secreto de negocio" })).json() as J;
    await claim(); await answer(m.id, "error");
    store.db.run(`UPDATE messages SET answered_at = '2000-01-01T00:00:00Z' WHERE id = ?`, [m.id]);
    expect(store.purge()).toBe(1);
    const row = store.get(m.id)!;
    expect(row.question).toBeNull();
    expect(row.status).toBe("error");
  });
});

describe("MCP", () => {
  test("initialize negocia la versión y trae instrucciones", async () => {
    const r = await (await mcp(ana, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json() as J;
    expect(r.result.protocolVersion).toBe("2025-06-18");
    expect(r.result.instructions).toContain("ask");
    const r2 = await (await mcp(ana, "initialize", { protocolVersion: "1999-01-01" })).json() as J;
    expect(r2.result.protocolVersion).toBe("2025-11-25");
  });
  test("notificaciones: 202 sin cuerpo; GET: 405", async () => {
    expect((await mcp(ana, "notifications/initialized", {}, null)).status).toBe(202);
    expect((await call(ana, "GET", "/mcp")).status).toBe(405);
  });
  test("tools/list: el invitado no ve 'to'", async () => {
    const g = await (await mcp(ana, "tools/list")).json() as J;
    const askTool = g.result.tools.find((t: { name: string }) => t.name === "ask");
    expect(Object.keys(askTool.inputSchema.properties)).not.toContain("to");
    const o = await (await mcp(laptop, "tools/list")).json() as J;
    expect(Object.keys(o.result.tools[0].inputSchema.properties)).toContain("to");
  });
  test("ask sin respuesta todavía devuelve el id; get_answer la trae", async () => {
    const r = await (await mcp(ana, "tools/call", { name: "ask", arguments: { question: "¿cómo?", context: "armo X" } })).json() as J;
    const id = /id (\S+):/.exec(r.result.content[0].text)![1]!;
    const c = await (await claim()).json() as J;
    expect(c.context).toBe("armo X");
    await answer(id);
    await call(laptop, "POST", `/v1/reviews/${id}`, { decision: "approve" });
    const g = await (await mcp(ana, "tools/call", { name: "get_answer", arguments: { id } })).json() as J;
    expect(g.result).toEqual({ content: [{ type: "text", text: "respuesta" }] });
  });
  test("ask del dueño por MCP va a la mac por defecto", async () => {
    await mcp(laptop, "tools/call", { name: "ask", arguments: { question: "q", scope: "proyecto" } });
    expect((await (await claim()).json() as J).from).toBe("laptop");
  });
  test("token en la ruta (/mcp/<token>), para Claude Desktop: mismo MCP; malo o en otra ruta, no", async () => {
    const r = await call(null, "POST", `/mcp/${ana}`, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(r.status).toBe(200);
    expect(((await r.json()) as J).result.tools.map((t: J) => t.name)).toContain("ask");
    expect((await call(null, "POST", "/mcp/a2a_falso", { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    expect((await call(null, "GET", `/v1/me/${ana}`)).status).toBe(401);
    expect((await call(null, "POST", `/mcp/${ana}/x`, {})).status).toBe(404);
  });
  test("errores de herramienta: isError; get_answer ajeno no se ve; método desconocido", async () => {
    const big = await (await mcp(ana, "tools/call", { name: "ask", arguments: { question: "x".repeat(5000) } })).json() as J;
    expect(big.result.isError).toBe(true);
    const m = await (await ask(laptop, { question: "q", scope: "proyecto", to: "mac" })).json() as J;
    const g = await (await mcp(ana, "tools/call", { name: "get_answer", arguments: { id: m.id } })).json() as J;
    expect(g.result.isError).toBe(true);
    expect((await (await mcp(ana, "nope")).json() as J).error.code).toBe(-32601);
    expect((await (await mcp(ana, "tools/call", { name: "rm" })).json() as J).error.code).toBe(-32602);
  });
});

describe("auditoría", () => {
  const done = async (t: string, b: Record<string, unknown>) => {
    const m = await (await ask(t, b)).json() as J;
    await claim(); await answer(m.id);
    return m.id as string;
  };
  test("quien preguntó califica su respuesta, por API o por MCP; nadie más", async () => {
    const id = await done(laptop, { to: "mac", scope: "proyecto", question: "¿cómo?" });
    expect((await call(laptop, "POST", `/v1/messages/${id}/rating`, { rating: 4, comment: "faltó un ejemplo" })).status).toBe(200);
    expect(store.get(id)!.rating).toBe(4);
    expect(store.get(id)!.rating_note).toBe("faltó un ejemplo");
    expect((await call(otro, "POST", `/v1/messages/${id}/rating`, { rating: 1 })).status).toBe(404);
    expect((await call(laptop, "POST", `/v1/messages/${id}/rating`, { rating: 6 })).status).toBe(422);
    expect((await call(laptop, "POST", `/v1/messages/${id}/rating`, { rating: 2.5 })).status).toBe(422);
    const tools = (await (await mcp(otro, "tools/list")).json() as J).result.tools.map((t: J) => t.name);
    expect(tools).toContain("rate_answer");
    const gid = await done(otro, { scope: "proyecto", question: "¿y?" });
    const r = await (await mcp(otro, "tools/call", { name: "rate_answer", arguments: { id: gid, rating: 2, comment: "  no era eso  " } })).json() as J;
    expect(r.result.isError).toBeUndefined();
    expect(store.get(gid)!.rating_note).toBe("no era eso");
    const bad = await (await mcp(ana, "tools/call", { name: "rate_answer", arguments: { id: gid, rating: 5 } })).json() as J;
    expect(bad.result.isError).toBe(true);
    expect(store.get(gid)!.rating).toBe(2);
  });
  test("no se califica lo que todavía no tiene respuesta", async () => {
    const m = await (await ask(laptop, { to: "mac", scope: "proyecto", question: "¿espera?" })).json() as J;
    expect((await call(laptop, "POST", `/v1/messages/${m.id}/rating`, { rating: 3 })).status).toBe(422);
  });
  test("la revisión guarda quién, cuándo y el motivo", async () => {
    const m = await (await ask(ana, { scope: "precios", question: "¿precio?" })).json() as J;
    await claim(); await answer(m.id);
    await call(laptop, "POST", `/v1/reviews/${m.id}`, { decision: "reject", note: "nombra un cliente" });
    const g = store.get(m.id)!;
    expect([g.status, g.reviewed_by, g.review_note]).toEqual(["refused", "laptop", "nombra un cliente"]);
    expect(g.reviewed_at).toBeTruthy();
  });
  test("solo un dueño audita, y la auditoría no trae el texto", async () => {
    const id = await done(otro, { scope: "proyecto", question: "secreto de la pregunta" });
    expect((await call(otro, "GET", "/v1/audit")).status).toBe(403);
    const rows = await (await call(laptop, "GET", "/v1/audit?days=7")).json() as J;
    const row = rows.find((r: J) => r.id === id);
    expect(row.sender).toBe("otro");
    expect(row.q_chars).toBe("secreto de la pregunta".length);
    expect(JSON.stringify(rows)).not.toContain("secreto de la pregunta");
    expect(JSON.stringify(rows)).not.toContain("respuesta");
  });
  test("una base de la versión anterior gana las columnas nuevas", () => {
    const { Database } = require("bun:sqlite");
    const path = `${require("node:os").tmpdir()}/a2a-old-${process.pid}.db`;
    const old = new Database(path, { create: true });
    old.run(`CREATE TABLE messages (id TEXT PRIMARY KEY, sender TEXT, sender_kind TEXT, target TEXT, kind TEXT, scope TEXT, question TEXT, context TEXT,
             asker_dir TEXT, status TEXT, answer TEXT, account TEXT, answered_by TEXT, ip TEXT, created TEXT, claimed_at TEXT, answered_at TEXT, reviewed_by TEXT, purged TEXT)`);
    old.close();
    const s = new Store(path);
    const cols = s.db.query(`PRAGMA table_info(messages)`).all().map((c: J) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["reviewed_at", "review_note", "rating", "rating_note", "rated_at"]));
    s.db.close(); require("node:fs").rmSync(path, { force: true });
  });
});
