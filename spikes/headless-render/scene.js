// Representative scene: a village with 5,000 inhabitants (instanced cubes),
// ~350 non-instanced decorative meshes (houses, roofs, trees), standard
// materials, one directional light, no shadows.
//
// Every transformation is a pure function of the frame index n (t = n / 30).
// No requestAnimationFrame, no THREE.Clock, no unseeded randomness.
import * as THREE from 'three';

const W = 1920;
const H = 1080;
const FPS = 30;

// Deterministic PRNG (mulberry32).
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = mulberry32(0xc0ffee);

const canvas = document.getElementById('c');
canvas.width = W;
canvas.height = H;

// Explicit, deterministic renderer configuration.
const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: false,
  alpha: false,
  stencil: false,
  depth: true,
  preserveDrawingBuffer: true,
  powerPreference: 'high-performance',
});
renderer.setPixelRatio(1);
renderer.setSize(W, H, false);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;
renderer.shadowMap.enabled = false;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0a0f1a);
scene.fog = new THREE.Fog(0x0a0f1a, 90, 260);

const camera = new THREE.PerspectiveCamera(45, W / H, 0.5, 400);

// One directional light, no shadows (and a dim ambient so backs aren't pure black).
const sun = new THREE.DirectionalLight(0xfff2dd, 2.4);
sun.position.set(60, 90, 40);
sun.castShadow = false;
scene.add(sun);
scene.add(new THREE.AmbientLight(0x3a4a66, 1.2));

// Ground plane.
const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(400, 400),
  new THREE.MeshStandardMaterial({ color: 0x2f4a2c, roughness: 0.95, metalness: 0.0 })
);
ground.rotation.x = -Math.PI / 2;
scene.add(ground);

// --- 5,000 inhabitants: one InstancedMesh of boxes ---
const COUNT = 5000;
const bodyGeo = new THREE.BoxGeometry(0.7, 1.4, 0.7);
const bodyMat = new THREE.MeshStandardMaterial({ color: 0xd9a066, roughness: 0.65, metalness: 0.1 });
const inhabitants = new THREE.InstancedMesh(bodyGeo, bodyMat, COUNT);
inhabitants.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
scene.add(inhabitants);

// Deterministic village clusters.
const clusters = [];
for (let i = 0; i < 26; i++) {
  clusters.push({
    x: (rand() - 0.5) * 150,
    z: (rand() - 0.5) * 150,
    r: 5 + rand() * 16,
  });
}

// Base data per inhabitant: x, z, phase, scale.
const inhabitantBase = new Float32Array(COUNT * 4);
for (let i = 0; i < COUNT; i++) {
  const c = clusters[Math.floor(rand() * clusters.length)];
  const ang = rand() * Math.PI * 2;
  const rad = Math.sqrt(rand()) * c.r;
  inhabitantBase[i * 4 + 0] = c.x + Math.cos(ang) * rad;
  inhabitantBase[i * 4 + 1] = c.z + Math.sin(ang) * rad;
  inhabitantBase[i * 4 + 2] = rand() * Math.PI * 2;
  inhabitantBase[i * 4 + 3] = 0.65 + rand() * 0.85;
}

// --- ~350 decorative non-instanced meshes: houses, roofs, trees ---
const decor = [];
const houseGeo = new THREE.BoxGeometry(2.6, 2.0, 2.6);
const roofGeo = new THREE.ConeGeometry(2.0, 1.5, 4);
const treeGeo = new THREE.ConeGeometry(1.1, 3.8, 6);
const trunkGeo = new THREE.CylinderGeometry(0.25, 0.3, 1.2, 6);
const houseMats = [
  new THREE.MeshStandardMaterial({ color: 0xc9b79c, roughness: 0.8, metalness: 0.0 }),
  new THREE.MeshStandardMaterial({ color: 0xb8a58a, roughness: 0.8, metalness: 0.0 }),
  new THREE.MeshStandardMaterial({ color: 0xd6c6ae, roughness: 0.8, metalness: 0.0 }),
];
const roofMats = [
  new THREE.MeshStandardMaterial({ color: 0x8c3b2e, roughness: 0.75, metalness: 0.05 }),
  new THREE.MeshStandardMaterial({ color: 0x5c3a2e, roughness: 0.75, metalness: 0.05 }),
];
const treeMat = new THREE.MeshStandardMaterial({ color: 0x2e5a34, roughness: 0.9, metalness: 0.0 });
const trunkMat = new THREE.MeshStandardMaterial({ color: 0x4a3728, roughness: 0.95, metalness: 0.0 });

