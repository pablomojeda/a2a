#!/usr/bin/env bash
# Pruebas sin red ni claude: cliente a2a y courier (buzón local y relé local), permisos de invitado, a2a-git y el MCP
# de herramientas.   bash test/a2a.test.sh   (necesita bun, jq, curl y gitleaks)
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0; fail=0
ok() { pass=$((pass+1)); echo "ok   $1"; }
ko() { fail=$((fail+1)); echo "FAIL $1"; [[ -n ${2:-} ]] && echo "     $2"; }
check() { if eval "$2"; then ok "$1"; else ko "$1" "$3"; fi; }
export HOME="$T/home"; mkdir -p "$HOME"

# --- a2a ----------------------------------------------------------------
export A2A_HOME="$T/peer-box" A2A_STATE="$T/state" A2A_CONF="$T/a2a.conf" A2A_FROM=laptop
cat >"$A2A_CONF" <<EOF
peer  laptop  local  $A2A_HOME
scope laptop  proyecto proyecto $T
EOF
cat >"$T/fake-answer" <<'EOF'
#!/usr/bin/env bash
q=$(jq -r .question "$4")
ctx=$(jq -r '.context // ""' "$4"); [[ -n $ctx ]] && echo "con contexto: $ctx"
case $q in
  *leak*) echo "el token es ghp_${FAKE_PAT}" ;;
  *fail*) exit 7 ;;
  *) echo "respuesta a: $q (cuenta $1, carpeta $(basename "$2"))" ;;
esac
EOF
chmod +x "$T/fake-answer"; export A2A_ANSWER_CMD="$T/fake-answer"
export FAKE_PAT=$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 36)
A="$ROOT/a2a"; C="$ROOT/a2a-courier"

id=$("$A" ask mac --scope proyecto --no-wait "¿cómo reintenta el orquestador?" 2>/dev/null)
check "ask deja la pregunta en outbox" '[[ -f $A2A_HOME/outbox/$id.json ]]' "$id"
"$C"
o=$("$A" get "$id" 2>"$T/err"); rc=$?
check "courier responde y get la muestra" '[[ $rc == 0 && $o == *"respuesta a: ¿cómo reintenta"* && $o == *"cuenta proyecto"* ]] && grep -q "· ok ·" "$T/err"' "rc=$rc $o"
check "la respuesta leída pasa a done" '[[ -f $A2A_HOME/done/$id.answer.json && ! -f $A2A_HOME/inbox/$id.json && -f $A2A_HOME/done/$id.json ]]'
check "copia en el archivo de la Mac" '[[ -f $A2A_STATE/archive/$id/question.json && -f $A2A_STATE/archive/$id/answer.json ]]'

id=$("$A" ask mac --scope personal --no-wait "algo" 2>/dev/null); "$C"
o=$("$A" get "$id" 2>/dev/null); rc=$?
check "tema no habilitado: rechazada (3)" '[[ $rc == 3 && $o == *"no está habilitado"* ]]' "rc=$rc $o"

id=$("$A" ask mac --scope proyecto --no-wait "leak please" 2>/dev/null); "$C"
o=$("$A" get "$id" 2>/dev/null); rc=$?
check "respuesta con secreto: retenida (3) y sin el secreto" '[[ $rc == 3 && $o == *"retenida"* && $o != *"$FAKE_PAT"* ]]' "rc=$rc $o"

id=$("$A" ask mac --scope proyecto --no-wait "fail now" 2>/dev/null); "$C"
o=$("$A" get "$id" 2>/dev/null); rc=$?
check "si claude falla: error (3)" '[[ $rc == 3 && $o == *"código 7"* ]]' "rc=$rc $o"

"$A" ask mac --scope proyecto --no-wait "mi token ghp_$FAKE_PAT" >/dev/null 2>"$T/err"; rc=$?
check "pregunta con secreto: rechazada en origen (2)" '[[ $rc == 2 ]] && grep -q "secreto" "$T/err"'
"$A" ask mac --scope proyecto --no-wait "$(head -c 5000 </dev/zero | tr '\0' x)" >/dev/null 2>&1; rc=$?
check "pregunta muy larga: rechazada (2)" '[[ $rc == 2 ]]'

id=$("$A" ask mac --scope proyecto --no-wait "colgada" 2>/dev/null)
mv "$A2A_HOME/outbox/$id.json" "$A2A_HOME/claimed/$id.json"; touch -t 202001010000 "$A2A_HOME/claimed/$id.json"
"$C"; o=$("$A" get "$id" 2>/dev/null); rc=$?
check "pregunta colgada en claimed: error y se puede volver a preguntar" '[[ $rc == 3 && $o == *"interrumpió"* ]]' "rc=$rc $o"

