# Spike: render headless de three.js frame a frame (1920x1080 @ 30 fps)

Fecha: 2026-12-28 · Spike desechable. Nada de esto es código de producción.

## Veredicto

**Sí, esta máquina sostiene un vídeo de 30 minutos (54.000 frames) a 1920x1080 y 30 fps.**

- GPU real: **AMD Radeon RX 9070 XT** vía ANGLE/D3D11 (`ANGLE (AMD, AMD Radeon RX 9070 XT (0x00007550) Direct3D11 vs_5_0 ps_5_0, D3D11)`), WebGL 2.0.
- La escena renderiza en ~1 ms/frame; el coste real está en capturar y codificar el PNG (~20 ms/frame en total con el camino B).
- **Camino B** (`canvas.toBlob('image/png')` → base64 → stdin de ffmpeg) es ~3× más rápido que `page.screenshot` (19,95 ms vs 60,06 ms por frame) y además es determinista.
- **1 worker** basta para ir más rápido que tiempo real: 22,53 ms/frame extremo a extremo con x264 (150 frames reales) → **~20 min de pared para 54.000 frames** (rango conservador 20–28 min según se incluya o no el arranque/flush de ffmpeg).
- **4 workers** (cada uno con su Chrome y su ffmpeg, rangos de frames disjuntos): 166,5 fps solo capturando → **~5,4 min**; 73,75 fps con ffmpeg por worker → **~12,2 min** (estimación conservadora; con 45 frames por worker el arranque de ffmpeg pesa y en 54.000 frames se amortiza).
- El determinismo es exacto con configuración explícita: mismos SHA-256 de PNG y de píxeles al repetir un frame y tras saltar 90 → 0 → 90.

**Estrategia recomendada:** camino B, GPU con los flags de abajo, renderer explícito (sin AA, `preserveDrawingBuffer: true`, `NoToneMapping`, `SRGBColorSpace`, `pixelRatio = 1`), 4 workers en paralelo con rangos disjuntos y un ffmpeg por worker (y `concat` de segmentos), o 1 solo worker si se prefiere simplicidad y ~20 min de espera.

## Máquina y navegador

- Windows 10.0.26300 x64, Node **v26.15.0**, **16** hilos lógicos, **31,38 GB** RAM.
- CPU: AMD Ryzen 7 7700X 8-Core.
- Chrome **159.0.8154.113** (instalado, `channel: 'chrome'`, sin descargar Chromium).
- Playwright 1.66.1, three 0.188.0, `ffmpeg-static` 5.3.0 (ffmpeg 6.1.1, libx264 disponible).
- `WEBGL_debug_renderer_info`:
  - `UNMASKED_VENDOR_WEBGL`: `Google Inc. (AMD)`
  - `UNMASKED_RENDERER_WEBGL`: `ANGLE (AMD, AMD Radeon RX 9070 XT (0x00007550) Direct3D11 vs_5_0 ps_5_0, D3D11)`
  - `MAX_TEXTURE_SIZE`: 16384, `drawingBufferWidth/Height`: 1920x1080, WebGL 2.0.

## Escena representativa

`scene.html` + `scene.js` (three.js r188, cargo con importmap desde `node_modules/three`):

- `InstancedMesh` con **5.000 cubos** (los "habitantes"), matrices actualizadas cada frame desde datos base con PRNG con semilla (`mulberry32(0xc0ffee)`).
- **420 mallas decorativas no instanciadas** (120 casas + 120 tejados + 90 troncos + 90 copas de árbol) → **316 draw calls**, **64.226 triángulos**.
- Suelo (`PlaneGeometry` 400×400), materiales `MeshStandardMaterial`, `DirectionalLight` sin sombras (+ `AmbientLight` tenue), niebla y cámara orbitando de forma determinista.
- `window.__renderFrame(n)` fija **todas** las transformaciones con `t = n / 30`: sin `requestAnimationFrame`, sin `THREE.Clock`, sin `Math.random` sin semilla, sin `Date.now`/`performance.now` en la lógica.
- El renderer se crea una vez con configuración explícita y se compilan los shaders antes de medir.

Configuración del renderer que hace reproducible el resultado:

```js
const renderer = new THREE.WebGLRenderer({
  canvas, antialias: false, alpha: false, stencil: false, depth: true,
  preserveDrawingBuffer: true, powerPreference: 'high-performance',
});
renderer.setPixelRatio(1);
renderer.setSize(1920, 1080, false);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;
renderer.shadowMap.enabled = false;
```

