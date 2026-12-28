# Diseño: vídeos de simulación narrada (three.js + ElevenLabs)

Estado: v2, forma general acordada. Nada implementado todavía.

## 0. Decisiones ya tomadas

| Pregunta | Decisión |
|---|---|
| Framework de vídeo | Pipeline propio, sin Remotion ni similares |
| Formato | Narración sobre simulación: "puse un zombi en un pueblo de 5.000 habitantes y dejé la simulación 100 días" |
| Duración | 10–30 min, variable según lo que pida la historia |
| FPS | 30 |
| Resolución | 1920×1080 (asumido; cambiar a 4K multiplica el coste por 4) |
| Idioma | Español o inglés, por petición |
| Guion | Lo escribe una IA (DeepSeek API) a partir de una idea general |
| Voces | Proveedor intercambiable: Kokoro local para iterar, ElevenLabs para el máster |
| Audio | Voz + música + efectos de sonido |
| Render | GPU (hay una Radeon RX 9070 XT, 16 núcleos lógicos, 31 GB de RAM) |

## 1. Qué se construye

Una herramienta que convierte una **idea en una frase** en un **MP4 de 10–30 minutos**.

```
idea.md  ("puse un zombi en un pueblo de 5.000 habitantes y dejé la simulación 100 días")
   │
   ├─(1) SIMULACIÓN ────► trace/  (eventos, métricas, posiciones)   [Node, gratis, determinista]
   │
   ├─(2) GUION (LLM) ───► guion.es.md                               [lee el trace, no inventa]
   │
   ├─(3) TTS ───────────► audio + tiempos por palabra               [ElevenLabs, cuesta créditos]
   │
   ├─(4) MONTAJE ───────► timeline.es.json                          [tiempo de película ↔ tiempo de simulación]
   │
   └─(5) RENDER ────────► frames → ffmpeg → MP4                     [CPU/GPU, minutos]
```

La consecuencia de diseño más importante de este formato:

> **El vídeo no es la simulación en tiempo real. Es un montaje de ella.**

100 días de simulación caben en 20 minutos con dos velocidades: los días tranquilos pasan
en time-lapse y los momentos decisivos se ralentizan y se miran de cerca. Por eso la
timeline guarda una **función de mapeo entre tiempo de película y tiempo de simulación**
(sección 5). Todo lo demás sale de ahí: el contador de días, las gráficas, la cámara.

Y el guion no inventa hechos: el LLM narra un **registro de eventos que ya ocurrió** en la
simulación. Si el narrador dice "el día 12 tomaron el ayuntamiento", es porque el evento
existe en el trace con ese día. Eso es verificable automáticamente antes de gastar un solo
crédito de TTS.

## 2. Determinismo en dos niveles

El proyecto tiene dos relojes y los dos son de mentira. Renderizar nunca es reproducir.

**Nivel 1 — la simulación.** Mismo `seed` + mismos parámetros → mismo trace, bit a bit.
- PRNG propio (`mulberry32`) sembrado por `(seed, agentId)`; nada de `Math.random()`.
- Iteración en orden de índice; nada de recorrer `Set`/`Map` sin ordenar.
- Nada de `Date.now()`, nada de física dependiente del frame real, nada de red.

**Nivel 2 — el render.** El frame 1234 depende sólo del número 1234.
- Nada de `requestAnimationFrame`, `THREE.Clock`, `Date.now()`, `performance.now()`.
- Nada de `dt` acumulado: posición = `f(t)`, no integración paso a paso.
- Todos los assets cargados antes del frame 0; `await document.fonts.ready` también.
- `fps`, ancho, alto y duración fijados antes del frame 0.

El nivel 2 es lo que permite paralelizar por tramos, reanudar un render cortado y que el
preview del navegador no mienta. El nivel 1 es lo que permite rehacer el vídeo entero sin
volver a simular y hablar con seguridad de lo que pasó.

## 3. La simulación (etapa 1)

Corre en Node puro: nada de three.js, nada de DOM, nada de red. Genera el trace y termina.

**Escala, con números concretos** (100 días, 5.000 habitantes):

| Concepto | Valor |
|---|---|
| Días de simulación | 100 |
| Paso (tick) | 10 minutos de simulación → 144 ticks/día |
| Ticks totales | 14.400 |
| Agentes | 5.000 |
| Pasos de agente | 72 M — segundos, no minutos, con arrays tipados y rejilla espacial |
| Snapshots de posiciones | cada 6 ticks (1 hora) → 2.400 × 5.000 × ~9 B ≈ **108 MB** |

