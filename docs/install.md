# Instalar y operar a2a

Verificado el 2026-12-04: todo en macOS; en Linux, las pruebas del courier y la sintaxis de las unidades de systemd. Tres piezas:
- **El relé:** un servidor siempre prendido, con HTTPS.
- **El courier:** corre en la máquina que contesta, con Claude Code.
- **El cliente `a2a`:** va en las máquinas del dueño que preguntan.

Los invitados no instalan nada: agregan un conector en su Claude (ver el [README](../README.md)).

Orden sugerido:
1. Probar todo en local, sin dominio (10 minutos).
2. Montar el relé en un servidor.
3. Crear los tokens.
4. Instalar el courier.
5. Instalar el cliente.
6. Probar de punta a punta.

Requisitos de la máquina que contesta:
- Claude Code reciente, con la opción `--restricted`, y la sesión iniciada;
- `bun`, `jq`, `curl`, `git` y `gitleaks`.

## 1. Probar en local (sin dominio ni Docker)

Todo en tu máquina, con el relé en `127.0.0.1`. Sirve para ver cómo funciona antes de montar el servidor.

```bash
git clone https://github.com/pablomojeda/a2a ~/work/a2a && cd ~/work/a2a
mkdir -p ~/.config/a2a/tokens ~/.local/state && chmod 700 ~/.config/a2a ~/.config/a2a/tokens
export A2A_DB=~/.local/state/a2a-relay-local.db

# El relé, en otra terminal (Ctrl-C para pararlo):
#   cd ~/work/a2a && A2A_DB=~/.local/state/a2a-relay-local.db A2A_HOST=127.0.0.1 PORT=8787 bun relay/server.ts
curl http://127.0.0.1:8787/healthz          # tiene que decir ok

# Tokens: el de la máquina que contesta, el tuyo y uno de invitado (salen una sola vez, directo a un archivo)
bun relay/admin.ts token add mac --owner --answers > ~/.config/a2a/tokens/mac
bun relay/admin.ts token add yo  --owner           > ~/.config/a2a/tokens/yo
bun relay/admin.ts token add ana --scopes proyecto --review 0 > ~/.config/a2a/tokens/ana

# Configuración: el tema «proyecto» es una carpeta tuya (acá, este mismo repo); el invitado no lee relay/
cat > ~/.config/a2a/a2a.conf <<'EOF'
relay   http://127.0.0.1:8787  ~/.config/a2a/tokens/mac
scope   *    proyecto  personal  ~/work/a2a
scope   ana  proyecto  personal  ~/work/a2a
ignore  ana  proyecto  relay
EOF
echo 'relay http://127.0.0.1:8787 ~/.config/a2a/tokens/yo' > ~/.config/a2a/client.conf

# Preguntar como dueño, contestar con una vuelta del courier y leer la respuesta
id=$(./a2a ask mac --scope proyecto --no-wait --context "Pruebo a2a" "¿Qué hace a2a-git?")
./a2a-courier
./a2a get "$id"
```

Tiene que volver `[a2a … · ok · respondió mac …]` con una explicación y una línea «Fuentes:».

Para ver el lado del invitado, preguntá por MCP con el link `http://127.0.0.1:8787/mcp/<token de ana>`. También podés agregar ese link como conector en Claude Code (`claude mcp add --transport http a2a-prueba <link>`). Si preguntás por algo de `relay/`, la respuesta dice que esa carpeta no está habilitada.

Al terminar:
1. Pará el relé.
2. Borrá la base `~/.local/state/a2a-relay-local.db`.
3. Antes de seguir, reescribí `a2a.conf` y `client.conf` con el dominio real.

## 2. Relé

Necesitás un servidor con un dominio que apunte a él (por ejemplo `a2a.tudominio.dev`). Elegí una de las dos formas.

**El registro de acceso tiene que tapar `/mcp/<token>`:** ese link lleva la clave en la ruta. Los dos ejemplos lo hacen; con otro proxy, hacé lo mismo.

### A. Con Docker y caddy-docker-proxy

