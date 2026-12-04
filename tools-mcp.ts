// tools-mcp.ts — servidor MCP (stdio) que el courier le da al agente que contesta a2a, en lugar de la consola.
// Habilitar Bash aunque sea para un solo comando deja pasar los comandos «de solo lectura» que Claude Code
// aprueba solo (git log, ls, cat…), y eso saltearía las exclusiones de un invitado. Acá cada llamada pasa
// por a2a-git, con el modo y la carpeta que fija el courier por pregunta:
//   bun tools-mcp.ts --conf <archivo>/git.conf
// Herramientas: git (dueño: log/show/diff/…; invitado: solo log) y, solo para dueños, glab de solo lectura
// con el token del llavero que nombra «glab_keychain» (línea «glab <tema> <servicio>» de a2a.conf).
import { realpathSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

const confIdx = process.argv.indexOf("--conf");
const conf = confIdx > 0 ? process.argv[confIdx + 1] : undefined;
if (!conf) {
  console.error("tools-mcp: falta --conf");
  process.exit(2);
}
const confText = readFileSync(conf, "utf8");
const field = (k: string) => confText.match(new RegExp(`^${k}[ \\t]+(.+)$`, "m"))?.[1]?.trim();
const mode = field("mode") === "owner" ? "owner" : "guest";
const root = realpathSync(field("root") ?? "/nonexistent");
const glabKeychain = field("glab_keychain"); // servicio del llavero con el token de GitLab del tema
const A2A_GIT = join(dirname(realpathSync(import.meta.path)), "a2a-git");
const MAX_OUT = 60_000;

const GLAB_OK: string[][] = [["mr", "list"], ["mr", "view"], ["mr", "diff"], ["issue", "list"], ["issue", "view"]];

type Tool = { name: string; description: string; inputSchema: Record<string, unknown> };
const tools: Tool[] = [
  {
    name: "git",
    description:
      mode === "owner"
        ? "git de solo lectura sobre un repo de esta carpeta. args: subcomando y opciones, por ejemplo [\"log\",\"--oneline\",\"-20\"] o [\"show\",\"--stat\",\"HEAD\"]. Subcomandos: log, show, diff, blame, shortlog, status, ls-files, branch (listar), remote -v, describe, rev-parse, rev-list."
        : "Historial de git de un repo de esta carpeta: solo hash, fecha y título; 50 commits por defecto, hasta 300 con -n. args: [\"log\", opciones…]. Opciones: -n N, --since=, --until=, --grep=, -i, --all, --stat, --name-only, --name-status, --follow, --no-merges, --first-parent, --reverse, \"--\" y rutas.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Raíz del repo, relativa a la carpeta del tema (por ejemplo code/<nombre>)" },
        args: { type: "array", items: { type: "string" } },
      },
      required: ["repo", "args"],
    },
  },
];
if (mode === "owner")
  tools.push({
    name: "glab",
    description:
      "GitLab de solo lectura: args empieza con [\"mr\",\"list\"], [\"mr\",\"view\"], [\"mr\",\"diff\"], [\"issue\",\"list\"] o [\"issue\",\"view\"]. Pasá repo (la raíz del repo local) para que glab use su remoto y su cuenta, o -R <grupo>/<repo> en args.",
    inputSchema: {
      type: "object",
      properties: {
        args: { type: "array", items: { type: "string" } },
        repo: { type: "string", description: "Opcional: raíz del repo, relativa a la carpeta del tema" },
      },
      required: ["args"],
    },
  });

function repoDir(repo: string): string {
  const p = realpathSync(isAbsolute(repo) ? repo : resolve(root, repo));
  if (p !== root && !p.startsWith(root + "/")) throw new Error(`fuera de la carpeta del tema: ${repo}`);
  return p;
}

function run(cmd: string[], cwd: string, extraEnv: Record<string, string> = {}): { text: string; ok: boolean } {
  const r = Bun.spawnSync(cmd, {
    cwd,
    stdin: "ignore",
    env: { ...process.env, GIT_PAGER: "cat", PAGER: "cat", NO_COLOR: "1", GLAB_NO_PROMPT: "1", ...extraEnv },
    timeout: 120_000,
  });
  let text = r.stdout.toString() + (r.stderr.length ? `\n${r.stderr.toString()}` : "");
  if (text.length > MAX_OUT) text = `${text.slice(0, MAX_OUT)}\n[… recortado a ${MAX_OUT} caracteres]`;
  return { text: text.trim() || "(sin salida)", ok: r.exitCode === 0 };
}

function strings(v: unknown): string[] {
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new Error("args tiene que ser una lista de textos");
  return v as string[];
}

function call(name: string, a: Record<string, unknown>): { text: string; ok: boolean } {
  if (name === "git") {
    if (typeof a.repo !== "string") throw new Error("falta repo");
    const args = strings(a.args);
    if (args.length === 0) throw new Error("falta el subcomando");
    return run([A2A_GIT, "--conf", conf as string, a.repo, ...args], root);
  }
  if (name === "glab" && mode === "owner") {
    const args = strings(a.args);
    if (!GLAB_OK.some(([x, y]) => args[0] === x && args[1] === y))
      throw new Error("solo mr list|view|diff e issue list|view");
    if (args.some((x) => x === "--web" || x === "-w")) throw new Error("--web no está habilitado");
    const cwd = typeof a.repo === "string" ? repoDir(a.repo) : root;
    // Como la función glab del shell: con el token del tema o nada, para no operar con otra cuenta.
    if (!glabKeychain) throw new Error("glab no está configurado para este tema");
    const t = Bun.spawnSync(["security", "find-generic-password", "-s", glabKeychain, "-w"], { stdin: "ignore" });
    const token = t.stdout.toString().trim();
    if (t.exitCode !== 0 || !token) throw new Error("no se encontró el token de GitLab del tema en el llavero");
    return run(["glab", ...args], cwd, { GITLAB_TOKEN: token });
  }
  throw new Error(`herramienta desconocida: ${name}`);
}

type Req = { jsonrpc: "2.0"; id?: number | string; method: string; params?: Record<string, unknown> };
const send = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);

function handle(req: Req) {
  if (req.id === undefined) return; // notificación
  const ok = (result: unknown) => send({ jsonrpc: "2.0", id: req.id, result });
  switch (req.method) {
    case "initialize":
      return ok({
        protocolVersion: (req.params?.protocolVersion as string) ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "a2a-tools", version: "1.0.0" },
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools });
    case "tools/call": {
      const name = String(req.params?.name ?? "");
      try {
        const r = call(name, (req.params?.arguments as Record<string, unknown>) ?? {});
        return ok({ content: [{ type: "text", text: r.text }], isError: !r.ok });
      } catch (e) {
        return ok({ content: [{ type: "text", text: (e as Error).message }], isError: true });
      }
    }
    default:
      return send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `método desconocido: ${req.method}` } });
  }
}

let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line) as Req);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON inválido" } });
    }
  }
}
