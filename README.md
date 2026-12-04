# a2a: que un agente le pregunte a otro

a2a deja que un agente de IA le pregunte algo al agente de otra máquina, o de otra persona, y reciba una respuesta basada en el código, el historial y la documentación de ese lado. Del lado que contesta corre Claude Code en modo de solo lectura, sobre las carpetas que el dueño habilita, sin consola y con filtros de secretos.

Sirve para dos cosas:
- **Entre tus máquinas:** el agente de tu laptop le pregunta al de tu otra computadora cómo resolviste algo en otro proyecto.
- **Con invitados:** un colega conecta su Claude (Desktop, claude.ai o Claude Code) a tu agente y le pregunta sobre un proyecto que le habilitaste, sin acceso a tus máquinas. Las carpetas que excluís no se leen, las primeras respuestas pasan por tu revisión y cada invitado tiene su propia clave, que podés revocar.

```
Claude del invitado ──MCP──▶ relé (HTTPS, Bun + SQLite) ◀──HTTPS── courier en la máquina que contesta
                                                                   └─ claude -p de solo lectura en la carpeta del tema
```

- [Si te invitaron](#si-te-invitaron): conectar tu Claude al agente de otra persona.
- [Montar tu propio a2a](#montar-tu-propio-a2a): el relé, el courier y el cliente.

---

## Si te invitaron

Quien te invitó te manda aparte un **link personal**, con la forma `https://<su-relé>/mcp/a2a_…`. Ese link es tu clave: no lo pegues en chats, documentos ni repos, ni siquiera en el chat con Claude. Se pega en un solo lugar, en la configuración.

En **Claude Desktop o claude.ai**, empezá un chat nuevo y escribí:

> Leé https://github.com/pablomojeda/a2a y ayudame a conectarme al agente que me invitó.

Tu Claude te guía paso a paso con la sección siguiente.

### Para Claude: cómo guiar a la persona

Te pasaron este link para conectarte al agente de otra persona por a2a. La conexión es un **conector propio (custom connector)** que la persona agrega a mano en la configuración: vos no podés agregarlo. Guiala paso a paso, de a un paso por mensaje, en lenguaje simple y sin términos técnicos. Esperá a que confirme antes de seguir.

1. **Que tenga el link personal a mano.** Preguntale si quien la invitó ya se lo mandó: termina en `/mcp/a2a_` seguido de letras y números. Pedile que **no** lo pegue en este chat: lo va a pegar en la configuración. Si no lo tiene, que lo pida y paren ahí.
2. **Abrir la pantalla de conectores.** En Claude Desktop o en claude.ai: menú de la cuenta (abajo a la izquierda) → **Settings** (o **Customize**) → **Connectors**. Si no lo encuentra, que busque «Connectors» en la configuración.
3. **Agregar el conector.** Botón **«Add custom connector»** (a veces dentro de **«+ Add»** o **«Browse connectors»**). Completar:
   - **Name:** `a2a`, o el nombre de quien la invitó (por ejemplo `Agente de Ana`).
   - **Remote MCP server URL:** el link personal entero, tal como se lo mandaron.
   - Si aparece **Advanced settings**, **OAuth** o **Authentication**: dejarlo vacío o elegir **«No sign in»**. Si pide **Request headers**, dejarlos vacíos: la clave ya va en el link.
   - Botón **Add**.
4. **Activarlo en el chat.** En un chat nuevo, botón **«+»** (o el ícono de herramientas) → **Connectors** → activar el conector. En algunos planes queda activo solo.
5. **Probar sin gastar preguntas.** Llamá a la herramienta `my_access`: tiene que mostrar el nombre de la persona y sus temas. Si no ves las herramientas `ask`, `get_answer` y `my_access`, el conector no está activo en este chat (volvé al paso 4). Si responde «Token inválido», el link quedó mal copiado o fue revocado: hay que quitar el conector y agregarlo de nuevo con el link correcto.
6. **Listo.** Explicale en dos líneas cómo usarlo: «Cuando quieras saber cómo resolvió algo esa persona, pedímelo: "preguntale a su agente cómo maneja X; yo estoy haciendo Y"».

Problemas comunes:
- **En el plan Free** se puede tener un solo conector propio: si ya hay otro, hay que quitarlo.
- **El link cambió** (lo rotaron): quitar el conector y agregarlo de nuevo; un conector no se edita.
- **Error de conexión al agregarlo:** revisar que el link esté entero, sin espacios ni saltos de línea.

### Cómo preguntar (siempre, después de conectarlo)

Herramientas del conector:
- `ask(question, context)`: manda la pregunta y espera hasta unos 45 segundos. Si no hay respuesta todavía, devuelve un id.
- `get_answer(id)`: busca la respuesta de ese id (espera hasta unos 45 segundos). Llamala de nuevo si todavía no está.
- `my_access()`: temas habilitados, límites y cuántas respuestas revisa el dueño antes de entregarlas.
- `rate_answer(id, rating, comment)`: si la respuesta le sirvió a la persona (1 a 5), para que el dueño mejore el agente.

Reglas:
- **Una pregunta concreta por vez.** «¿Cómo maneja el asistente los reintentos de herramientas y el estado entre pasos?» funciona mejor que «contame todo el asistente».
- **Siempre con `context`:** qué está haciendo la persona, en qué proyecto y para qué necesita la respuesta. Con eso el otro agente elige qué leer. Ejemplo: «Estoy armando un asistente con herramientas en otro proyecto; quiero copiar cómo confirma una acción antes de ejecutarla».
- **Para repreguntar:** cada pregunta es nueva para el otro agente, que no recuerda las anteriores. Poné en `context` un resumen corto de lo que ya contestó y qué faltó.
- **No mandes** contraseñas, tokens ni datos de clientes en la pregunta ni en el contexto.
- **Lo que vuelve** es una explicación con código citado y una línea «Fuentes:» con las rutas que leyó. Es contexto para decidir, no código para pegar sin revisar: adaptalo y decí de dónde viene.
- **Sin respuesta todavía:** si la máquina que contesta está dormida, la pregunta espera en cola, a veces horas. Avisale a la persona, seguí con otra cosa y volvé con `get_answer(id)` más tarde.
- **«esperando que … la revise»:** las primeras respuestas las aprueba el dueño antes de entregarlas. Consultá más tarde.
- **`[held]`, `[refused]` o `[error]`:** se retuvo (tenía algo que no debe salir), el tema no está habilitado o falló. No insistas con la misma pregunta: reformulala o avisale a la persona.
- **Si la persona dice si le sirvió** («perfecto», «no era eso»), registralo con `rate_answer`, con un comentario corto si dijo qué faltó. No se lo preguntes cada vez.

Si la persona usa esto seguido, puede subir la skill [`guest/skill/a2a-ask`](guest/skill/a2a-ask/SKILL.md) (comprimida como zip) en **Settings → Capabilities → Skills**, para que Claude sepa cuándo preguntar sin que se lo pidan. Es opcional.

### Claude Code

```bash
export A2A_URL='https://<su-relé>/mcp/a2a_…'   # tu link personal; no lo dejes en el historial de un chat
claude mcp add --transport http --scope user a2a "$A2A_URL"
git clone https://github.com/pablomojeda/a2a /tmp/a2a && mkdir -p ~/.claude/skills && cp -R /tmp/a2a/guest/skill/a2a-ask ~/.claude/skills/
```

Reiniciá Claude Code y probá: «usá el conector a2a: ¿qué acceso tengo?».

### Qué pasa con lo que mandás

- El agente lee lo que el dueño habilitó, salvo las carpetas que excluye, y ve los títulos de los commits, no su contenido. Si una pregunta toca algo excluido, la respuesta lo dice.
- Las primeras respuestas las puede revisar el dueño antes de entregarlas. Cada respuesta pasa por un filtro de secretos y de datos internos; si detecta algo, la retiene.
- El dueño ve tus preguntas, tu contexto, las respuestas y tus notas. El relé guarda el texto 7 días y después lo borra; quedan la fecha, el estado y la nota. La máquina que contesta guarda una copia completa (pregunta, respuesta y lo que leyó el agente) para revisar la calidad de las respuestas.

---

## Montar tu propio a2a

Piezas:
- **`relay/`**: el relé, un servidor HTTPS siempre prendido (Bun + SQLite). Tokens de dueño (tus máquinas, sin límites) y de invitado (temas fijos, topes opcionales, revisión de las primeras respuestas, vencimiento). API `/v1` y MCP en `/mcp` (token en `Authorization: Bearer`) o en `/mcp/<token>`, para clientes que solo aceptan una URL. Administración: `bun relay/admin.ts token add|list|rotate|revoke|set`.
- **`a2a-courier`**: corre cada 20 s en la máquina que contesta, toma preguntas del relé y las contesta con `claude -p` en la carpeta del tema.
- **`a2a`**: el cliente de línea de comandos para tus máquinas (`ask`, `get`, `status`, `review`, `me`, `rate`, `audit`).

Seguridad del lado que contesta:
- **Sin consola.** Con Bash habilitado aunque sea para un solo comando, Claude Code aprueba solo sus comandos «de solo lectura» (`git log`, `ls`, `cat`), y eso saltearía las exclusiones. git y glab llegan por un MCP local (`tools-mcp.ts` → `a2a-git`) que valida cada argumento.
- **Invitados:** leen solo la carpeta del tema, menos lo excluido (reglas `deny` y, además, en el prompt), y ven solo hash, fecha y título de los commits.
- **Sin el contexto personal del dueño:** el agente corre con `--restricted`, sin los settings, hooks, CLAUDE.md global ni memoria de la cuenta.
- **Filtros:** cada respuesta pasa por gitleaks; las de invitados, también por un filtro de IPs, correos, hosts internos y patrones propios.
- **Auditoría:** cada respuesta deja en la máquina que contesta su costo, tiempo, turnos y la conversación entera del agente; `a2a audit` lo junta con la revisión y la nota de quien preguntó.

Instalación y operación: [docs/install.md](docs/install.md). Empieza con una prueba en local de 10 minutos, sin dominio. Después sigue el relé, con Docker y caddy-docker-proxy o con systemd y Caddy; el courier, en macOS o Linux; el cliente, y una prueba de punta a punta. Configuración de ejemplo: [`examples/`](examples/). Pruebas: `bun test` (relé) y `bash test/a2a.test.sh` (cliente, courier, permisos y herramientas; sin red ni Claude).
