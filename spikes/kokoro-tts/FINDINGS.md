# Spike: Kokoro-82M desde Node (timings por palabra)

Fecha: 2026-12-28. Máquina: Windows, Node v26.15.0, 16 núcleos lógicos, 31 GB RAM, AMD RX 9070 XT. Todo lo de este spike vive en `spikes/kokoro-tts/`.

## Veredicto

**Sí sirve, y con timings nativos por palabra desde Node, sin Python.**

- El modelo ONNX parchado `shawnahmed/Kokoro-82M-v1.0-ONNX-timestamped` expone como segunda salida `pred_dur` (frames de audio por token). Los timings salen de ahí en la misma pasada que el audio.
- La ruta práctica en esta máquina es **fp32** (`onnx/model.onnx`, 325,5 MB): **~6,3–7× tiempo real en CPU**. Con `q8` (92,4 MB) baja a ~2×, así que no compensa el ahorro de descarga.
- Un guion de 25.000 caracteres tarda **~3,8–3,9 minutos de reloj** en generar **24–27 minutos de audio** (sin contar la carga única del modelo, ~0,6–1,1 s).
- Verificado sobre 8 muestras (3 voces españolas × 2 frases + 1 voz inglesa × 2 frases): timings monótonos, última palabra termina antes del final del audio, y la suma de duraciones de token coincide con la longitud real del WAV con **0 muestras de desfase**.

## API, versiones y cómo se ejecutó

| Paquete / modelo | Versión | Licencia | Uso |
|---|---|---|---|
| `shawnahmed/Kokoro-82M-v1.0-ONNX-timestamped` | repo HF (base `onnx-community/Kokoro-82M-v1.0-ONNX`, base `hexgrad/Kokoro-82M`) | Apache-2.0 (pesos) | Modelo ONNX con salida extra `pred_dur` |
| `kokoro-js` | 1.2.1 | Apache-2.0 | Carga del modelo/tokenizer, packs de voces incluidos, wrapper `KokoroTTS` |
| `@huggingface/transformers` | 3.8.1 | Apache-2.0 | Runtime ONNX / tokenizer (`onnxruntime-node` 1.21.0, MIT) |
| `phonemizer` | 1.2.1 | Apache-2.0 | G2P inglés (solo trae datos de eSpeak NG en inglés) |
| `@echogarden/espeak-ng-emscripten` | 0.3.5 | GPL-3.0 | G2P español con eSpeak NG completo (WASM, datos de todos los idiomas) |
| `ffmpeg-static` | 5.3.0 | GPL-3.0-or-later | Solo para remuestrear 24 kHz → 48 kHz y escribir WAV; las duraciones se miden por número de muestras |

Detalles de la API usada:

```js
import { KokoroTTS } from 'kokoro-js';
import { env } from '@huggingface/transformers';

env.cacheDir = './.cache';
const tts = await KokoroTTS.from_pretrained(
  'shawnahmed/Kokoro-82M-v1.0-ONNX-timestamped',
  { dtype: 'fp32', device: 'cpu' },
);
const enc = await tts.tokenizer(phonemes, { truncation: true });
const out = await tts.model({
  input_ids: enc.input_ids,
  style: new Tensor('float32', voicePack.slice(offset, offset + 256), [1, 256]),
  speed: new Tensor('float32', [1], [1]),
});
// out.waveform  -> Float32Array a 24 kHz
// out.pred_dur  -> Float32, 1 valor entero por token de input_ids
```

La salida `pred_dur` **se pierde si se usa `tts.generate()`** de kokoro-js (solo devuelve `waveform`); hay que llamar a `tts.model(...)` directamente. No se usó Python en ningún momento.

### Nota importante: kokoro-js 1.2.1 no soporta español de fábrica

