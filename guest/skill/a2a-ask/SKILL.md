---
name: a2a-ask
description: Preguntarle al agente de otra persona (la que te invitó a su a2a) cómo resolvió algo en sus proyectos (código, arquitectura, decisiones), con las herramientas del conector a2a (ask, get_answer, my_access). Usar cuando el usuario diga «preguntale a su agente», «preguntale a <nombre> cómo lo hizo», o cuando lo que se está armando se parece a algo que esa persona ya resolvió.
---

# Preguntarle al agente de otra persona (a2a)

Un agente de la persona que te invitó contesta solo, leyendo el código, el historial y la documentación que esa persona habilitó. No es un chat con ella: es otro agente, de solo lectura.

## Herramientas (conector a2a)

- `ask(question, context?, scope?)`: manda la pregunta y espera hasta ~45 s. Si no hay respuesta todavía, devuelve un id.
- `get_answer(id)`: busca la respuesta de ese id (espera hasta ~45 s).
- `my_access()`: temas habilitados, límites y cuántas respuestas revisa la otra persona antes de entregarlas.
- `rate_answer(id, rating, comment?)`: si la respuesta le sirvió al usuario, de 1 a 5.

Si las herramientas no aparecen, el conector no está activo en esta conversación: pedile al usuario que lo habilite en el menú «+» del chat (Claude Desktop o claude.ai) o que revise `claude mcp list` (Claude Code).

## Cómo preguntar

- **Una pregunta concreta por vez.** «¿Cómo maneja el asistente los reintentos de herramientas y el estado entre pasos?» funciona mejor que «contame todo el asistente».
- **Siempre con `context`**: qué estás haciendo, en qué proyecto y para qué necesitás la respuesta. Con eso el otro agente elige qué leer y qué explicar. Ejemplo: «Estoy armando un asistente con herramientas en otro proyecto; quiero copiar cómo confirma una acción antes de ejecutarla».
- **Seguir la charla:** cada pregunta es nueva para el otro agente, que no recuerda las anteriores. Para repreguntar, poné en `context` un resumen corto de lo que ya te contestó y qué te faltó.
- Pedí archivos enteros solo si hacen falta; si no, el otro agente cita fragmentos con su ruta.
- No mandes contraseñas, tokens ni datos de clientes en la pregunta ni en el contexto.

## Qué vuelve

- Una explicación con código citado y una línea «Fuentes:» con las rutas que leyó. Es contexto para decidir, no código para pegar sin revisar: adaptalo y decile al usuario de dónde viene.
- **Sin respuesta todavía:** si la máquina que contesta está dormida, la pregunta espera en cola, a veces horas. Avisale al usuario, seguí con otra cosa y volvé a consultar con `get_answer(id)` más tarde.
- **«esperando que … la revise»:** las primeras respuestas las aprueba el dueño antes de entregarlas. Consultá más tarde.
- **Si el usuario dice si le sirvió** («perfecto», «no era eso»), registralo con `rate_answer` y un comentario corto sobre qué faltó. No se lo preguntes cada vez.
- **`[held]`, `[refused]` o `[error]`:** la respuesta se retuvo (tenía algo que no debe salir), el tema no está habilitado o falló. El texto dice cuál. No insistas con la misma pregunta: reformulala o avisale al usuario.