function addDecor(geo, mat, x, y, z, phase, swayAmp) {
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set(x, y, z);
  mesh.userData.base = { x, y, z, phase, swayAmp };
  scene.add(mesh);
  decor.push(mesh);
}

// 120 houses + 120 roofs + 110 trees + 110 trunks = 460 non-instanced meshes?
// Keep it "unos cientos": 100 houses + 100 roofs + 80 trees = 280 meshes, plus
// 20 extra? Use 120 houses + 120 roofs + 90 trees + 90 trunks = 420 meshes.
// (All are separate draw calls.)
for (let i = 0; i < 120; i++) {
  const c = clusters[Math.floor(rand() * clusters.length)];
  const ang = rand() * Math.PI * 2;
  const rad = rand() * (c.r * 0.55);
  const x = c.x + Math.cos(ang) * rad;
  const z = c.z + Math.sin(ang) * rad;
  const rotY = rand() * Math.PI * 2;
  const scale = 0.8 + rand() * 0.6;
  const phase = rand() * Math.PI * 2;

  const house = new THREE.Mesh(houseGeo, houseMats[i % houseMats.length]);
  house.position.set(x, scale, z);
  house.rotation.y = rotY;
  house.scale.setScalar(scale);
  house.userData.base = { x, y: scale, z, phase, swayAmp: 0.012, rotY };
  scene.add(house);
  decor.push(house);

  const roof = new THREE.Mesh(roofGeo, roofMats[i % roofMats.length]);
  roof.position.set(x, scale * 2.0 + scale * 0.75, z);
  roof.rotation.y = rotY + Math.PI / 4;
  roof.scale.setScalar(scale);
  roof.userData.base = { x, y: scale * 2.0 + scale * 0.75, z, phase, swayAmp: 0.012, rotY: rotY + Math.PI / 4 };
  scene.add(roof);
  decor.push(roof);
}

for (let i = 0; i < 90; i++) {
  const c = clusters[Math.floor(rand() * clusters.length)];
  const ang = rand() * Math.PI * 2;
  const rad = c.r * (0.6 + rand() * 0.7);
  const x = c.x + Math.cos(ang) * rad;
  const z = c.z + Math.sin(ang) * rad;
  const scale = 0.7 + rand() * 0.8;
  const phase = rand() * Math.PI * 2;

  const trunk = new THREE.Mesh(trunkGeo, trunkMat);
  trunk.position.set(x, scale * 0.6, z);
  trunk.scale.setScalar(scale);
  trunk.userData.base = { x, y: scale * 0.6, z, phase, swayAmp: 0.02, rotY: 0 };
  scene.add(trunk);
  decor.push(trunk);

  const crown = new THREE.Mesh(treeGeo, treeMat);
  crown.position.set(x, scale * 2.2, z);
  crown.scale.setScalar(scale);
  crown.userData.base = { x, y: scale * 2.2, z, phase, swayAmp: 0.02, rotY: 0 };
  scene.add(crown);
  decor.push(crown);
}

const dummy = new THREE.Object3D();