Los snapshots en binario (`Float32Array`) son el único dato grande del sistema. Se pueden
reducir si estorban tras medir el render; 108 MB es aceptable.

**Salida — `trace/`:**

```ts
events:  [ { id, tick, day, type, importance, actors[], title, details } ]
metrics: { day: [{ healthy, infected, dead, … }] }        // agregados diarios, lo que pintan las gráficas
agents:  agents.bin                                       // posiciones por snapshot, interpolables
```

Tres decisiones sobre el trace:

- **`events` es el contrato con el guion.** Cada evento lleva `importance` (0..1) y un
  `title` que es una frase de lo ocurrido. El LLM consume esa lista, no el mundo.
- **El render nunca simula.** Lee `agents.bin` y `metrics`. Si el trace y el módulo de
  simulación cambiaran por separado, el vídeo seguiría saliendo igual, que es lo deseable.
- **Los agregados se calculan en la simulación, no en el render.** Los números del vídeo
  son los que produjo la simulación, no reconstrucciones.

## 4. Sincronía con la voz (etapas 3 y 4)

ElevenLabs devuelve timing por **carácter**: `POST /v1/text-to-speech/{voice_id}/with-timestamps`
responde `audio_base64` más `alignment` (y `normalized_alignment`) con `characters`,
`character_start_times_seconds` y `character_end_times_seconds`. De ahí:

1. **Carácter → palabra**: se agrupa por espacios. `words[3].start` es el instante real en
   que suena esa palabra.
2. **Anclaje**: cada plano declara `cues` como `word:3`, `word:"gira"` o `pct:0.5`, y el
   constructor de timeline los resuelve a segundos absolutos.
3. **Duración del plano**: `max(mínimoVisual, duraciónLocución + cola)`, con `cola` ≈ 0.4 s.
   La voz manda; el mínimo visual sólo actúa en textos muy cortos.
4. **Energía**: al mezclar el audio en Node tenemos el PCM, así que también podemos dar a
   la escena la envolvente de la voz (`level(t)`).

Si se regenera el TTS y una frase cambia de longitud, todo lo anclado a palabras se mueve
solo. Con duraciones a mano, se rompería.

## 5. El montaje: tiempo de película ↔ tiempo de simulación

Es la pieza central del formato y no existía en el diseño v1.

```ts
segments: [
  { filmStart: 0.0,  filmEnd: 12.0, simStart: 0,   simEnd: 144,   ease: 'linear' },  // día 0 → día 1 en time-lapse
  { filmStart: 12.0, filmEnd: 38.0, simStart: 144, simEnd: 168,   ease: 'linear' },  // una tarde, casi tiempo real
  { filmStart: 38.0, filmEnd: 55.0, simStart: 168, simEnd: 720,   ease: 'linear' },  // del día 1 al 5, acelerado
]
```

- Cada **plano** de la timeline es un segmento: ningún plano cruza un cambio de tiempo.
- El **tiempo de simulación** `s = map(filmT)` es lo que consultan el contador de días, las
  gráficas y las posiciones de los agentes. La cámara y el encuadre viven en tiempo de
  película.
- Un plano lento sobre un día concreto es un segmento con pendiente pequeña; un time-lapse
  es un segmento con pendiente grande. El mismo tipo de escena sirve para los dos.
- Las posiciones se interpolan linealmente entre los dos snapshots que rodean a `s`.

Ese mapa es la decisión editorial del vídeo. Lo propone el LLM (un rango de simulación por
plano) y lo revisa una persona en el storyboard antes de renderizar.

## 6. El guion lo escribe una IA (etapa 2)

Entradas: `idea.md`, el resumen del trace (eventos con importancia, agregados diarios) y el
catálogo de escenas disponibles con sus props.

Salida: `guion.es.md`, markdown con un bloque por plano:

```md
## town_overview { simRange: [0, 144] }

Un pueblo de cinco mil habitantes. Nada pasa durante un día entero.

## town_overview { simRange: [144, 168], focus: "district-centro" }

Al atardecer, alguien muerde a otra persona en la plaza.
```

La primera palabra del encabezado es una escena registrada, el resto son props validados
con zod. `simRange` es el segmento de mapeo de la sección 5.

**Validación antes de gastar créditos.** Un paso `validate` comprueba, sin red y sin coste,
que el guion:

- usa sólo escenas y props que existen y pasan el esquema;
- todos los días y cifras que menciona existen en el trace (detector de alucinaciones);
- la duración estimada total cae en el rango pedido (10–30 min).