( sleep 2; "$C" ) &
o=$(A2A_TIMEOUT=30 "$A" ask mac --scope proyecto "espero" 2>/dev/null); rc=$?; wait
check "ask espera y devuelve la respuesta" '[[ $rc == 0 && $o == *"respuesta a: espero"* ]]' "rc=$rc $o"
o=$(A2A_TIMEOUT=4 "$A" ask mac --scope proyecto "nadie" 2>&1); rc=$?
check "sin courier: corta con 4 y deja el id" '[[ $rc == 4 && $o == *"a2a get"* ]]' "rc=$rc"

# --- a2a con relé ---------------------------------------------------------
R="$ROOT/relay"
export A2A_DB="$T/relay.db"
mk() { bun "$R/admin.ts" token add "$@" 2>/dev/null; }
mk mac --owner --answers >"$T/mac.token"; mk laptop --owner >"$T/laptop.token"
mk ana --scopes proyecto --limit none --open none --chars none --review 1 >"$T/ana.token"
ANA=$(cat "$T/ana.token")
PORT=0 bun "$R/server.ts" >"$T/relay.log" 2>&1 & RELAY_PID=$!
for _ in $(seq 50); do grep -q '"listen"' "$T/relay.log" 2>/dev/null && break; sleep 0.1; done
URL="http://127.0.0.1:$(jq -r 'select(.ev=="listen") | .port' "$T/relay.log")"
check "el relé arranca" 'curl -sf "$URL/healthz" >/dev/null' "$(cat "$T/relay.log")"
mkdir -p "$T/proyecto/secrets" "$T/proyecto/code"
cat >"$T/relay.conf" <<EOF
relay  $URL  $T/mac.token
scope  *      proyecto proyecto $T/proyecto
scope  ana  proyecto proyecto $T/proyecto
ignore ana  proyecto secrets data/
block  interno\.ejemplo
EOF
printf 'relay %s %s\n' "$URL" "$T/laptop.token" >"$T/client.conf"
export A2A_CLIENT_CONF="$T/client.conf" A2A_NOTIFY_CMD="tee -a $T/notify.txt"
CR() { A2A_CONF="$T/relay.conf" A2A_STATE="$T/state-relay" "$C"; }

id=$("$A" ask mac --scope proyecto --context "armo el núcleo de agentes en otro proyecto" --no-wait "¿cómo reintenta?" 2>/dev/null)
check "relé: ask deja la pregunta" '[[ $id =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$ ]]' "$id"
o=$("$A" get "$id" 2>/dev/null); rc=$?
check "relé: sin courier, get da 4" '[[ $rc == 4 ]]' "rc=$rc"
CR
o=$("$A" get "$id" 2>"$T/err"); rc=$?
check "relé: el courier contesta con el contexto y get la trae" '[[ $rc == 0 && $o == *"respuesta a: ¿cómo reintenta"* && $o == *"con contexto: armo el núcleo"* ]]' "rc=$rc $o"
o=$("$A" status); check "relé: status lista la pregunta" '[[ $o == *"$id"*"ok"* ]]' "$o"
id=$("$A" ask mac --scope personal --no-wait "algo" 2>/dev/null); CR
o=$("$A" get "$id" 2>/dev/null); rc=$?
check "relé: tema sin línea scope: rechazada (3)" '[[ $rc == 3 && $o == *"no está habilitado"* ]]' "rc=$rc $o"
( sleep 2; CR ) & bg=$!
o=$(A2A_TIMEOUT=60 "$A" ask mac --scope proyecto "espero relé" 2>/dev/null); rc=$?; wait $bg
check "relé: ask espera y devuelve la respuesta" '[[ $rc == 0 && $o == *"respuesta a: espero relé"* ]]' "rc=$rc $o"

mcp() { curl -s -H "Authorization: Bearer $ANA" -H 'Content-Type: application/json' -d "$1" "$URL/mcp"; }
o=$(mcp '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"ask","arguments":{"question":"¿cómo es el copiloto?","context":"Ana, armando precios"}}}' & p=$!
    sleep 2; CR; wait $p)
