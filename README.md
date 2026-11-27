# pi-design

Iterá diseño con el humano adentro del loop: el agente escribe variantes, el
board las abre en el navegador, el humano marca elementos (`👍` / `👎` / `❓` /
`✎` + comentario), elige ganadora y aprieta **Enviar**. El agente recibe las
marcas como JSON y aplica.

No es un generador de mockups: es el canal de feedback. El diseño lo produce el
agente con las herramientas de siempre; esto se ocupa de que el humano pueda
señalarlo con el dedo.

```
$ pi install npm:@andresarreguy/pi-design
```

## Cómo se usa

En pi, el modelo ya tiene la tool `design_board`:

| `action` | Qué hace |
|---|---|
| `open` | `files[]` (archivos o directorios), `title`, `round`, `browser`, `noOpen` → abre el board y devuelve la URL |
| `await` | `timeoutMs` (default 120 s) → bloquea hasta que el humano envía y devuelve las marcas |
| `status` | server vivo, sesiones y rondas pendientes |
| `close` | apaga el server |

Para el humano, sin pasar por el modelo: `/design open <dir>`, `/design await`,
`/design status`, `/design stop`.

También hay CLI, para scripts o para depurar:

```bash
node scripts/pi-design.ts open .design/r1 --title "Landing"
node scripts/pi-design.ts await
node scripts/pi-design.ts status
node scripts/pi-design.ts stop
```

`open` con un directorio toma todos los `.html` que haya, en orden alfabético, y
los etiqueta A, B, C… `open` cierra la sesión anterior: hay una sesión viva por
vez.

## El ciclo

```bash
# 1. el agente escribe las variantes y abre el board
node scripts/pi-design.ts open .design/r1 --title "Landing"

# 2. el humano anota en el navegador y aprieta Enviar

# 3. el agente cobra las marcas (long-poll: no gasta turnos esperando)
node scripts/pi-design.ts await

# 4. aplica los cambios y abre la ronda siguiente
node scripts/pi-design.ts open .design/r2 --round 2
```

Si el humano envía antes de que el agente llame a `await`, la ronda queda como
`pendingRound` y se cobra en el próximo `await`, **aunque esa sesión ya se haya
cerrado**. Abrir un board nuevo nunca pierde feedback.

Además hay un watcher que avisa sin esperar: cuando aparece una ronda sin
anunciar manda un mensaje al agente.

```
[pi-design] ronda 2 · «Landing» · 3 marcas · ganadora B.
Levantala con design_board action=await.
```

El watcher no cobra la ronda (eso lo hace `await`), así que el payload nunca se
duplica; los avisos quedan en `notified.json` para no repetirse tras un reinicio.

## El payload

`await` imprime esto en stdout (y un resumen legible en stderr):

```json
{
  "session": "126d65fdff9b",
  "round": 1,
  "title": "Landing",
  "winner": "B",
  "variants": [{ "id": "A", "file": "/abs/v1.html", "title": "v1.html" }],
  "marks": [
    {
      "id": 1,
      "variant": "A",
      "selector": "#hero > h1",
      "snippet": "La navaja suiza del predicador",
      "sentiment": "dislike",
      "comment": "Esta tipografía es enorme, bajala a 40px",
      "rect": { "x": 40, "y": 60, "w": 620, "h": 148 }
    }
  ],
  "sentAt": "2026-11-27T17:01:32.989Z"
}
```

- `selector` es un path de DOM estable: id más cercano, si no
  `tag.clase:nth-of-type(n)` por nivel (máximo 8). Lo genera `selectorFor` en
  `lib/core.ts`, la misma función que cubren los tests, inyectada en el overlay.
- `snippet` es el texto del elemento, en una línea y truncado: sirve para
  ubicarlo aunque el selector se rompa al reordenar el HTML.
- `sentiment` ∈ `like` | `dislike` | `question` | `note` (sin elegir, `note`).
- `winner` es la variante marcada con **Esta va**, o `null`.

## Dónde vive cada cosa

```
<repo>/.design/<ronda>/*.html     las variantes   → scratch, gitignoreado
~/.pi/agent/pi-design/            el estado       → sesiones, round-NN.json, log
<repo>/…                          el ganador      → código, se commitea
```

El CLI no edita tu `.gitignore`: si detecta que `.design/` está adentro de un
repo y no figura ignorado, imprime el `tip` una vez y sigue.

## Navegador

Por defecto usa **el navegador del sistema**. En Windows resuelve el handler del
registro (`UserChoice` de `http` → su `shell\open\command`) y lo ejecuta, así
que la salida dice con qué abrió: `"browser": "default-browser:firefox(…)`.

`--browser chrome` abre una ventana app aparte (sin barra, con perfil propio y
1440×960); si no encuentra Chrome/Edge, avisa y usa el del sistema.
`--no-open` / `PI_DESIGN_NO_BROWSER=1` no abren nada (imprime la URL).

## Seguridad

El server escucha solo en `127.0.0.1` y:

- rechaza cualquier `Host` que no sea `127.0.0.1` o `localhost` con su puerto;
- rechaza `Origin` cruzado en los POST;
- exige la clave de sesión (`k`, 12 hex) en todas las rutas de sesión;
- confina los assets de una variante a su propio directorio (`/a/<id>/<path>`);
- limita el body a 256 kB.

Los iframes comparten origen con el board, así que el JS de una variante puede
hablar con la página padre. Es aceptable porque las variantes las escribe el
agente; si algún día se sirve HTML de terceros, hay que sandboxear los iframes.

## Limitaciones conocidas

- Los assets con ruta absoluta (`/public/x.png`) no resuelven: solo se sirven
  relativos a la carpeta de la variante, vía `<base href="/a/<id>/">`.
- No hay SSE: si el agente cambia un archivo con el board abierto, hay que
  recargar.
- Una sesión y una ronda a la vez. El historial queda en disco, no en la UI.

## Variables de entorno

| Variable | Para qué |
|---|---|
| `PI_DESIGN_STATE_DIR` | Dónde vive el estado (default `~/.pi/agent/pi-design`) |
| `PI_DESIGN_PORT` | Puerto del server (default `4519`) |
| `PI_DESIGN_BROWSER` | `default` \| `chrome` |
| `PI_DESIGN_NO_BROWSER` | `1` para no abrir nada |

## Desarrollo

```bash
npm install
npm test        # 29 tests: core puro, integración HTTP, registro de la extensión
```

Los tests de integración levantan el server real en un puerto efímero con un
state dir temporal y cubren las dos ordenaciones: el agente esperando antes del
envío, y el humano enviando antes de que el agente espere.

## Licencia

MIT © Andres Arreguy