Si falla, se corrige el guion (con el LLM o a mano) antes de tocar ElevenLabs.

**Proveedor**: DeepSeek API, compatible con el formato de OpenAI (cliente `baseURL` + clave).
La clave se guarda en `%USERPROFILE%\.ytstudio\env`, **fuera del repo**, para que no pueda
versionarse ni replicarse con el worktree. El CLI la busca en este orden: variable de
entorno → ese archivo → `.env` local (ignorado por git). `doctor` la valida con
`GET /user/balance`, que llama además al saldo disponible.

Modelos disponibles con la clave actual: `deepseek-v4-pro` y `deepseek-flash`. **Los dos son
modelos de razonamiento**: responden con `reasoning_content` además de `content`, y los
tokens de razonamiento se facturan como salida y **consumen `max_tokens`**. Consecuencias
prácticas, ya verificadas contra la API:

- `max_tokens` tiene que cubrir razonamiento + respuesta; con 8 tokens el modelo razonó los
  8 y devolvió `content` vacío.
- Se lee `content` y se descarta `reasoning_content`.
- El prompt va con lo estable primero (catálogo de escenas, resumen del trace) y la
  instrucción del plano al final, para aprovechar la caché de prompt, que ya está activa
  (`prompt_cache_hit_tokens`).
- `deepseek-v4-pro` para el guion; `deepseek-flash` para reintentos y tareas cortas.
- El reparto de planos (el montaje) lo decide una **regla determinista** sobre los eventos
  del trace, no el modelo: así el mismo trace produce siempre el mismo montaje. El LLM sólo
  redacta la narración.
- La salida se pide como JSON y se valida con zod; si no valida o no pasa el validador del
  trace, se reintenta antes de caer a texto plano.

**Idiomas**: un guion por idioma (`guion.es.md`, `guion.en.md`) sobre la misma simulación y
el mismo montaje. Los rótulos y el contador de días viven en una tabla de cadenas por
idioma. El audio y la timeline son por idioma porque cambian las duraciones.

## 7. Kit de escenas

Como todos los vídeos son vistas del mismo tipo de simulación, no hacen falta decenas de
escenas. Hacen falta cinco, bien hechas, parametrizadas:

| Escena | Para qué | Props clave |
|---|---|---|
| `title_card` | Gancho inicial | título, subtítulo |
| `town_overview` | El plano general: pueblo, agentes coloreados por estado, contador de días y marcador | `simRange`, cámara, foco |
| `agent_follow` | Seguir a un individuo (el paciente cero, una superviviente) | `agentId`, `simRange` |
| `stat_chart` | Gráficas de los agregados (sanos / infectados / muertos) | métrica, `simRange`, tipo |
| `map_macro` | Alejar la cámara para enseñar frentes de expansión | `simRange` |

Contrato de escena:

```ts
interface SceneDef<P> {
  props: ZodSchema<P>;
  minDuration?: (p: P) => number;
  setup(ctx: SceneCtx, props: P): Promise<SceneRuntime>;
}

interface SceneRuntime {
  render(filmT: number, simT: number, props: P, cues: ResolvedCue[]): void;
  resize(w: number, h: number): void;
  dispose(): void;
}
```

`render` recibe los dos tiempos ya resueltos: no vuelve a consultar el mapeo. `SceneCtx`
entrega resolución, `rng(seed)` determinista, cargador de assets que hay que esperar antes
del frame 0, y acceso de lectura al trace. El mismo módulo corre en el preview del navegador
y en el render headless; sólo cambia quién llama a `render`.

Nota de rendimiento: los 5.000 agentes se dibujan con un `InstancedMesh`. Subir 5.000
matrices por frame son ~320 KB, trivial; si alguna vez molesta, las posiciones se pueden
subir a una textura `Float32` y hacer la transformación en el vertex shader.

## 8. Audio: voz, música y efectos

**Mezclar en Node sobre PCM, no en ffmpeg.** Ya tenemos los buffers decodificados y los
tiempos por palabra, así que colocar cada segmento en su offset en **muestras** es exacto y
reproducible; un `filter_complex` reintroduce redondeos y ataría el resultado a la versión
ffmpeg instalada.

1. **Voz**: cada segmento al offset exacto de su plano. Sin solapes: la timeline ya sumó la
   cola.
2. **Música**: una pista por acto, con elección en el guion. El ducking es determinista: ya
   sabemos por los `words` qué intervalos exactos tienen voz, así que se aplica una rampa
   (ataque/hold/release ~150 ms) en lugar de un sidechain dinámico.