check "MCP de Ana: el ask espera y queda en revisión" '[[ $o == *"esperando que el dueño del relé la revise"* ]] && grep -q "a2a review" "$T/notify.txt"' "$o"
lid=$(grep -oE '[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}' <<<"$o" | head -1)
o=$("$A" review); check "review lista la respuesta de Ana" '[[ $o == *"$lid"*"ana"*"copiloto"* ]]' "$o"
o=$("$A" review "$lid"); check "review la aprueba" '[[ $o == *"→ ok"* ]]' "$o"
o=$(mcp "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"get_answer\",\"arguments\":{\"id\":\"$lid\"}}}")
check "MCP de Ana: get_answer trae la respuesta aprobada" '[[ $o == *"respuesta a: ¿cómo es el copiloto?"* && $o != *isError* ]]' "$o"
o=$(mcp '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"ask","arguments":{"question":"leak"}}}' & p=$!; sleep 2; CR; wait $p)
check "MCP de Ana: con secreto, retenida y avisada" '[[ $o == *"[held]"* && $o != *"$FAKE_PAT"* ]] && grep -q "Estado: held" "$T/notify.txt"' "$o"

o=$(mcp '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"ask","arguments":{"question":"¿y api.interno.ejemplo?"}}}' & p=$!; sleep 2; CR; wait $p)
check "MCP de Ana: lo de una línea block, retenido" '[[ $o == *"[held]"* && $o != *interno.ejemplo* ]]' "$o"