1. Su mapa `VOICES` solo lista 28 voces inglesas y `generate()` rechaza `ef_dora`, `em_alex` y `em_santa`.
2. El paquete `phonemizer` que usa kokoro-js **solo incluye datos de eSpeak NG para inglés** (`ke = ["en"]`); `phonemize(text, "es")` lanza `Invalid language identifier`.
3. `kokoro-js` además fija el idioma a `en-us`/`en` según la primera letra de la voz.

Solución de este spike: usar `@echogarden/espeak-ng-emscripten` para el G2P español (mismo camino que `misaki.espeak.EspeakG2P(language="es")` en Python: eSpeak NG con voz `es`, puntuación preservada por troceado, uniones `tʃ→ʧ`, `dʒ→ʤ`, y sin los post-procesados ingleses), cargar el pack `voices/<voz>.bin` que ya viene dentro de `kokoro-js` (los 54 packs están en el paquete, incluidos los 3 españoles), y llamar al modelo directamente. Para inglés se replicó el pipeline de kokoro-js (`phonemizer` + post-procesado) y se comprobó que los fonemas coinciden exactamente con `tts.stream(...)`.

Consecuencia de licencia a revisar antes de distribuir el CLI: el G2P español de esta ruta depende de `@echogarden/espeak-ng-emscripten` (GPL-3.0), igual que `ffmpeg-static`; los pesos de Kokoro son Apache-2.0.

## Descarga y ficheros

Repositorio usado: `shawnahmed/Kokoro-82M-v1.0-ONNX-timestamped` (incluye el parche `pred_dur` en `model.onnx`, `model_quantized.onnx`, `model_q4.onnx`, `model_q4f16.onnx`; el resto de variantes son copias del export base).

Ficheros que hay que traer:

| Fichero | Tamaño | Notas |
|---|---:|---|
| `config.json` | 44 B | `{"model_type": "style_text_to_speech_2"}` |
| `tokenizer.json` | 3.497 B | vocab de 115 tokens (caracteres IPA + puntuación + espacio + `$`) |
| `tokenizer_config.json` | 113 B | |
| `onnx/model.onnx` | **325.532.346 B** (~310,4 MiB) | fp32, el recomendado |
| `onnx/model_quantized.onnx` | **92.361.230 B** (~88,1 MiB) | q8, solo usado para comparar velocidad |
| `voices/*.bin` | 522.240 B cada uno | 54 voces; ya vienen dentro de `kokoro-js` (28,2 MB en total), no se descargan aparte |

Caché local de este spike (`.cache/`, ignorada por git): **417.897.230 B (~398,5 MiB)** con fp32 + q8. `node_modules/` del spike: ~533,6 MB (lo más pesado: `onnxruntime-node` 218 MB, `onnxruntime-web` 94 MB —lo arrastra transformers.js aunque no se use—, `ffmpeg-static` 83 MB, `@huggingface/transformers` 48 MB, `kokoro-js` 30 MB, `espeak-ng-emscripten` 25 MB).

No se descargó el modelo base sin parchear `onnx-community/Kokoro-82M-v1.0-ONNX`; el README del repo parchado indica que el `waveform` es idéntico bit a bit al export base.

Sample rate nativo del modelo: **24.000 Hz**, mono. Cada frame de `pred_dur` son **600 muestras = 0,025 s**. La longitud del waveform es exactamente `sum(pred_dur) * 600` muestras. Los WAV de `samples/` están convertidos a **48.000 Hz, mono, PCM 16 bits**; en `samples/native-24k/` están las copias nativas a 24 kHz.

## Timings por palabra: cómo se obtuvieron y verificación numérica

`pred_dur` tiene la misma longitud que `input_ids` (`1 BOS + caracteres de fonemas + 1 EOS`), y cada valor es un número entero de frames (25 ms) asignado a ese token por la cabeza de duración del modelo. Para cada palabra:

1. Se sitúa cada carácter del string de fonemas en su token (`input_ids[k+1]`, verificando que coincide con el id del vocab).
2. `start` = frames acumulados antes de su primer fonema × 0,025 s; `end` = frames acumulados tras su último fonema × 0,025 s.
3. La puntuación final (`doce,`, `noche.`) se excluye del span de la palabra: sus frames actúan de pausa. Los espacios también ocupan frames propios y son el hueco entre palabras.
4. No se aplica el ajuste de `-3` frames al BOS que hace el paquete Python `kokoro` en `join_timestamps`: con eso el primer token empezaría ~58 ms antes del inicio real del sonido en nuestras muestras; sin ajuste el inicio predicho cae a ~17 ms del primer sample con energía.

Resultados sobre las 8 muestras generadas (`report.json` tiene las palabras con tiempos de cada una):

| Muestra | Audio (s) | Palabras | Monótono | Última palabra < fin audio | Desfase frames↔audio | Hueco final | Inicio 1ª palabra vs onset real |
|---|---:|---:|:---:|:---:|---:|---:|---:|
| `es_ef_dora_dia12` | 5,475 | 15 | sí | sí | 0 muestras | 0,100 s | +17,0 ms |
| `es_ef_dora_pueblo` | 4,350 | 12 | sí | sí | 0 muestras | 0,100 s | −8,0 ms |
| `es_em_alex_dia12` | 5,500 | 15 | sí | sí | 0 muestras | 0,100 s | +17,0 ms |
| `es_em_alex_pueblo` | 4,375 | 12 | sí | sí | 0 muestras | 0,100 s | +17,0 ms |
| `es_em_santa_dia12` | 5,525 | 15 | sí | sí | 0 muestras | 0,100 s | +16,8 ms |
| `es_em_santa_pueblo` | 4,400 | 12 | sí | sí | 0 muestras | 0,100 s | +16,7 ms |
| `en_af_heart_day12` | 5,650 | 13 | sí | sí | 0 muestras | 0,175 s | +16,8 ms |
| `en_af_heart_town` | 4,600 | 11¹ | sí | sí | 0 muestras | 0,175 s | +43,6 ms |

- **Monótono**: 8/8 con `start` creciente y sin solapes (`start_i >= end_{i-1}`); además los inicios son estrictamente crecientes.
- **Última palabra antes del final**: 8/8; el hueco final es la puntuación final + los frames de EOS (0,100 s en español, 0,175 s en inglés).
- **Desfase suma de tokens ↔ audio**: `sum(pred_dur) * 600 - waveform.length = 0` muestras en las 8 muestras (0,000 s). No es una aproximación: el vocoder renderiza exactamente los frames que predice `pred_dur`.
- **Onset real**: comparando el inicio predicho de la primera palabra con el primer sample del WAV que supera 0,01 de amplitud, el error va de −8 ms a +43,6 ms (la mayoría ~+17 ms, menos de 1 frame de 25 ms). La palabra empieza a sonar cuando dice el timing.
- **Frames**: todos los valores de `pred_dur` son enteros (sin fracciones).
- **BOS/EOS**: el primer token (BOS) ocupa el silencio inicial (0,200–0,225 s en español; 0,350 s en inglés); EOS y la puntuación final cierran el audio.
- ¹ En `en_af_heart_town` eSpeak inglés fusiona `for a` en un solo grupo (`fɚɹə`): salen 11 grupos fonéticos para 12 palabras del texto. El tiempo del grupo fusionado es correcto; para anclar cues por índice de palabra del guion habría que resolver esa correspondencia (en español las 6 muestras sí cuadran palabra a palabra).

Ejemplo de timings nativos (`es_ef_dora_dia12`, audio 5,475 s):

```text
El       0.225–0.300     día      0.350–0.550     doce     0.600–1.025
el       1.100–1.175     hospital 1.200–1.675     deja     1.725–1.975
de        2.000–2.050     responder 2.075–2.925   Nadie    3.075–3.375
sabe     3.425–3.675     cuántos  3.725–4.200     han      4.250–4.375
muerto   4.425–4.700     esta     4.725–4.950     noche    5.000–5.375
```