3. **SFX**: tabla `event.type → { sfx, gain }` y un limitador de densidad (máximo un SFX
   cada N segundos, prioridad por `importance`) para que un brote de 400 muertes no dispare
   400 sonidos.
4. **Loudness**: -14 LUFS integrados, estándar de YouTube, con `ffmpeg -af loudnorm` en el
   master, no en la mezcla.
5. **Codificación**: una pasada a AAC 48 kHz ~256 kbps.

**De dónde salen los assets.** ElevenLabs también genera música (900 créditos/minuto) y
efectos (200 créditos por generación, ~3.000 por unos 15 efectos). Se generan **una vez**,
se guardan en `assets/music/` y `assets/sfx/`, se reutilizan en todos los vídeos y no
arrastran dudas de licencia. Es la opción por defecto; una biblioteca local con licencia
explícita también vale, pero añade un problema legal a cada vídeo.

## 9. Render: medido, no supuesto

El spike de la Fase 0 (`spikes/headless-render/FINDINGS.md`) midió la máquina real con una
escena representativa: 5.000 cubos instanciados + 420 mallas, 316 draw calls, 1920×1080.

**Veredicto: 30 minutos de vídeo son viables.** 54.000 frames:

| | ms/frame | 54.000 frames |
|---|---:|---|
| Render puro + lectura de píxeles | 4,0 | — |
| Camino A: `page.screenshot()` PNG | 60,1 | ~54 min |
| **Camino B: `toBlob` → base64 → ffmpeg** | **20,0** | **~20 min con 1 worker** |
| Camino B completo con x264 (150 frames reales) | 22,5 | ~20–28 min |
| SwiftShader forzado (camino B) | 72,0 | ~65 min |

- La escena cuesta ~1 ms. El 95% del tiempo es **codificar el PNG** (11,5 ms) y moverlo
  (base64 1,6 ms + transferencia 5,7 ms). Lo que hay que optimizar no es el render.
- **Camino B gana por 3×** y además es determinista. `page.screenshot()` queda descartado.
- **4 workers** con rangos disjuntos y un ffmpeg cada uno: 3,4× en captura y 2,3× con
  codificación → **~12 min** para 54.000 frames. El cuello pasa a ser x264, así que el
  quinto y el sexto worker ya no escalan.
- La GPU aparece de verdad: `ANGLE (AMD, AMD Radeon RX 9070 XT (0x00007550) Direct3D11
  vs_5_0 ps_5_0, D3D11)`. Con `--disable-gpu` cae a SwiftShader, 3,6× más lento.
- **Consecuencia**: no hace falta WebCodecs. La paralelización por planos sí, pero por
  comodidad de iteración más que por necesidad.

**Renderer explícito**, que es lo que hace el frame reproducible. El spike lo verificó con
SHA-256 de los píxeles, repitiendo el frame y saltando 90 → 0 → 90:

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

Dos avisos que salen de ahí:

- `antialias: false` está puesto por el spike, no por preferencia. Hay que comprobar si el
  MSAA del navegador es determinista antes de activarlo; si no lo es, el suavizado se hace
  a mano (supersampling 2× → 4× frames, o un post-proceso). No dar por hecho que el MSAA
  es seguro.
- El lanzamiento por defecto de Playwright en Chrome 159 ya usó la GPU real. Los flags
  (`--use-angle=d3d11`, `--ignore-gpu-blocklist`, `--enable-gpu`, `--disable-gpu-sandbox`)
  se ponen igualmente, porque el default no es contrato.
- Siguen haciendo falta los de texto y color: `--force-color-profile=srgb`,
  `--force-device-scale-factor=1`, `--disable-lcd-text`, `--font-render-hinting=none`, más
  `await document.fonts.ready`.

**Paralelización**:

- se renderiza **por planos**, cada uno a su propio MP4 **sin audio**, todos con los mismos
  parámetros de códec y concatenados con `-f concat -c copy`;
- el audio se muxa **una sola vez al final** (`-c:v copy -c:a aac`), porque la pista ya está
  mezclada entera en Node. Así desaparece de raíz cualquier desincronía por segmentos;
- cada worker es un proceso con su Chrome y su ffmpeg, y se reparten planos;
- cada plano deja un marcador con hash de su contenido, para que un render interrumpido se
  reanude sin repetir trabajo;
- los frames van por stdin a ffmpeg, **nunca a disco**: 54.000 PNG a 1080p serían ~39 GB.

