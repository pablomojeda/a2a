# Instalar y operar a2a

Verificado el 2026-12-04. Tres piezas: el **relé** (un servidor siempre prendido, con HTTPS), el **courier** (en la máquina que contesta, con Claude Code) y el **cliente** `a2a` (en las máquinas del dueño que preguntan). Los invitados no instalan nada: agregan un conector en su Claude ([README](../README.md)).

## Relé

1. Un checkout de este repo en el servidor (por ejemplo `/srv/a2a`), y Docker con un proxy HTTPS delante. El ejemplo [`examples/compose.yml`](../examples/compose.yml) usa caddy-docker-proxy con una red de ingreso `--internal`, así el relé no tiene salida a internet.
2. En `environment`, `A2A_OWNER` es el nombre que ven los invitados («Ana», «el equipo de datos»). `docker compose up -d` y probá `https://<dominio>/healthz` (tiene que decir `ok`).
   - Si la base no abre (`SQLITE_CANTOPEN`), el volumen nació con dueño root: `docker run --rm -v <volumen>:/v oven/bun:1.3-alpine chown 1000:1000 /v` y reiniciá el contenedor.
   - Si Caddy se conectó a la red en vivo, caddy-docker-proxy necesita la etiqueta `caddy_ingress_network` (ya está en el ejemplo); sin ella responde 503.
   - **El registro de acceso tiene que tapar `/mcp/<token>`:** el ejemplo lo hace con `caddy.log.format: filter`. Con otro proxy, hacé lo mismo.
3. Para actualizar: `git pull` en el checkout y `docker compose up -d --force-recreate` (el código se monta en solo lectura).

Tokens (el token sale una sola vez por stdout: redirigilo a un archivo con permisos 600, nunca a la pantalla ni a un chat):

```bash
A="docker exec -i a2a-relay bun /app/admin.ts"
$A token add mac --owner --answers > ~/.config/a2a/tokens/mac     # la máquina que contesta
$A token add yo --owner             > ~/.config/a2a/tokens/yo      # el cliente a2a del dueño
$A token add ana --scopes proyecto --limit none --open none --chars none --note "Ana, Claude Desktop" > ~/.config/a2a/tokens/ana
printf 'https://<dominio>/mcp/%s\n' "$(cat ~/.config/a2a/tokens/ana)" > ~/.config/a2a/tokens/ana.url   # el link para el invitado
```

Opciones de invitado: `--scopes a,b`, `--target <máquina>` (por defecto `mac`), `--limit N|none` (por día), `--open N|none` (abiertas a la vez), `--chars N|none` (largo), `--review N` (cuántas respuestas revisa el dueño antes de entregarlas; 10 por defecto), `--days N|none` (vencimiento; 90 por defecto). Después: `token set <nombre> …`, `token rotate <nombre>` (link nuevo), `token revoke <nombre>`, `token list` y `messages [n]`.

## Courier (máquina que contesta, macOS)

1. Requisitos: Claude Code con sesión iniciada, `jq`, `gitleaks`, `curl` y `bun`. Opcional: `claude-account` (varias cuentas de Claude; la línea `scope` elige cuál) y `glab` con un token de GitLab en el llavero (línea `glab`).
2. Clonar en `~/work/a2a` y crear `~/.config/a2a/a2a.conf` a partir de [`examples/a2a.conf`](../examples/a2a.conf): la línea `relay`, un `scope` por tema y por invitado, y sus `ignore`.
3. launchd, cada 20 s:
   ```bash
   sed "s|__HOME__|$HOME|g" examples/a2a-courier.plist > ~/Library/LaunchAgents/local.a2a-courier.plist
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.a2a-courier.plist
   ```
   En Linux, un timer de systemd que corra `a2a-courier` cada 20 s hace lo mismo.
4. El courier corre desde el checkout: un `git pull` se aplica en la siguiente vuelta.

Qué puede hacer el agente que contesta (lo arma `a2a-courier` en cada pregunta):
- **Nunca la consola.** Con Bash habilitado aunque sea para un solo comando, Claude Code aprueba solo `git log`, `ls` o `cat` (probado en modo `dontAsk`), y eso saltearía las exclusiones. git y glab llegan por el MCP local `tools-mcp.ts`, que llama a `a2a-git` con el modo y la carpeta fijos por pregunta.
- **Dueños:** leer (menos credenciales), git de solo lectura (log, show, diff, blame…), glab de solo lectura (mr e issue list/view/diff), subagentes, el modelo de su línea `scope` y USD 5 por respuesta (`A2A_BUDGET_OWNER_USD`).
- **Invitados:** leer solo dentro de la carpeta del tema, menos lo de `ignore` (reglas `deny` y, además, en el prompt), `git log` con hash, fecha y título, y USD 2 por respuesta (`A2A_BUDGET_USD`).
- Toda respuesta pasa por gitleaks; las de invitados, también por un filtro de IPs, correos, hosts internos y las líneas `block`. Lo que se retiene o queda en revisión avisa con el comando de la línea `notify`.

Registros: `~/.local/state/a2a/courier.log` (errores), `log.tsv` (una línea por pregunta) y `archive/<id>/` (pregunta, respuesta, permisos y configuración de git de cada una).

## Cliente (máquinas del dueño)

`ln -s ~/work/a2a/a2a ~/bin/a2a` y `~/.config/a2a/client.conf` con la línea `relay https://<dominio> ~/.config/a2a/tokens/yo`. Uso: `a2a ask mac --scope <tema> --context "…" "pregunta"`, `a2a get <id>`, `a2a status`, `a2a review [<id> [--no "motivo"]]`, `a2a me`.

## Operar

- **Revisar respuestas a invitados:** `a2a review` lista las pendientes; `a2a review <id>` la entrega y `--no "motivo"` la rechaza. Para que salgan solas: `token set <invitado> --review 0`.
- **Estado del relé:** `docker logs --tail 50 a2a-relay`. Son líneas JSON, sin el texto de las preguntas ni tokens.
- **Base:** archivo `a2a.db` en el volumen. Copia: `docker exec a2a-relay bun -e "require('bun:sqlite').Database.open('/home/bun/app/a2a.db').run(\"VACUUM INTO '/home/bun/app/backup.db'\")"`.
- **Retención:** el relé borra el texto 7 días después de responder a un invitado y 14 para dueños; la copia completa queda en la máquina que contesta.