## Configuración de lanzamiento que funciona

En `launch-config.mjs` (copiar a la implementación real):

```js
// Usar Chrome instalado, sin descargar Chromium
const launchOptions = {
  channel: 'chrome',
  headless: true,
  args: [
    '--use-angle=d3d11',
    '--ignore-gpu-blocklist',
    '--enable-gpu',
    '--disable-gpu-sandbox',
  ],
};
const context = await browser.newContext({
  viewport: { width: 1920, height: 1080 },
  deviceScaleFactor: 1,
});
// esperar a window.__ready (shaders compilados y frame 0 renderizado)
```

Nota importante: en Chrome 159 headless, **el lanzamiento por defecto de Playwright (sin flags) ya usó la GPU real** (mismo `UNMASKED_RENDERER_WEBGL`). Los flags no son imprescindibles en esta máquina, pero se dejan explícitos para no depender del comportamiento por defecto y para forzar D3D11.

Fallback software medido con `args: ['--disable-gpu', '--enable-unsafe-swiftshader']` (renderer `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)`). Un probe adicional confirmó que en Chrome 159 `--disable-gpu` solo ya cae a SwiftShader (no hizo falta `--enable-unsafe-swiftshader`).

## Resultados: ms/frame por camino y por modo

Tiempos de pared medidos en Node (incluye ida y vuelta a la página). Warmup de 3-5 frames descartado en cada serie.

| Modo de lanzamiento | Camino | Media ms/frame | Mediana | p95 | fps |
|---|---|---:|---:|---:|---:|
| **Flags GPU** (D3D11) | Línea base: render + `readPixels` | **4,01** | 3,94 | 4,71 | 249 |
| Flags GPU | A: `page.screenshot({ type:'png', clip })` | **60,06** | 60,14 | 61,45 | 16,65 |
| Flags GPU | B: `toBlob` → base64 → Node → ffmpeg (30 frames, cola estable) | **19,95** | 19,04 | 25,92 | 50,13 |
| Flags GPU | B extremo a extremo, 150 frames reales a MP4 | **22,53** | — | — | 44,39 |
| Por defecto (sin flags GPU) | Línea base | **4,00** | 3,97 | 4,64 | 250 |
| Por defecto | A | **60,25** | 60,91 | 61,33 | 16,60 |
| Por defecto | B (colas estables, 6 frames) | **22,68** | 19,24 | 38,38 | 44,10 |
| Forzado software (SwiftShader) | Línea base | **53,09** | 53,19 | 54,19 | 18,84 |
| Forzado software | A | **110,90** | 112,56 | 115,32 | 9,02 |
| Forzado software | B (colas estables, 3 frames) | **72,04** | 71,36 | 76,02 | 13,88 |

Aclaraciones:

- **Línea base**: dentro de la página, `renderFrame` marca ~1,07 ms y `gl.readPixels(1920×1080×RGBA)` ~2,14 ms. La escena en sí (5.000 instancias + 420 mallas + 316 draw calls) es barata; lo que cuesta es leer/codificar píxeles.
- **Camino A** (`page.screenshot`) incluye la captura del compositor de Chrome, más lenta y además con PNG distinto (más comprimido/opaco) que `toBlob`.
- **Camino B**, desglose por frame (modo GPU): render 1,23 ms + `canvas.toBlob('image/png')` **11,45 ms** + base64 en página 1,56 ms + transferencia a Node y escritura a stdin ~5,7 ms. PNG resultante ~**390 KB** (vs ~266 KB del screenshot).
- El tiempo "30 frames" de la tabla de `bench.json` es 29,69 ms/frame (33,68 fps) porque incluye el arranque y cierre de ffmpeg; el coste por frame en régimen estable es 19,95 ms. El test de 150 frames (22,53 ms/frame) diluye ese arranque.
- **Castigo del fallback**: con SwiftShader el camino B pasa de 19,95 a 72,04 ms/frame (~3,6×), la línea base de 4,01 a 53,09 ms (~13×) y A de 60 a 111 ms (~1,85×). Aun así seguiría siendo viable, pero mucho más lento y consumiendo CPU.
- `sceneInfo.drawCalls = 316`, `triangles = 64.226`.

## Codificación MP4 real (150 frames)

`encode.mjs` encadena el camino B a ffmpeg:

```
-f image2pipe -c:v png -framerate 30 -i - -c:v libx264 -pix_fmt yuv420p -crf 16 -movflags +faststart out.mp4
```