**Bucle de iteración** (importante con vídeos de 30 minutos): no se puede esperar una hora
para ver si un plano está bien encuadrado.

- `storyboard` — un frame por plano, PNG: revisar el montaje completo en segundos.
- `render --planos 12-14` — un trozo de 1 minuto con su audio: revisar ritmo y sincronía.
- `render` — el vídeo entero.

**Master**: H.264 High, `yuv420p`, bt709, `-crf 16`, `-preset slow`, `-movflags +faststart`,
GOP 60. El MP4 de prueba salió con 150 frames decodificables, 5,00 s exactos y `moov` antes
de `mdat`. ~3,2 GB por vídeo de 30 min a crf 16.

## 10. Voces: local gratis o ElevenLabs de pago

La voz es el sonido de un canal, así que la decisión tiene tres ejes: **calidad**,**licencia** y **timings por palabra** (la sección 4 los necesita para anclar la animación).
El coste es el cuarto eje, y resulta ser el menos decisivo de los cuatro.

### 10.1 Lo que hay en local (2026)

| Modelo | Licencia de pesos | Idiomas | Timings por palabra | Notas |
|---|---|---|---|---|
| **Kokoro-82M** | Apache-2.0 | 8 (incl. español) | **Nativos** (duración por token) | 82 M de parámetros, corre en CPU; sólo 3 voces en español |
| Qwen3-TTS | Apache-2.0 | 10 | No | 0,6 B / 1,7 B; clona con 3 s de audio y permite dirigir la entrega; pide GPU |
| Pocket TTS | CC-BY-4.0 | 7 | No | 100 M; clonación en CPU; exige atribución |
| Piper | Motor GPL-3.0, voces una a una | 40+ | Parcial | Pensado para dispositivos; locución plana |
| XTTS-v2 | Non-commercial | 17 | No | **No sirve para monetizar** |
| F5-TTS, ChatTTS | CC-BY-NC | 2 | No | **No sirven para monetizar** |
| Chatterbox | MIT | 23 | No | Proyecto retirado y salida con watermark |
| VibeVoice | MIT, uso de investigación | EN/ZH | No | El propio autor desaconseja producción |

Dos filtros eliminan media lista de golpe:

- **Licencia.** XTTS-v2, F5-TTS, ChatTTS y Fish Audio tienen pesos no comerciales: en un
  canal monetizado no se usan por buena que sea la voz. Los que sí valen son Kokoro,
  Qwen3-TTS y Pocket TTS. Cuidado también con los alineadores: el MMS forced aligner de
  Meta es CC-BY-NC; si hiciera falta alinear, va con alternativa MIT.
- **Timings.** Nuestro diseño ancla la animación a palabras. **Kokoro los da de fábrica**:
  su cabeza de duración decide cuántos frames de audio recibe cada token, así que los
  tiempos por palabra salen junto al audio, sin un segundo modelo. El paquete de Python los
  expone (`start_ts`/`end_ts`) y hay builds ONNX que publican `pred_dur` para
  `transformers.js`/`kokoro-js`, es decir, **desde Node sin Python**. Los demás modelos
  obligarían a añadir un alineador forzado (Whisper, wav2vec2) y a heredar sus errores.

### 10.2 Dónde duele la calidad

Con honestidad, porque condiciona el resultado:

- Kokoro es muy bueno para su tamaño y suele superar a voces de nube de gama media en
  pruebas a ciegas, pero no iguala a los modelos insignia de ElevenLabs en locución larga.
- **En español trae tres voces y son más flojas que las inglesas.** Para un canal en español
  éste es el punto débil real, no el precio.
- Sin emoción bajo control: lee bien, pero no actúa. En un formato de simulación narrada una
  voz plana aguanta; en un relato dramático, no.
- El hardware es un problema menor: Kokoro en CPU va varias veces más rápido que tiempo real
  y son minutos para un vídeo de 30 minutos. Nada de pelear con ROCm en Windows por una
  RX 9070 XT.

### 10.3 El coste real (y por qué no es donde se decide)

ElevenLabs por API **se factura en dólares**: del orden de 0,04 $ por 1.000 caracteres en
Flash y 0,08 $ en los modelos grandes. Un guion de 25.000 caracteres cuesta **1–2 $**.
Lo caro de ElevenLabs no es el consumo, es el plan mensual si quieres audio sin pérdida
(Pro) o clonar voz (Creator en adelante).