# el courier de verdad (sin A2A_ANSWER_CMD) arma permisos y reglas para Ana
mkdir -p "$T/bin"; cat >"$T/bin/claude-account" <<'EOF'
#!/usr/bin/env bash
cat >/dev/null; out=$ARGS_OUT
printf '%s\n' "$@" >"$out.args"; pwd >"$out.pwd"
while [[ $# -gt 0 ]]; do [[ $1 == --settings ]] && cp "$2" "$out.settings"; shift; done
echo '{"type":"system","subtype":"init","tools":["Read"]}'
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"file_path":"README.md"}}]}}'
echo '{"type":"result","subtype":"success","is_error":false,"num_turns":2,"duration_ms":1500,"total_cost_usd":0.012,"permission_denials":[],"result":"respuesta real"}'
EOF
chmod +x "$T/bin/claude-account"
mcp '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"ask","arguments":{"question":"¿y la DB?"}}}' >/dev/null & bg=$!; sleep 2
PATH="$T/bin:$PATH" ARGS_OUT="$T/call" env -u A2A_ANSWER_CMD A2A_CONF="$T/relay.conf" A2A_STATE="$T/state-relay" "$C"; wait $bg
check "invitado: lee solo dentro de la carpeta del tema, sin consola" 'grep -qx "Read(./\*\*),Grep,Glob,mcp__a2a__git" "$T/call.args" && grep -q "^Bash," "$T/call.args" && [[ $(cat "$T/call.pwd") == "$(cd "$T/proyecto" && pwd -P)" || $(cat "$T/call.pwd") == "$T/proyecto" ]]' "$(head -5 "$T/call.args" 2>/dev/null) $(cat "$T/call.pwd" 2>/dev/null)"
check "invitado: las exclusiones son reglas deny" 'jq -e ".permissions.deny | (index(\"Read(./secrets/**)\") != null) and (index(\"Read(./data)\") != null)" "$T/call.settings" >/dev/null' "$(cat "$T/call.settings" 2>/dev/null)"
check "invitado: el agente recibe su prompt y sus reglas de acceso" 'grep -q "persona de afuera" "$T/call.args" && grep -q "^- secrets$" "$T/call.args"'
check "invitado: git por MCP, en modo invitado y con las exclusiones" 'cf=$(ls "$T"/state-relay/archive/*/git.conf | tail -1); grep -qx "mode guest" "$cf" && grep -qx "ignore secrets" "$cf" && jq -e ".mcpServers.a2a.args[0] | endswith(\"tools-mcp.ts\")" "$(dirname "$cf")/mcp.json" >/dev/null' "git.conf o mcp.json de la última pregunta"
check "el agente arranca sin el contexto personal del dueño (--restricted) y en stream-json" 'grep -qx -- "--restricted" "$T/call.args" && grep -qx "stream-json" "$T/call.args"'
la=$(ls -d "$T"/state-relay/archive/*/ | tail -1)
check "auditoría: run.json con costo y turnos, y la conversación comprimida" 'jq -e ".total_cost_usd == 0.012 and .num_turns == 2 and (has(\"result\") | not)" "$la/run.json" >/dev/null && gzip -dc "$la/transcript.jsonl.gz" | grep -q tool_use && [[ $(cat "$la/answer.md") == "respuesta real" ]]' "$(ls "$la")"
printf 'relay %s %s\nmax_chars 20\n' "$URL" "$T/laptop.token" >"$T/client-tope.conf"
o=$(A2A_CLIENT_CONF="$T/client-tope.conf" "$A" ask mac --scope proyecto --no-wait --context "$(printf 'x%.0s' {1..30})" "corta" 2>&1); rc=$?
check "max_chars de client.conf: el contexto largo no sale" '[[ $rc == 2 && $o == *"max_chars"* ]]' "rc=$rc $o"
o=$(A2A_CLIENT_CONF="$T/client-tope.conf" "$A" ask mac --scope proyecto --no-wait "corta" 2>&1); rc=$?
check "max_chars de client.conf: lo corto sale" '[[ $rc == 0 ]]' "rc=$rc $o"
o=$("$A" rate "$id" 4 "le faltó un ejemplo"); check "rate: quien preguntó califica la respuesta" '[[ $o == *"→ 4/5"* ]]' "$o"
o=$("$A" rate "$id" 9 2>&1); rc=$?; check "rate: fuera de 1 a 5, error de uso" '[[ $rc == 2 ]]' "rc=$rc $o"
o=$(A2A_STATE="$T/state-relay" "$A" audit --jsonl 2>"$T/audit.err")
check "audit --jsonl: junta la nota del relé con el archivo local" 'jq -s -e --arg id "$id" --arg la "$(basename "$la")" "(map(select(.id == \$id))[0] | .rating == 4 and .rating_note == \"le faltó un ejemplo\") and (map(select(.id == \$la))[0] | .cost_usd == 0.012 and .files_read == [\"README.md\"] and .from == \"ana\")" <<<"$o" >/dev/null' "$(head -c 600 <<<"$o") $(cat "$T/audit.err")"
o=$(A2A_STATE="$T/state-relay" "$A" audit 2>&1)
check "audit: tabla y resumen con la nota" '[[ $o == *"preguntas en 30 días"* && $o == *"promedio 4.0/5"* ]]' "$o"
o=$(A2A_STATE="$T/state-relay" "$A" audit "$(basename "$la")" 2>&1)
check "audit <id>: detalle con herramientas y archivo" '[[ $o == *"Read README.md"* && $o == *"USD 0.012"* ]]' "$o"
kill $RELAY_PID 2>/dev/null

# --- a2a-git: git de solo lectura del agente que contesta ------------------
G="$ROOT/a2a-git"; H="$T/hub"
mkdir -p "$H/secrets" "$H/code/r1/priv"
( cd "$H/code/r1" && git init -q && echo x >priv/a && echo y >b && git add . \
  && git -c user.name=t -c user.email=t@t commit -qm "primero" ) >/dev/null
printf 'mode guest\nroot %s\nignore secrets\nignore code/r1/priv\n' "$H" >"$T/g.conf"
printf 'mode owner\nroot %s\n' "$H" >"$T/o.conf"
o=$("$G" --conf "$T/g.conf" code/r1 log --stat 2>&1); check "a2a-git invitado: log sin autor y sin lo excluido" '[[ $o == *primero* && $o == *" b "* && $o != *priv* && $o != *t@t* ]]' "$o"
for bad in "log -p" "log --format=%ae" "show HEAD" "log -- priv"; do
  # shellcheck disable=SC2086
  "$G" --conf "$T/g.conf" code/r1 $bad >/dev/null 2>&1; rc=$?; check "a2a-git invitado: rechaza $bad" '[[ $rc == 2 ]]' "rc=$rc"
done
"$G" --conf "$T/g.conf" ../.. log >/dev/null 2>&1; rc=$?; check "a2a-git: rechaza salir de la carpeta" '[[ $rc == 2 ]]' "rc=$rc"
o=$("$G" --conf "$T/o.conf" code/r1 show --stat HEAD 2>&1); check "a2a-git dueño: show" '[[ $o == *priv/a* ]]' "$o"
for bad in "log --output=$T/pwn" "commit -m x" "branch nueva" "log -c" "diff --no-index /etc/hosts b"; do
  # shellcheck disable=SC2086
  "$G" --conf "$T/o.conf" code/r1 $bad >/dev/null 2>&1; rc=$?; check "a2a-git dueño: rechaza ${bad%% /*}" '[[ $rc == 2 && ! -e $T/pwn ]]' "rc=$rc"
done
o=$(printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"git","arguments":{"repo":"code/r1","args":["log"]}}}' \
  '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"glab","arguments":{"args":["mr","list"]}}}' \
  | bun "$ROOT/tools-mcp.ts" --conf "$T/g.conf" 2>&1)
check "tools-mcp invitado: git sí, glab no" '[[ $(jq -s "[.[1].result.tools[].name] == [\"git\"] and (.[2].result.content[0].text | contains(\"primero\")) and .[3].result.isError" <<<"$o") == true ]]' "$o"

echo "--- $pass ok, $fail fallas"
[[ $fail == 0 ]]