Resultado de `out/encode-report.json`:

- 150 frames → **3.379,82 ms** (22,53 ms/frame), ffmpeg exit **0**.
- `out/spike-150.mp4`: **8.842.808 bytes** (~14,1 Mbps en esta escena).
- `ffmpeg -i out/spike-150.mp4`:
  - `Duration: 00:00:05.00` (esperado 150/30 = 5,00 s).
  - `Stream #0:0: Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 1920x1080, 14144 kb/s, 30 fps, 30 tbr, 15360 tbn`.
- Conteo de frames decodificando a null: **150** (`frameCountOk: true`).
- Decodificación completa a null con `-v error`: sin errores (exit 0).
- `faststart`: offset de `moov` = 36, `mdat` = 2760 → `moov` antes que `mdat` (`moovBeforeMdat: true`).
- Nota: `ffmpeg -i fichero.mp4` sale con código 1 porque no se le da salida; es normal, solo se usa su stderr.

## Determinismo

Configuración explícita de arriba + PRNG con semilla + transformaciones función pura de `n`. Resultados (`bench.json` → `gpu.determinism`):

| Prueba | Resultado |
|---|---|
| Frame 0 renderizado dos veces seguidas (PNG SHA-256) | **Iguales** (`25c028a1…f5da1`) |
| Frame 0 dos veces (SHA-256 de píxeles RGBA) | **Iguales** (`fb55f1a2…d4006`) |
| Secuencia 90 → 0 → 90 (PNG) | Frame 0 antes/después **igual**; frame 90 antes/después **igual**; 0 ≠ 90 |
| `page.screenshot` frame 0 dos veces | **Iguales**; 0 ≠ 90 |

No hubo que investigar ninguna divergencia: con `antialias: false`, `preserveDrawingBuffer: true`, `NoToneMapping`, `SRGBColorSpace`, `pixelRatio: 1` y estado derivado solo de `n`, los bytes coinciden bit a bit. Cualquier no determinismo futuro habría que buscarlo en MSAA, tone mapping, lectura antes de terminar el render o en `Math.random`/reloj.

## Escalado en paralelo

`parallel.mjs` + `worker.mjs`: cada worker es un proceso Node con su propio Chrome (flags GPU), rango de frames disjunto, 3 frames de warmup y arranque sincronizado por IPC. Configuración final: **90 frames/worker** en modo captura (sin ffmpeg) y **45 frames/worker** en modo encode (ffmpeg propio con libx264 crf 16 → muxer null).

| Modo | Workers | Frames totales | Pared (ms) | fps agregados | ms/frame agregado | Escalado |
|---|---:|---:|---:|---:|---:|---:|
| Captura (render + PNG + base64 → Node) | 1 | 90 | 1.821,10 | **49,42** | 20,23 | 1,00× |
| Captura | 2 | 180 | 1.852,05 | **97,19** | 10,29 | 1,97× |
| Captura | 4 | 360 | 2.162,18 | **166,50** | 6,01 | 3,37× |
| Encode (captura + ffmpeg por worker) | 1 | 45 | 1.402,07 | **32,10** | 31,16 | 1,00× |
| Encode | 2 | 90 | 1.681,93 | **53,51** | 18,69 | 1,67× |
| Encode | 4 | 180 | 2.440,73 | **73,75** | 13,56 | 2,30× |

- La captura escala casi linealmente hasta 4 workers (3,37×); a partir de ahí el `toBlob`/PNG y la transferencia base64 empiezan a competir por CPU (por eso 4× no es 4,00×).
- Con ffmpeg por worker el escalado baja a 2,30× porque 4 procesos x264 compiten por los 16 hilos y el propio `toBlob` sube de ~11,5 a ~14,5 ms. Aun así 4 workers duplican la velocidad del worker único.
- Todos los ffmpeg terminaron con exit 0 (`allFfmpegOk: true`). En una ejecución previa de 60/30 frames el modo captura dio 52,2 / 101,1 / 181,8 fps y encode 33,2 / 56,2 / 78,9 fps; hay variación de ±10–20 % entre ejecuciones, esperada en Windows con Chrome de escritorio abierto.

## Extrapolación a 54.000 frames (30 min @ 30 fps)