| | Kokoro local | ElevenLabs Flash | ElevenLabs multilingual v2 |
|---|---|---|---|
| Coste por vídeo de 25 min | 0 € | ~1 $ | ~2 $ |
| Calidad en inglés | buena | muy buena | excelente |
| Calidad en español | floja (3 voces) | buena | muy buena |
| Timings por palabra | nativos | sí | sí |
| Cuota o límite | ninguno | créditos o $ | créditos o $ |
| Audio sin pérdida 44,1 kHz | sí | sólo plan Pro | sólo plan Pro |

### 10.4 Recomendación: proveedor intercambiable, local para iterar

`src/tts/` define una interfaz con dos implementaciones (`elevenlabs`, `kokoro`) y la
timeline no sabe cuál se usó: las dos devuelven audio + `words[]`. Cambiar de proveedor no
toca ni una escena, porque los planos se re-anclan solos a las palabras nuevas.

Reparto de trabajo natural:

- **Borradores y validación con Kokoro.** Gratis e ilimitado: rescribir el guion veinte
  veces, oír cómo suena y comprobar la sincronía es el bucle que más se repite y el que
  más sufre con cuota.
- **Máster publicado con ElevenLabs** si el español de Kokoro no convence: 1–2 $ por vídeo
  o los créditos del plan. Es una bandera: `--voz kokoro|elevenlabs`.

Lo que no hay que hacer es construir el vídeo entero colgado de un proveedor: es lo que
convertiría cambiar de voz en una tarde.

**Decisión provisional**: empezar 100 % con Kokoro, que además no depende de ninguna clave,
y decidir con dos muestras del guion real si el máster vale el dólar de ElevenLabs.

### 10.5 Operativa de ElevenLabs (si se usa)

- **1 crédito = 1 carácter**; ~1.000 caracteres ≈ 1 minuto de voz. Los modelos Flash/Turbo
  por API cuestan **0,5 crédito/carácter**.
- Un vídeo de 20 minutos ≈ **20.000–25.000 caracteres**. Con la caché puesta eso se paga
  una vez; las re-renderizaciones no pagan nada.
- Planes: Free 10k, Starter 30k, **Creator 121k** (~121 min de voz al mes), Pro 600k.
- **PCM 44,1 kHz sin pérdida requiere plan Pro**; por debajo, `mp3_44100_192` (Creator) o
  `mp3_44100_128`. El cliente pide lo mejor que permita el plan y lo registra en la clave
  de caché.
- `model_id`: `eleven_multilingual_v2` es el más estable en locución larga (límite 10k
  caracteres); `eleven_flash_v2_5` cuesta la mitad; `eleven_v3` es más dramático pero limita
  a 5k. Se elige por vídeo, no en código. Verificar en vivo qué modelos devuelven
  `alignment` con `with-timestamps`.
- `voice_settings` (`stability`, `similarity_boost`, `style`, `speed`) entra en la caché:
  cambiar `speed` es audio nuevo.
- La clave va en `ELEVENLABS_API_KEY` (entorno), nunca en un archivo versionado.
- `doctor` valida la clave con `GET /v1/user/subscription`, que además informa de los
  **créditos que quedan**; y lista voces con `GET /v1/voices`.
- La voz es una decisión de marca, no de código: se eligen 1–2 `voice_id` y se fijan en la
  configuración del proyecto.

**Caché**: clave `sha256(provider + model + voice_id + voice_settings + output_format + text)`,
con `audio.pcm` + `alignment.json` al lado. El CLI informa en cada paso de cuántos
caracteres nuevos ha sintetizado, para que el coste nunca sea una sorpresa.

## 11. Estructura de repo

```
src/
  core/        tipos y esquemas (zod) de trace, guion y timeline; PRNG; mapeo film↔sim
  sim/         simulación del pueblo + reglas (no depende de nada más)
  script/      idea + trace → guion.md (DeepSeek), validación del guion contra el trace
  tts/         proveedores (kokoro | elevenlabs), caché, alignment → palabras
  audio/       mezcla PCM, ducking, SFX, loudness
  engine/      contrato de escena, registro, frame clock
  scenes/      title_card, town_overview, agent_follow, stat_chart, map_macro
  render/      driver Playwright, captura, ffmpeg, concat, reanudación
  cli.ts       doctor | sim | script | tts | timeline | storyboard | render | thumb | subs
  studio/      preview en navegador (Vite) que reutiliza engine + scenes
videos/<slug>/
  idea.md  guion.es.md  trace/  cache/  timeline.es.json  out/
assets/
  music/  sfx/  fonts/
```