function updateScene(t) {
  // Inhabitants: pure function of t + per-instance base data.
  for (let i = 0; i < COUNT; i++) {
    const x = inhabitantBase[i * 4 + 0];
    const z = inhabitantBase[i * 4 + 1];
    const phase = inhabitantBase[i * 4 + 2];
    const s = inhabitantBase[i * 4 + 3];
    const bob = 0.5 + 0.5 * Math.sin(t * 1.7 + phase);
    dummy.position.set(x, s * 0.7 + bob * 0.25, z);
    dummy.rotation.set(0, phase + t * 0.35, 0);
    dummy.scale.setScalar(s);
    dummy.updateMatrix();
    inhabitants.setMatrixAt(i, dummy.matrix);
  }
  inhabitants.instanceMatrix.needsUpdate = true;

  // Decorative meshes sway deterministically with t.
  for (let i = 0; i < decor.length; i++) {
    const mesh = decor[i];
    const b = mesh.userData.base;
    const sway = Math.sin(t * 0.9 + b.phase) * b.swayAmp;
    mesh.position.set(b.x + sway, b.y, b.z);
    mesh.rotation.y = b.rotY + sway;
  }

  // Slow deterministic camera orbit.
  const angle = t * 0.06;
  const radius = 72;
  const height = 34 + Math.sin(t * 0.25) * 5;
  camera.position.set(Math.cos(angle) * radius, height, Math.sin(angle) * radius);
  camera.lookAt(0, 4, 0);
  camera.updateMatrixWorld();
}

window.__renderFrame = function renderFrame(n) {
  const t = n / FPS;
  updateScene(t);
  renderer.render(scene, camera);
  return true;
};

window.__sceneInfo = function sceneInfo() {
  return {
    width: W,
    height: H,
    fps: FPS,
    inhabitants: COUNT,
    decorMeshes: decor.length,
    drawCalls: renderer.info.render.calls,
    triangles: renderer.info.render.triangles,
  };
};

// Read back pixels without encoding them (baseline for scene + readback cost).
const readBuf = new Uint8Array(W * H * 4);
window.__baselineFrame = function baselineFrame(n) {
  const t0 = performance.now();
  window.__renderFrame(n);
  const t1 = performance.now();
  const gl = renderer.getContext();
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, readBuf);
  const t2 = performance.now();
  return { renderMs: t1 - t0, readMs: t2 - t1, totalMs: t2 - t0 };
};

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');
}

// SHA-256 of the raw RGBA framebuffer for a frame (determinism debugging).
window.__pixelSha256 = async function pixelSha256(n) {
  window.__renderFrame(n);
  const gl = renderer.getContext();
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, readBuf);
  const digest = await crypto.subtle.digest('SHA-256', readBuf);
  return toHex(digest);
};

function bytesToBase64(bytes) {
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

// Path B: render + canvas.toBlob('image/png') -> base64 for Node/ffmpeg stdin.
window.__captureFrameB = async function captureFrameB(n) {
  const t0 = performance.now();
  window.__renderFrame(n);
  const t1 = performance.now();
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('canvas.toBlob returned null'))), 'image/png');
  });
  const ab = await blob.arrayBuffer();
  const t2 = performance.now();
  const b64 = bytesToBase64(new Uint8Array(ab));
  const t3 = performance.now();
  return {
    b64,
    bytes: ab.byteLength,
    renderMs: t1 - t0,
    blobMs: t2 - t1,
    b64Ms: t3 - t2,
  };
};

window.rendererInfo = (() => {
  const gl = renderer.getContext();
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const dbg = gl.getExtension('WEBGL_debug_shaders');
  return {
    unmaskedVendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : null,
    unmaskedRenderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null,
    renderer: gl.getParameter(gl.RENDERER),
    vendor: gl.getParameter(gl.VENDOR),
    version: gl.getParameter(gl.VERSION),
    shadingLanguageVersion: gl.getParameter(gl.SHADING_LANGUAGE_VERSION),
    drawingBufferWidth: gl.drawingBufferWidth,
    drawingBufferHeight: gl.drawingBufferHeight,
    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
    hasDebugShaders: !!dbg,
    webgl2: typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext,
  };
})();

// Compile shaders and render frame 0 once up front so the first measured frame
// isn't penalized and renderer.info reflects a real frame.
updateScene(0);
renderer.compile(scene, camera);
window.__renderFrame(0);
window.__ready = true;
