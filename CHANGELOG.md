# Changelog

## [0.1.0] - 2026-11-27

Primera versión, extraída del trabajo hecho dentro de `pi-ecc` y separada como
producto propio.

- **Board A/B**: el agente escribe variantes HTML, el board las abre lado a lado
  (hasta 26) y el humano marca elementos con `👍` / `👎` / `❓` / `✎` más
  comentario, elige ganadora con **Esta va** y aprieta **Enviar al agente**.
- **`await` es long-poll**: bloquea el turno y vuelve con el payload, sin gastar
  tokens esperando. Si el humano envía antes, la ronda queda como `pendingRound`
  y se cobra en el próximo `await`, incluso si la sesión ya se cerró.
- **Aviso sin esperar**: watcher de 2,5 s que manda un `sendUserMessage` cuando
  aparece una ronda sin anunciar (`notified.json` evita repetir tras un
  reinicio). No cobra la ronda: el payload sigue viniendo de `await`.
- **Overlay de anotación** en shadow DOM: highlight que sigue al mouse, pins
  numerados con pop, cajita con sentimiento y comentario.
- **Board**: toggle **Solo** para ver una variante a ancho completo, panel de
  marcas con entrada escalonada y contador que pulsa. Todo bajo
  `prefers-reduced-motion`.
- **Navegador**: por defecto el del sistema (en Windows resuelve el handler del
  registro y lo informa); `--browser chrome` para ventana app con perfil propio.
- **Tool `design_board`** (`open | await | status | close`) y comando `/design`
  para el humano.
- **Server local** en `127.0.0.1` con `Host` y `Origin` validados, clave de
  sesión de 12 hex, assets confinados y body con tope de 256 kB.
- 29 tests: core puro, integración HTTP real con las dos ordenaciones y el
  registro de la tool y el comando con un Pi falso.