Comandos mínimos desde el principio: `doctor`, `sim`, `script`, `tts`, `timeline`,
`storyboard`, `render --planos a-b`, `render`.

## 12. Guardas y pruebas (automáticas, no por disciplina)

- **Lint de pureza** en `src/sim/**` y `src/scenes/**`: falla si aparecen `Math.random`,
  `Date.now`, `performance.now`, `THREE.Clock`, `requestAnimationFrame`.
- **Test de simulación**: dos ejecuciones de `sim` con el mismo seed producen el mismo hash
  de `trace/`.
- **Test de repetibilidad del render**: el frame N dos veces → mismo SHA-256.
- **Test de independencia del orden**: renderizar N, 0, N da el mismo N.
- **Validación del guion**: días y cifras mencionados existen en el trace; escenas y props
  válidos; duración total en rango.

Estas cinco son el seguro contra el bug más caro del proyecto: una animación o una
simulación que "casi siempre" sale bien.

## 13. Riesgos

| Riesgo | Impacto | Mitigación |
|---|---|---|
| Captura demasiado lenta a 54.000 frames | Render de horas | Paralelizar por planos desde el primer día; WebCodecs si el spike lo pide |
| Simulación no determinista | El trace y el vídeo no coinciden | PRNG sembrado, orden total, test de hash |
| El LLM inventa hechos | Vídeo que dice algo que no pasó | Validación del guion contra el trace antes del TTS |
| Créditos agotados a mitad de proyecto | Bloqueo | Caché agresiva + recuento de caracteres + cuota mensual a la vista |
| Deriva de audio | Sincronía perdida | Offsets en muestras; audio muxado una sola vez al final |
| 108 MB de snapshots × vídeos | Disco | Borrar `trace/` regenerable o comprimir; medir tras el spike |
| Vídeo largo agota el contexto WebGL | El render muere a mitad | Un Chrome por plano, `dispose()` obligatorio, reanudación por planos |
| Texto/rótulos distintos entre máquinas | Renders no comparables | Flags de fuente y color, `document.fonts.ready` |
| Assets de música sin licencia | Problema de monetización | Generarlos con ElevenLabs una vez y reutilizarlos |

## 14. Fases

- **Fase 0 — spike de rendimiento** (hecha): ver §9. Viable, camino B y renderer explícito.
- **Fase 1 — la simulación del pueblo** (hecha): `src/sim` con 100 días y 5.000 habitantes
  en 3,5 s, trace de 103 MB, determinista y con test de hash. El trazado por defecto
  (`seed 7`) da la historia: paciente cero el día 0, primer mordisco el día 6, primera
  muerte el día 12, toque de queda el día 57, los distritos cayendo del 94 al 95 y 323
  supervivientes al final de los 100 días.
- **Fase 2 — voz y montaje**: `tts` con caché, `timeline`, mapeo film↔sim, y un MP4 con
  audio de verdad aunque el vídeo sea un marco de color.
- **Fase 3 — `town_overview` con datos reales**: 5.000 agentes instanciados, contador de
  días, marcador, gráficas. El primer vídeo que se parece al producto.
- **Fase 4 — guion por IA y validación**: idea → trace → guion → TTS → montaje, con el
  validador de alucinaciones.
- **Fase 5 — audio completo**: música generada, tabla de SFX por tipo de evento, ducking,
  loudnorm.
- **Fase 6 — escala y publicación**: render paralelo, reanudación, `storyboard`,
  subtítulos SRT, miniatura, capítulos para la descripción.

## 15. Entrega v1: primer vídeo completo

`videos/zombi-100-dias/out/zombi-100-dias.mp4` — **5:05**, 1920×1080, 30 fps,
H.264 High bt709 + AAC 48 kHz estéreo (loudnorm a -14 LUFS), 298 MB.

Un solo comando: `node src/cli.ts video --slug zombi-100-dias`. Dentro caben las cinco
etapas: trace ya existente, guion con DeepSeek (19 bloques narrados), 19 voces Kokoro,
timeline de 305 s con su mapeo film↔sim, mezcla de audio y 9.150 frames.

### Decisiones que estaban abiertas y así quedaron

| Decisión | Valor |
|---|---|
| Idioma y voz | Español, `ef_dora` de Kokoro, velocidad 1,0 |
| Montaje | Regla determinista: fronteras en los días con evento importante, bloques de ≤ 7 días |
| Música y SFX | Sintetizados por código (no hay clave de ElevenLabs) |
| Resolución | 1920×1080 a 30 fps |
| Duración | 5:05 (objetivo: 5 min) |

