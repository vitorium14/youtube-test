import * as THREE from 'three';

// Todo en este archivo es función pura del número de frame: nada de reloj, nada de azar
// sin semilla, nada de estado que se acumule entre frames.

const WIDTH = 1920;
const HEIGHT = 1080;
const COLORS = {
  bg: '#0b0e12',
  text: '#e8eef5',
  dim: '#6b7785',
  healthy: '#7fd4ff',
  latent: '#ffb020',
  zombie: '#ff3b30',
  dead: '#4a5058',
};
// Con `outputColorSpace = SRGBColorSpace`, los valores de color se interpretan como
// lineales y se convierten a sRGB al pintar. Pasarlos ya en sRGB los lava (un cian 0.5
// acaba casi blanco). THREE.Color hace la conversion desde el hex.
function linearColor(hex) {
  const color = new THREE.Color(hex);
  return [color.r, color.g, color.b];
}
const STATE_RGB = [
  linearColor('#7fd4ff'),
  linearColor('#ffb020'),
  linearColor('#ff3b30'),
  linearColor('#5c6470'),
];

const glCanvas = document.getElementById('gl');
const outCanvas = document.getElementById('out');
const ctx = outCanvas.getContext('2d');

async function loadJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`No se pudo cargar ${url}: ${response.status}`);
  return response.json();
}

const [timeline, town, metrics, events] = await Promise.all([
  loadJson('/video/timeline.es.json'),
  loadJson('/video/trace/town.json'),
  loadJson('/video/trace/metrics.json'),
  loadJson('/video/trace/events.json'),
]);
const snapshotBuffer = await (await fetch('/video/trace/agents.bin')).arrayBuffer();

const view = new DataView(snapshotBuffer);
const AGENTS = view.getUint32(8, true);
const SNAPSHOT_COUNT = view.getUint32(12, true);
const EVERY_TICKS = view.getUint32(16, true);
const FRAME_BYTES = view.getUint32(20, true);
const HEADER = 24;
const TICKS_PER_DAY = timeline.sim.ticksPerDay;

function readSnapshot(index) {
  const clamped = Math.min(Math.max(index, 0), SNAPSHOT_COUNT - 1);
  const offset = HEADER + clamped * FRAME_BYTES;
  return {
    tick: view.getUint32(offset, true),
    x: new Float32Array(snapshotBuffer, offset + 4, AGENTS),
    y: new Float32Array(snapshotBuffer, offset + 4 + AGENTS * 4, AGENTS),
    state: new Uint8Array(snapshotBuffer, offset + 4 + AGENTS * 8, AGENTS),
  };
}

// ---------- escena ----------

const renderer = new THREE.WebGLRenderer({
  canvas: glCanvas,
  antialias: false,
  alpha: false,
  preserveDrawingBuffer: true,
  powerPreference: 'high-performance',
});
renderer.setPixelRatio(1);
renderer.setSize(WIDTH, HEIGHT, false);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;
renderer.setClearColor(0x0b0e12, 1);

const worldSize = town.worldSize;
// El mundo simulado es de 150 unidades de radio, pero los agentes que huyen se acumulan
// contra el borde. Encuadrando un poco por dentro quedan fuera de plano y se ve el pueblo.
const viewHeight = worldSize * 0.9;
const viewWidth = (viewHeight * WIDTH) / HEIGHT;
const camera = new THREE.OrthographicCamera(
  -viewWidth / 2,
  viewWidth / 2,
  viewHeight / 2,
  -viewHeight / 2,
  0.1,
  1000,
);
camera.position.set(0, 0, 10);
const scene = new THREE.Scene();