Comparación con el reparto proporcional por caracteres (la alternativa si no hubiera `pred_dur`): usando el **nativo** como referencia, repartir la duración del chunk entre caracteres tiene un error medio de **0,115–0,211 s** por palabra y un error máximo de **0,225–0,372 s** en estas frases (p. ej. en `es_ef_dora_dia12`: media 0,150 s, máximo 0,263 s; en `en_af_heart_day12`: media 0,211 s, máximo 0,354 s). No hace falta usar esa alternativa: los timings nativos se obtienen en Node.

Observación de consistencia entre dtypes: `q8` y `fp32` dan la misma duración total (219 frames = 5,475 s en la frase ES), pero la distribución fina de `pred_dur` cambia ligeramente: los inicios de palabra difieren hasta **50 ms** (2 frames). Hay que usar los timings de la misma pasada/dtype que generó el audio; el waveform de `q8` y `fp32` no es idéntico. Dentro de un mismo dtype el resultado es determinista bit a bit (SHA-256 idéntico en las 3 repeticiones de los scripts de 3.000 caracteres y en las repeticiones de la frase corta ES/EN; `bench.json` lo registra con `deterministic: true`).

## Velocidad en CPU (16 núcleos lógicos, sin GPU)

Medido con `bench.mjs` (modelo ya cargado, `speed=1`, `maxChars=320` para trocear por frases, `dtype=fp32`). RTF = segundos de audio generado / segundo de reloj; >1 es más rápido que tiempo real.

| Prueba | Audio generado | Reloj (mediana) | RTF |
|---|---:|---:|---:|
| Frase ES (85 car., `es_ef_dora_dia12`) | 5,475 s | 0,819 s (0,749–0,823) | **6,68×** (6,65–7,31) |
| Frase EN (81 car., `en_af_heart_day12`) | 5,650 s | 0,818 s (0,795–0,914) | **6,91×** (6,18–7,10) |
| Guion ES de **2.997 caracteres** (11 chunks) | 173,525 s (2,89 min) | **27,66 s** (27,47–28,46) | **6,27×** (6,10–6,32) |
| Guion EN de **2.950 caracteres** (11 chunks) | 187,675 s (3,13 min) | **27,10 s** (26,17–29,81) | **6,93×** (6,30–7,17) |

Extrapolación lineal a un guion de **25.000 caracteres**:

- **Español**: ~**230,7 s (~3,85 min) de reloj** → **1.447,5 s = 24,1 min de audio**. Con la carga del modelo (~0,6–1,1 s) una sola vez: ~231,4 s.
- **Inglés**: ~**229,6 s (~3,83 min) de reloj** → **1.590,5 s = 26,5 min de audio**.

Coste de carga: desde caché en disco ~0,61–1,11 s (fp32). La primera descarga del modelo fp32 tardó ~53 s (incluye 325,5 MB). No se midió el coste de cold start de ORT separado del load; es despreciable frente a los minutos del guion.

**q8 vs fp32 en esta CPU**: con `q8`, sintetizar la frase ES de 5,475 s tarda 2,72–2,75 s (RTF **~2,0×**), ~3,4× más lento que fp32. Probar hilos de ORT en q8 no mejora: auto ~2,0×, 8 hilos ~2,05×, 16 hilos ~1,91×. Por eso el spike usa fp32.

**Extra DirectML**: `onnxruntime-node` 1.21.0 trae `DirectML.dll`; crear la sesión con `executionProviders: ['dml']` funciona, pero la inferencia falla en `/encoder/F0.1/pool/ConvTranspose` con error 0x80070057 (parámetro incorrecto). No es una ruta trivial; no se investigó más. No hace falta: CPU fp32 va a ~6–7× tiempo real.

## Voces disponibles