### Lo que se aprendió implementando (no estaba en el diseño)

- **Kokoro en español funciona, pero no por la puerta oficial.** `kokoro-js` limita su
  fonemizador a inglés y su wasm no trae los diccionarios; `@echogarden/espeak-ng-emscripten`
  sí los trae (22,9 MB) y sus fonemas IPA entran directos en el tokenizador de Kokoro. Esa
  es la vía que usó el vídeo, en Node y sin Python.
- **Timings por palabra**: los del vídeo salen de los eventos de palabra de espeak
  reescalados a la duración real de Kokoro. El spike midió que el reparto proporcional
  tendría 0,12-0,21 s de error medio y que el timing nativo del ONNX con `pred_dur` tiene
  menos de 43 ms en las 8 muestras probadas. Queda pendiente cambiar a `pred_dur`.
- **`q8` contra `fp32`**: el spike midió RTF ~2,0× con q8 y ~6,3-7,3× con fp32. Este vídeo
  se hizo con q8 (~3 min de voz); con fp32 sería tres veces más rápido.
- **DeepSeek y los modelos de razonamiento**: 21 párrafos en una sola llamada no caben
  (se gasta todo `max_tokens` razonando y el JSON llega cortado). El vídeo salió con tandas
  de 3 bloques y con `deepseek-flash` primero, que razona mucho menos.
- **Render real**: 60 fps de media (16,7 ms/frame), bastante mejor que el pico de 50 fps
  del spike. Los 9.150 frames salieron en ~2,5 min.
- **Dos trampas de color en el canvas**: con `outputColorSpace = SRGBColorSpace` los colores
  de vértice se interpretan como lineales (pasarlos en sRGB los lava hasta el blanco); y
  con `AdditiveBlending` miles de puntos superpuestos se saturan a blanco, con lo que deja
  de verse lo que importa: la mezcla de estados.

### Problemas conocidos, para la siguiente vuelta

1. **El borde del mundo**: los vecinos que huyen se acumulan contra ±149 y se ve una línea
   de puntos en el encuadre. Se arregla en la simulación acotando el objetivo de huida,
   pero eso cambia la dinámica y obliga a re-ajustar el arco y regenerar el guion.
2. **Timings estimados**: pasar a `pred_dur` del ONNX con timestamps.
3. **Música y SFX procedurales**: cumplen y no dependen de licencias, pero no compiten con
   un catálogo. Con clave de ElevenLabs se generan una vez y se guardan en `assets/`.
4. **El validador no comprueba las cifras**: revisa escenas, props y longitudes, pero no
   que los números del texto existen en el trace. En este vídeo el modelo los respetó, pero
   eso sigue siendo fe ciega.
5. **El guion se escribe con tandas de 3 bloques porque el modelo de razonamiento se pasa**;
   con un modelo sin razonamiento o con un presupuesto mayor de salida se podría hacer de
   una vez.

## 16. Lo que falta decidir

1. **Montaje**: ¿confirmas que el reparto de planos lo decide una regla determinista sobre
   los eventos y el LLM sólo redacta la narración? La alternativa es pedirle los rangos de
   simulación por plano (`simRange`) y revisarlos siempre a mano, porque entonces el montaje
   deja de ser reproducible.
2. **¿Empezamos 100 % con Kokoro en local** y dejamos ElevenLabs para el máster? Conviene
   escuchar dos muestras del guion real en español antes de decidir; para eso hace falta tu
   clave de ElevenLabs o el modelo de Kokoro descargado.
3. **Plan real de ElevenLabs y créditos disponibles**, para saber si podemos pedir PCM sin
   pérdida o nos quedamos en `mp3_44100_192`.
4. **Voz**: ¿voz de biblioteca o clonada? (clonar requiere Creator+). En inglés, ¿la misma
   voz o distinta? En Kokoro, ¿cuál de las tres voces españolas?
5. **Resolución**: asumo 1920×1080. Si quieres 4K o verticales (Shorts) hay que calibrar
   antes el presupuesto de frames; los Shorts 9:16 son otro formato de escena.
6. **Nombre del proyecto y nombre de la carpeta de cada vídeo** (hoy el repo se llama
   `youtube-test`).
7. **Reglas de la simulación**: qué tan explícito es el contagio (probabilidad por
   contacto, cuarentenas, huida). El LLM no debe inventarlas, y de ellas depende que la
   historia sea buena.