function makeSprite() {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const c = canvas.getContext('2d');
  const gradient = c.createRadialGradient(32, 32, 0, 32, 32, 32);
  gradient.addColorStop(0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.45, 'rgba(255,255,255,0.95)');
  gradient.addColorStop(0.8, 'rgba(255,255,255,0.35)');
  gradient.addColorStop(1, 'rgba(255,255,255,0)');
  c.fillStyle = gradient;
  c.fillRect(0, 0, 64, 64);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

const positions = new Float32Array(AGENTS * 3);
const colors = new Float32Array(AGENTS * 3);
const geometry = new THREE.BufferGeometry();
geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
const material = new THREE.PointsMaterial({
  size: 4.6,
  map: makeSprite(),
  transparent: true,
  vertexColors: true,
  // Normal y no aditiva: con aditiva, miles de puntos superpuestos se saturan a blanco y
  // deja de distinguirse sanos de zombis, que es justo lo que cuenta el vídeo.
  blending: THREE.NormalBlending,
  depthTest: false,
  depthWrite: false,
  sizeAttenuation: true,
});
const points = new THREE.Points(geometry, material);
points.frustumCulled = false;
scene.add(points);

// ---------- utilidades de tiempo ----------

function blockAt(filmTime) {
  for (const block of timeline.blocks) {
    if (filmTime >= block.filmStart && filmTime < block.filmEnd) return block;
  }
  return timeline.blocks[timeline.blocks.length - 1];
}

function simTickAt(block, filmTime) {
  const span = block.filmEnd - block.filmStart;
  if (span <= 0) return block.simStartTick;
  const u = Math.min(Math.max((filmTime - block.filmStart) / span, 0), 1);
  return block.simStartTick + (block.simEndTick - block.simStartTick) * u;
}

function metricsAtTick(simTick) {
  const day = Math.min(Math.max(Math.floor(simTick / TICKS_PER_DAY), 0), metrics.length - 1);
  return metrics[day];
}

// ---------- dibujo ----------

function drawTown(simTick) {
  const snapshotFloat = simTick / EVERY_TICKS;
  const index = Math.min(Math.max(Math.floor(snapshotFloat), 0), SNAPSHOT_COUNT - 1);
  const frac = Math.min(Math.max(snapshotFloat - index, 0), 1);
  const a = readSnapshot(index);
  const b = readSnapshot(Math.min(index + 1, SNAPSHOT_COUNT - 1));

  for (let i = 0; i < AGENTS; i++) {
    positions[i * 3] = a.x[i] + (b.x[i] - a.x[i]) * frac;
    positions[i * 3 + 1] = a.y[i] + (b.y[i] - a.y[i]) * frac;
    positions[i * 3 + 2] = 0;
    const state = frac < 0.5 ? a.state[i] : b.state[i];
    const rgb = STATE_RGB[state] ?? STATE_RGB[0];
    colors[i * 3] = rgb[0];
    colors[i * 3 + 1] = rgb[1];
    colors[i * 3 + 2] = rgb[2];
  }
  geometry.attributes.position.needsUpdate = true;
  geometry.attributes.color.needsUpdate = true;
  renderer.render(scene, camera);
}

function worldToScreen(x, y) {
  return [
    ((x + viewWidth / 2) / viewWidth) * WIDTH,
    (1 - (y + viewHeight / 2) / viewHeight) * HEIGHT,
  ];
}

function fmt(n) {
  return n.toLocaleString('es-ES');
}

function drawDistricts(alpha) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.font = '600 20px "Segoe UI", Arial, sans-serif';
  ctx.textAlign = 'center';
  for (const district of town.districts) {
    const [sx, sy] = worldToScreen(district.cx, district.cy);
    const radius = (district.radius / viewWidth) * WIDTH;
    ctx.strokeStyle = 'rgba(127,212,255,0.16)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(sx, sy, radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = 'rgba(127,212,255,0.34)';
    ctx.fillText(district.key.toUpperCase(), sx, sy - radius + 26);
  }
  ctx.restore();
}

function drawHeader(day) {
  ctx.save();
  ctx.textAlign = 'left';
  ctx.fillStyle = COLORS.dim;
  ctx.font = '600 22px "Segoe UI", Arial, sans-serif';
  ctx.letterSpacing = '6px';
  ctx.fillText('SIMULACIÓN · 5.000 HABITANTES', 84, 96);
  ctx.letterSpacing = '0px';

  ctx.fillStyle = COLORS.text;
  ctx.font = '700 150px "Segoe UI", Arial, sans-serif';
  ctx.fillText(String(Math.floor(day)).padStart(3, '0'), 78, 240);
  ctx.fillStyle = COLORS.dim;
  ctx.font = '500 34px "Segoe UI", Arial, sans-serif';
  ctx.fillText(`/ ${timeline.sim.days} días`, 84, 290);
  ctx.restore();
}

function drawStats(m) {
  const rows = [
    { label: 'SANOS', value: m.healthy, color: COLORS.healthy },
    { label: 'CONTAGIADOS', value: m.latent, color: COLORS.latent },
    { label: 'ZOMBIS', value: m.zombie, color: COLORS.zombie },
    { label: 'MUERTOS', value: m.dead, color: COLORS.dead },
  ];
  const baseX = 84;
  const baseY = HEIGHT - 84;
  ctx.save();
  ctx.textAlign = 'left';
  rows.forEach((row, index) => {
    const y = baseY - (rows.length - 1 - index) * 46;
    ctx.fillStyle = row.color;
    ctx.fillRect(baseX, y - 22, 8, 30);
    ctx.fillStyle = COLORS.dim;
    ctx.font = '600 19px "Segoe UI", Arial, sans-serif';
    ctx.letterSpacing = '3px';
    ctx.fillText(row.label, baseX + 26, y - 2);
    ctx.letterSpacing = '0px';
    ctx.fillStyle = COLORS.text;
    ctx.font = '600 30px "Segoe UI", Arial, sans-serif';
    ctx.fillText(fmt(row.value), baseX + 26, y + 26);
  });
  ctx.restore();
}