| Estrategia | Base medida | Tiempo estimado |
|---|---|---:|
| 1 worker, solo captura (camino B sin x264) | 49,4 fps / 20,23 ms | **~18,2 min** |
| 1 worker, pipeline completo (test de 150 frames) | 44,4 fps / 22,53 ms | **~20,3 min** |
| 1 worker, conservador (arranque ffmpeg incluido) | 32,1 fps / 31,16 ms | **~28,0 min** |
| 4 workers, solo captura | 166,5 fps / 6,01 ms | **~5,4 min** |
| 4 workers, con ffmpeg por worker (conservador) | 73,75 fps / 13,56 ms | **~12,2 min** |

- Tamaño estimado del MP4 final a crf 16 con esta escena (~14,1 Mbps): 30 min ≈ **3,2 GB**. Conviene vigilar disco si se generan varios vídeos.
- Con 54.000 frames el arranque/cierre de ffmpeg por segmento es despreciable; la cifra conservadora de 4 workers (~12 min) debería mejorar algo en producción con rangos largos.
- Memoria: el pipeline hace streaming frame a frame; no se acumulan frames en RAM salvo el PNG/base64 en vuelo (~0,4–1 MB por frame y worker).
- La paralelización por rangos es segura gracias al determinismo verificado: reanudar un render o reordenar segmentos no cambia los píxeles.

## Qué falló y con qué error exacto

1. **`npm.ps1` bloqueado** (ya sabido): se usó `npm.cmd` vía `cmd /c`. `npm install` avisó de scripts de instalación no aprobados (`npm warn install-scripts ffmpeg-static@5.3.0 (install: node install.js)`) y aun así `node_modules/ffmpeg-static/ffmpeg.exe` quedó disponible y funcionó (ffmpeg 6.1.1). No fue bloqueante.
2. **Conteo de frames del MP4**: el primer intento con `ffmpeg -i out.mp4 -map 0:v:0 -c copy -f null -` no imprime `frame= N` (con stream copy no hay decodificación y el parseo devolvió `frameCount: null`). Se corrigió decodificando: `ffmpeg -hide_banner -i out.mp4 -map 0:v:0 -f null -` → `frame= 150`.
3. **`parallel.mjs` quedó colgado aparentemente en la primera ejecución** y el terminal lo mató a los 600 s (`Command timed out after 600000 ms and was forcibly killed`). En realidad el JSON se había escrito: los procesos hijo quedaban vivos porque el canal IPC abierto mantenía el event loop del padre (los workers enviaban `done` antes de cerrar Chrome y no hacían `process.exit(0)`). Se arregló haciendo que cada worker cierre navegador/contexto y termine explícitamente, y que el padre desconecte/mate a los hijos y salga con `process.exit(0)`. No quedaron procesos en segundo plano.
4. **Favicon 404** en la primera pasada (`Failed to load resource: the server responded with a status of 404 (Not Found)`): era `/favicon.ico`; se añadió `<link rel="icon" href="data:,">` y desapareció. Sin impacto en rendimiento.
5. **Flags GPU**: no falló ninguno; los cuatro flags propuestos producen D3D11 sobre la AMD. El lanzamiento por defecto tampoco cayó a software.
6. **SwiftShader**: `--disable-gpu` funciona y cae a SwiftShader en Chrome 159; el probe con `--disable-gpu` solo lo confirmó (aviso inocuo en consola `GPU stall due to ReadPixels`).

## Archivos del spike

| Archivo | Qué hace |
|---|---|
| `launch-config.mjs` | **Configuración de lanzamiento reutilizable** (flags GPU, opciones Playwright, viewport, apertura de página). Copiar esto. |
| `scene.html`, `scene.js` | Escena three.js determinista y helpers `__renderFrame`, `__captureFrameB`, `__baselineFrame`, `__pixelSha256`. |
| `server.mjs` | Servidor estático mínimo para servir el spike y three.js. |
| `bench.mjs` | Bench de caminos A/B/línea base, determinismo y comparativa GPU / default / software. |
| `encode.mjs` | Codifica 150 frames a MP4 y valida duración, frames, códec y faststart. |
| `worker.mjs`, `parallel.mjs` | Escalado con 1, 2 y 4 workers. |
| `probe-fallback.mjs` | Probe de `--disable-gpu` sin flags extra. |
| `out/bench.json`, `out/parallel.json`, `out/encode-report.json`, `out/spike-150.mp4` | Evidencia y resultados crudos. |

Reproducir (desde `spikes/headless-render`):

```powershell
node bench.mjs --mode=all
node encode.mjs
node parallel.mjs
```

Salida esperada en `out/`; no se descargó ningún navegador ni se instaló nada global. `node_modules/` está ignorado en `.gitignore`.