Sirve si ya usás [caddy-docker-proxy](https://github.com/lucaslorentz/caddy-docker-proxy).

1. Un checkout de este repo en el servidor (por ejemplo `/srv/a2a`) y [`examples/compose.yml`](../examples/compose.yml), con tu dominio. Usa una red de ingreso `--internal`, así el relé no tiene salida a internet.
2. En `environment`, `A2A_OWNER` es el nombre que ven los invitados («Ana», «el equipo de datos»).
3. Levantalo con `docker compose up -d` y probá `https://<dominio>/healthz`: tiene que decir `ok`.
   - Si la base no abre (`SQLITE_CANTOPEN`), el volumen nació con dueño root. Corré `docker run --rm -v <volumen>:/v oven/bun:1.3-alpine chown 1000:1000 /v` y reiniciá el contenedor.
   - Si Caddy se conectó a la red en vivo, necesita la etiqueta `caddy_ingress_network`. Ya está en el ejemplo; sin ella responde 503.
4. Para actualizar: `git pull` y `docker compose up -d --force-recreate`. El código se monta en solo lectura.
5. Comando de administración: `A="docker exec -i a2a-relay bun /app/admin.ts"`.

### B. Sin Docker: systemd y Caddy (Linux)

1. Instalá [bun](https://bun.sh) y [Caddy](https://caddyserver.com/docs/install).
2. Seguí los pasos del encabezado de [`examples/a2a-relay.service`](../examples/a2a-relay.service):
   - un usuario `a2a`;
   - `bun` en `/usr/local/bin`;
   - el checkout en `/srv/a2a`;
   - el servicio habilitado.

   El relé escucha solo en `127.0.0.1:8080` (`A2A_HOST`) y guarda la base en `/var/lib/a2a/`.
3. En `A2A_OWNER` va el nombre que ven los invitados.
4. Sumá [`examples/Caddyfile`](../examples/Caddyfile), con tu dominio, al Caddyfile del servidor (`/etc/caddy/Caddyfile`) y corré `sudo systemctl reload caddy`. Caddy saca el certificado solo y tapa el token en el registro.
5. Probá `https://<dominio>/healthz`: tiene que decir `ok`.
6. Para actualizar: `sudo git -C /srv/a2a pull && sudo systemctl restart a2a-relay`.
7. Comando de administración: `A="sudo -u a2a env A2A_DB=/var/lib/a2a/a2a.db /usr/local/bin/bun /srv/a2a/relay/admin.ts"`.

Sin systemd ni Docker, cualquier forma de dejar corriendo `bun relay/server.ts` sirve, detrás de un proxy HTTPS. Las variables son:
- `A2A_DB`: la base;
- `A2A_HOST`: `127.0.0.1` si el proxy está en la misma máquina;
- `PORT`;
- `A2A_TRUST_PROXY=1`: para tomar la IP del encabezado del proxy;
- `A2A_OWNER`.

## 3. Tokens

El token sale una sola vez por stdout. Redirigilo a un archivo con permisos 600, nunca a la pantalla ni a un chat. `$A` es el comando de administración del paso 2.

```bash
$A token add mac --owner --answers > ~/.config/a2a/tokens/mac     # la máquina que contesta
$A token add yo --owner             > ~/.config/a2a/tokens/yo      # el cliente a2a del dueño
$A token add ana --scopes proyecto --limit none --open none --chars none --note "Ana, Claude Desktop" > ~/.config/a2a/tokens/ana
printf 'https://<dominio>/mcp/%s\n' "$(cat ~/.config/a2a/tokens/ana)" > ~/.config/a2a/tokens/ana.url   # el link para el invitado
```

Opciones de invitado:

| Opción | Qué hace |
|---|---|
| `--scopes a,b` | Los temas que puede preguntar. |
| `--target <máquina>` | La máquina que le contesta; por defecto `mac`. |
| `--limit N\|none` | Preguntas por día. |
| `--open N\|none` | Preguntas abiertas a la vez. |
| `--chars N\|none` | Largo máximo de la pregunta. |
| `--review N` | Cuántas respuestas revisa el dueño antes de entregarlas; 10 por defecto. |
| `--days N\|none` | Vencimiento; 90 días por defecto. |

Después:
- `token set <nombre> …`: cambia las opciones;
- `token rotate <nombre>`: genera un link nuevo;
- `token revoke <nombre>`: lo da de baja;
- `token list`: lista los tokens;
- `messages [n]`: muestra las últimas preguntas, sin el texto.

El link del invitado se manda por un canal privado, aparte del mensaje con el link del repo.

## 4. Courier (la máquina que contesta)

1. Cloná el repo en `~/work/a2a`.
2. Creá `~/.config/a2a/a2a.conf` a partir de [`examples/a2a.conf`](../examples/a2a.conf):
   - la línea `relay` con tu dominio y el token `mac`;
   - un `scope` por tema y por invitado;
   - sus `ignore`.
3. Hacé que corra cada 20 s:
   - **macOS (launchd):**
     ```bash
     sed "s|__HOME__|$HOME|g" examples/a2a-courier.plist > ~/Library/LaunchAgents/local.a2a-courier.plist
     launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.a2a-courier.plist
     ```
   - **Linux (timer de usuario de systemd):** seguí el encabezado de [`examples/a2a-courier.service`](../examples/a2a-courier.service), junto con su `.timer`. `loginctl enable-linger` hace que corra sin una sesión abierta.
4. El courier corre desde el checkout: un `git pull` se aplica en la vuelta siguiente.

Opcionales:
- `claude-account`, si usás varias cuentas de Claude: la línea `scope` elige cuál.
- `glab` con un token de GitLab en el llavero de macOS, con la línea `glab`. Solo en macOS.

Qué puede hacer el agente que contesta (lo arma `a2a-courier` en cada pregunta):
- **Nunca la consola.** Si Bash está habilitado aunque sea para un solo comando, Claude Code aprueba solo `git log`, `ls` o `cat` (probado en modo `dontAsk`), y eso saltearía las exclusiones. git y glab llegan por el MCP local `tools-mcp.ts`, que llama a `a2a-git` con el modo y la carpeta fijos por pregunta.
- **Dueños:**
  - leer todo, menos las credenciales;
  - git de solo lectura (log, show, diff, blame…);
  - glab de solo lectura (mr e issue list/view/diff);
  - subagentes;
  - el modelo de su línea `scope`;
  - USD 5 por respuesta (`A2A_BUDGET_OWNER_USD`).
- **Invitados:**
  - leer solo dentro de la carpeta del tema, menos lo de `ignore` (reglas `deny` y, además, en el prompt);
  - `git log` con hash, fecha y título;
  - USD 2 por respuesta (`A2A_BUDGET_USD`).
- **Filtros:** toda respuesta pasa por gitleaks. Las de invitados pasan además por un filtro de IPs, correos, hosts internos y las líneas `block`. Lo que se retiene o queda en revisión se avisa con el comando de la línea `notify`.

Registros, en `~/.local/state/a2a/`:
- `courier.log`: errores; en Linux están en `journalctl --user -u a2a-courier`.
- `log.tsv`: una línea por pregunta.
- `archive/<id>/`: la pregunta, la respuesta, los permisos, la configuración de git, `run.json` (costo, tiempo, turnos, modelo y permisos negados) y `transcript.jsonl.gz` (la conversación entera del agente). No vence: borrala a mano si hace falta.

## 5. Cliente (las máquinas del dueño)

1. `ln -s ~/work/a2a/a2a ~/bin/a2a`.
2. `~/.config/a2a/client.conf`, con la línea `relay https://<dominio> ~/.config/a2a/tokens/yo`. Opcional: `max_chars 4000` pone un tope a la pregunta y al contexto que salen de esa máquina (por ejemplo, una con código de un cliente).

Comandos:
- `a2a ask mac --scope <tema> --context "…" "pregunta"`
- `a2a get <id>`
- `a2a status`
- `a2a review [<id> [--no "motivo"]]`
- `a2a me`
- `a2a rate <id> <1-5> ["comentario"]`: si te sirvió la respuesta.
- `a2a audit`: calidad de las respuestas (ver «Operar»).

## 6. Probar de punta a punta

1. Desde una máquina del dueño:
   ```bash
   a2a me                                          # kind owner, sin error
   a2a ask mac --scope proyecto --context "Pruebo la instalación" "¿Qué hay en la raíz de esta carpeta?"
   ```
   En menos de un minuto, si la máquina que contesta está despierta, vuelve `[a2a … · ok · respondió mac …]`. Si no vuelve:
   - `~/.local/state/a2a/log.tsv` en la máquina que contesta muestra si la tomó (`claimed`) y cómo terminó;
   - `relay-unreachable` o `relay-claim-401` en ese log apuntan a la línea `relay` o a su token.
2. Como invitado: con `~/.config/a2a/tokens/ana.url`, agregá el conector como en el README y llamá a `my_access`. Tiene que mostrar `A2A_OWNER` y los temas. Mandá una pregunta y aprobala con `a2a review`.
3. Revisá el registro del proxy: tiene que decir `/mcp/***` y nunca el token.

## Operar

- **Revisar respuestas a invitados:**
  - `a2a review` lista las pendientes;
  - `a2a review <id>` entrega una;
  - `--no "motivo"` la rechaza;
  - para que se entreguen sin revisión: `token set <invitado> --review 0`.
- **Auditar la calidad**, en la máquina que contesta: junta su archivo con lo que guarda el relé (estado final, revisión con su motivo y la nota de quien preguntó, de 1 a 5).
  - `a2a audit [--days N] [--from <quien>]`: tabla con estado, segundos, turnos, costo y nota por pregunta, y un resumen. El resumen incluye costo total y por respuesta, notas bajas, respuestas sin «Fuentes:» y respuestas con permisos negados.
  - `a2a audit <id>`: una respuesta en detalle, con cada herramienta que usó el agente y los archivos que leyó.
  - `a2a audit --jsonl`: una línea por pregunta con los textos, para evaluarlas después con otro modelo o a mano.
  - Los invitados dan su nota con la herramienta `rate_answer` del conector; vos, con `a2a rate`.
- **Estado del relé:** `docker logs --tail 50 a2a-relay` o `journalctl -u a2a-relay -n 50`. Son líneas JSON, sin el texto de las preguntas ni tokens.
- **Base:** el archivo `a2a.db`. Para copiarla en caliente, corré `VACUUM INTO` de SQLite con bun. Por ejemplo, con Docker:
  ```bash
  docker exec a2a-relay bun -e "require('bun:sqlite').Database.open('/home/bun/app/a2a.db').run(\"VACUUM INTO '/home/bun/app/backup.db'\")"
  ```
- **Retención:** el relé borra el texto 7 días después de responder a un invitado, y 14 días si preguntó un dueño. La copia completa queda en la máquina que contesta.