function drawCard(text, sub, veil) {
  ctx.save();
  ctx.fillStyle = `rgba(7,9,12,${veil})`;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  ctx.textAlign = 'center';
  ctx.fillStyle = COLORS.text;
  ctx.font = '800 132px "Segoe UI", Arial, sans-serif';
  ctx.letterSpacing = '10px';
  ctx.fillText(String(text || ''), WIDTH / 2, HEIGHT / 2 - 10);
  ctx.letterSpacing = '2px';
  ctx.fillStyle = COLORS.dim;
  ctx.font = '500 34px "Segoe UI", Arial, sans-serif';
  ctx.fillText(String(sub || ''), WIDTH / 2, HEIGHT / 2 + 70);
  ctx.restore();
}

function drawProgress(block, filmTime) {
  const x = 84;
  const y = HEIGHT - 40;
  const width = WIDTH - 168;
  ctx.save();
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  ctx.fillRect(x, y, width, 3);
  ctx.fillStyle = 'rgba(127,212,255,0.55)';
  ctx.fillRect(x, y, width * (filmTime / timeline.duration), 3);
  ctx.restore();
}

function renderFrame(n) {
  const filmTime = n / timeline.fps;
  const block = blockAt(filmTime);
  const simTick = simTickAt(block, filmTime);
  const m = metricsAtTick(simTick);

  drawTown(simTick);
  ctx.fillStyle = COLORS.bg;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  ctx.drawImage(glCanvas, 0, 0, WIDTH, HEIGHT);

  if (block.scene === 'title_card' || block.scene === 'outro_card') {
    drawDistricts(0.2);
    const local = filmTime - block.filmStart;
    const veil = 0.62 + 0.12 * Math.min(1, local / 1.2);
    drawCard(block.props.text, block.props.sub, Math.min(veil, 0.8));
    drawProgress(block, filmTime);
    return;
  }

  drawDistricts(1);
  drawHeader(simTick / TICKS_PER_DAY);
  drawStats(m);
  drawProgress(block, filmTime);

  const local = filmTime - block.narrationStart;
  if (local >= 0 && local < block.narrationDuration) {
    const sentence = sentenceAt(block, filmTime);
    if (sentence) drawCaption(sentence);
  }
}

/** La frase que se está diciendo en `filmTime`, no la palabra suelta. */
function sentenceAt(block, filmTime) {
  const words = block.words || [];
  if (words.length === 0) return null;
  const sentences = [];
  let current = [];
  for (const word of words) {
    current.push(word);
    if (/[.!?…:]$/.test(word.text)) {
      sentences.push(current);
      current = [];
    }
  }
  if (current.length > 0) sentences.push(current);
  for (const sentence of sentences) {
    const from = sentence[0].start - 0.05;
    const to = sentence[sentence.length - 1].end;
    if (filmTime >= from && filmTime < to) return sentence.map((word) => word.text).join(' ');
  }
  return null;
}

function drawCaption(text) {
  // Ancho limitado para que la caja no pise la columna de cifras de la izquierda.
  const maxWidth = 1040;
  ctx.save();
  ctx.font = '600 40px "Segoe UI", Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillStyle = 'rgba(232,238,245,0.95)';

  const words = text.split(' ');
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (ctx.measureText(candidate).width > maxWidth && line) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);

  const lineHeight = 52;
  const boxHeight = lines.length * lineHeight + 34;
  const top = HEIGHT - 196 - (lines.length - 1) * lineHeight;
  ctx.fillStyle = 'rgba(11,14,18,0.66)';
  ctx.fillRect(WIDTH / 2 - maxWidth / 2, top, maxWidth, boxHeight);
  ctx.fillStyle = 'rgba(232,238,245,0.95)';
  lines.forEach((value, index) => {
    ctx.fillText(value, WIDTH / 2, top + 48 + index * lineHeight);
  });
  ctx.restore();
}

function captureBase64() {
  return new Promise((resolve) => {
    outCanvas.toBlob((blob) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.readAsDataURL(blob);
    }, 'image/png');
  });
}

await document.fonts.ready;
renderFrame(0);

window.__frame = async (n) => {
  renderFrame(n);
  return await captureBase64();
};
window.__renderFrame = renderFrame;
window.__timeline = { frames: Math.round(timeline.duration * timeline.fps), duration: timeline.duration };
window.__ready = true;