Españolas (las únicas 3 del repo para `e`):

| Voz | Género | Idioma | Pack |
|---|---|---|---|
| `ef_dora` | femenina | es | `kokoro-js/voices/ef_dora.bin` |
| `em_alex` | masculina | es | `kokoro-js/voices/em_alex.bin` |
| `em_santa` | masculina | es | `kokoro-js/voices/em_santa.bin` |

Inglesa de referencia usada: `af_heart` (femenina, en-us, nota A en la model card de Kokoro). También existen `af_bella`, `bf_emma`, etc. en el mapa de kokoro-js. Nota: `kokoro-js` trae los 54 packs de voces (incluidas las 3 españolas) aunque su API `generate()` no las acepte.

## Muestras para escuchar

48 kHz, mono, 16 bits (nativo 24 kHz en `samples/native-24k/`):

| Fichero | Voz | Frase | Duración |
|---|---|---|---:|
| `samples/es_ef_dora_dia12.wav` | `ef_dora` | «El día doce, el hospital deja de responder. Nadie sabe cuántos han muerto esta noche.» | 5,475 s |
| `samples/es_ef_dora_pueblo.wav` | `ef_dora` | «Un pueblo de cinco mil habitantes. Nada pasa durante un día entero.» | 4,350 s |
| `samples/es_em_alex_dia12.wav` | `em_alex` | misma frase ES 1 | 5,500 s |
| `samples/es_em_alex_pueblo.wav` | `em_alex` | misma frase ES 2 | 4,375 s |
| `samples/es_em_santa_dia12.wav` | `em_santa` | misma frase ES 1 | 5,525 s |
| `samples/es_em_santa_pueblo.wav` | `em_santa` | misma frase ES 2 | 4,400 s |
| `samples/en_af_heart_day12.wav` | `af_heart` | «On day twelve, the hospital stops responding. Nobody knows how many died tonight.» | 5,650 s |
| `samples/en_af_heart_town.wav` | `af_heart` | «A town of five thousand people. Nothing happens for a whole day.» | 4,600 s |

Todas las muestras son fp32, `speed=1`, con el G2P descrito arriba. Las métricas completas y los `words[]` (texto, fonemas, inicio, fin, duración) están en `report.json`; los números de velocidad en `bench.json`.

## Reproducir

```powershell
cd spikes/kokoro-tts
npm.cmd install        # npm.ps1 está bloqueado por política de PowerShell
node run.mjs           # genera samples/ y report.json (primera vez descarga 325 MB a .cache/)
node bench.mjs         # genera bench.json (~2,5 min)
```

`run.mjs` y `bench.mjs` no dejan procesos en segundo plano; `ffmpeg-static` se ejecuta de forma síncrona por muestra y se borra el fichero temporal. `node_modules/`, `.cache/` y `.tmp/` están en `.gitignore`.

## Caveats / lo que no se probó

- No se probó con Python; no hizo falta para los timings porque el modelo ONNX parchado ya los expone. No se valida aquí la calidad subjetiva de las voces (eso lo decides escuchando `samples/`).
- El G2P español vía eSpeak NG no se ha comparado contra `misaki` en Python; se replicó su configuración (`es`, puntuación, uniones). Números y abreviaturas dependen de cómo eSpeak los expanda; en estas frases todo está escrito con letras. La correspondencia 1:1 entre palabras del texto original y grupos fonéticos puede romperse en inglés (`for a` → `fɚɹə`) o con números expansiones; en español las 6 muestras cuadraron.
- `engines`/paralelización por procesos no se midió: el spike mide un único proceso Node usando los hilos internos de ONNX Runtime. Con 6–7× tiempo real ya sobra para el bucle de trabajo; si se quiere más, se pueden repartir chunks entre procesos.
- No se exploró `q4`/`q4f16`/`fp16` (en CPU el ganador claro es fp32 y `q8` ya salió peor).
