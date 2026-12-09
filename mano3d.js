// Mano 3D: un mástil tumbado con una mano izquierda que pisa el acorde.
// Se carga solo al abrir «3D» en Acordes (import dinámico desde index.html).
//
// Ejes del mástil (metros): x a lo largo (0 = cejuela, crece hacia el cuerpo),
// y a lo ancho (+ = lado de la 1.ª cuerda), z hacia arriba (0 = superficie del diapasón).
// La mano es un modelo articulado (WebXR generic-hand, MIT) con articulaciones sueltas:
// la palma se coloca con un ajuste rígido y cada dedo con una cadena plana de 3 falanges.
import * as THREE from './vendor/three/three.module.js';
import { GLTFLoader } from './vendor/three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from './vendor/three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from './vendor/three/addons/environments/RoomEnvironment.js';

const SCALE = 0.648, NFRETS = 15;
const fretX = (n) => SCALE - SCALE / Math.pow(2, n / 12);
const halfW = (x) => 0.0215 + x * 0.014;
const strY = (s, x) => (3.5 - s) / 2.5 * (halfW(x) - 0.0035); // s = 1 (aguda) … 6 (grave)
const STR_Z = 0.004;
const FCOL = ['#22936D', '#2F6FD6', '#8E4FD1', '#E0701A']; // dedos 1-4
const v3 = (x, y, z) => new THREE.Vector3(x, y, z);

/** Convierte una digitación de la app ({frets, fing, barre}, índice 0 = 6.ª cuerda) al formato del visor. */
export function fromVoicing(v) {
  const f = [], m = [];
  let barre = v.barre ? [v.barre.f, 6 - v.barre.b, 6 - v.barre.a] : null;
  v.frets.forEach((fr, i) => {
    const s = 6 - i;
    if (fr < 0) m.push(s);
    else if (fr > 0 && !(barre && fr === barre[0] && v.fing[i] === 1)) f.push([s, fr, v.fing[i] || 1]);
  });
  // El índice en varias cuerdas del mismo traste sin cejilla completa: cejilla parcial
  if (!barre) {
    const ones = f.filter((x) => x[2] === 1);
    if (ones.length > 1 && ones.every((x) => x[1] === ones[0][1])) {
      const ss = ones.map((x) => x[0]);
      barre = [ones[0][1], Math.min(...ss), Math.max(...ss)];
      for (let k = f.length - 1; k >= 0; k--) if (f[k][2] === 1) f.splice(k, 1);
    }
  }
  // Un mismo dedo en varias cuerdas: la yema va a la más grave (el dedo se tumba sobre las demás)
  f.sort((a, b) => a[0] - b[0]);
  return { f, m, barre };
}

function tipTarget(s, f) {
  const xa = fretX(f - 1), xb = fretX(f), x = xb - (xb - xa) * 0.32;
  return v3(x, strY(s, x), STR_Z + 0.0055);
}
const barreX = (fr) => fretX(fr) - (fretX(fr) - fretX(fr - 1)) * 0.35;

function chordPose(ch) {
  const used = ch.f.map((f) => f[1]).concat(ch.barre ? [ch.barre[0]] : []);
  const base = used.length ? Math.max(1, Math.min(...used)) : 1;
  const tips = {};
  ch.f.forEach(([s, f, d]) => { tips[d] = tipTarget(s, f); });
  if (ch.barre) tips[1] = tipTarget(ch.barre[2], ch.barre[0]); // se sustituye en applyPose; sirve para interpolar
  for (let d = 1; d <= 4; d++) if (!tips[d]) {
    const f = base + d - 1, x = (fretX(f - 1) + fretX(f)) / 2;
    tips[d] = v3(x + 0.002, strY(1, x) + 0.002, 0.016); // dedo libre, recogido sobre las cuerdas
  }
  return { base, tips, barre: ch.barre || null };
}

// Ajuste rígido (sin escala) de los puntos A sobre B: método de Horn con cuaterniones.
function rigidFit(A, B) {
  const ca = A.reduce((s, p) => s.add(p), v3(0, 0, 0)).multiplyScalar(1 / A.length);
  const cb = B.reduce((s, p) => s.add(p), v3(0, 0, 0)).multiplyScalar(1 / B.length);
  const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  A.forEach((a, i) => {
    const p = a.clone().sub(ca), q = B[i].clone().sub(cb), P = [p.x, p.y, p.z], Q = [q.x, q.y, q.z];
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) S[r][c] += P[r] * Q[c];
  });
  const [[xx, xy, xz], [yx, yy, yz], [zx, zy, zz]] = S;
  const N = [
    [xx + yy + zz, yz - zy, zx - xz, xy - yx],
    [yz - zy, xx - yy - zz, xy + yx, zx + xz],
    [zx - xz, xy + yx, -xx + yy - zz, yz + zy],
    [xy - yx, zx + xz, yz + zy, -xx - yy + zz],
  ];
  // Autovector del mayor autovalor por iteración de potencia (desplazado para que sea dominante)
  const shift = 4 * N.flat().reduce((m, x) => Math.max(m, Math.abs(x)), 0) + 1e-9;
  let v = [1, 0.1, 0.1, 0.1];
  for (let it = 0; it < 120; it++) {
    const w = N.map((row, r) => row.reduce((s, x, c) => s + x * v[c], 0) + shift * v[r]);
    const n = Math.hypot(...w); v = w.map((x) => x / n);
  }
  const q = new THREE.Quaternion(v[1], v[2], v[3], v[0]).normalize();
  return { q, t: cb.clone().sub(ca.clone().applyQuaternion(q)) };
}

// Cadena plana de 3 falanges que llega a distancia D; la distal dobla el 70 % de la media.
function planarChain(L, D) {
  const shapeFor = (b) => {
    const th = [0, -b, -1.7 * b]; let x = 0, y = 0; const pts = [[0, 0]];
    for (let i = 0; i < 3; i++) { x += L[i] * Math.cos(th[i]); y += L[i] * Math.sin(th[i]); pts.push([x, y]); }
    return pts;
  };
  const reach = (b) => Math.hypot(...shapeFor(b)[3]);
  let b = 0;
  if (reach(0) > D) { let lo = 0, hi = 2.2; for (let i = 0; i < 32; i++) { const mid = (lo + hi) / 2; reach(mid) > D ? (lo = mid) : (hi = mid); } b = (lo + hi) / 2; }
  const pts = shapeFor(b), tip = pts[3], rot = -Math.atan2(tip[1], tip[0]);
  return pts.map(([x, y]) => [x * Math.cos(rot) - y * Math.sin(rot), x * Math.sin(rot) + y * Math.cos(rot)]);
}

const FINGERS = ['index-finger', 'middle-finger', 'ring-finger', 'pinky-finger'];
const SEG = ['phalanx-proximal', 'phalanx-intermediate', 'phalanx-distal', 'tip'];
const THUMB = ['thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip'];
const PALM = ['wrist', ...FINGERS.map((f) => f + '-metacarpal')];

function buildGuitar(neck) {
  const wood = new THREE.MeshStandardMaterial({ color: 0x3a2418, roughness: 0.75 });
  const neckWood = new THREE.MeshStandardMaterial({ color: 0xc58b52, roughness: 0.6 });
  const metal = new THREE.MeshStandardMaterial({ color: 0xd9d9d9, metalness: 0.9, roughness: 0.3 });
  const bronze = new THREE.MeshStandardMaterial({ color: 0xc9a56b, metalness: 0.9, roughness: 0.35 });
  const bone = new THREE.MeshStandardMaterial({ color: 0xf1ead8, roughness: 0.5 });
  const top = new THREE.MeshStandardMaterial({ color: 0xe2b77a, roughness: 0.55 });
  const xEnd = fretX(NFRETS) + 0.02;

  const shape = new THREE.Shape();
  shape.moveTo(-0.004, -halfW(0)); shape.lineTo(xEnd, -halfW(xEnd)); shape.lineTo(xEnd, halfW(xEnd)); shape.lineTo(-0.004, halfW(0));
  const board = new THREE.Mesh(new THREE.ExtrudeGeometry(shape, { depth: 0.006, bevelEnabled: false }), wood);
  board.position.z = -0.006; neck.add(board);
  // Parte trasera del mástil: medio cilindro (z < 0) tumbado a lo largo de x
  const back = new THREE.Mesh(new THREE.CylinderGeometry(halfW(xEnd), halfW(0), xEnd + 0.004, 24, 1, false, Math.PI / 2, Math.PI), neckWood);
  back.rotation.z = -Math.PI / 2; back.scale.z = 0.018 / halfW(xEnd / 2); back.position.set(xEnd / 2 - 0.002, 0, -0.006);
  neck.add(back);
  for (let n = 1; n <= NFRETS; n++) {
    const x = fretX(n), fr = new THREE.Mesh(new THREE.CylinderGeometry(0.0011, 0.0011, halfW(x) * 2, 8), metal);
    fr.position.set(x, 0, 0.0004); neck.add(fr);
  }
  const nut = new THREE.Mesh(new THREE.BoxGeometry(0.005, halfW(0) * 2, 0.008), bone);
  nut.position.set(-0.0025, 0, 0); neck.add(nut);
  const dotM = new THREE.MeshStandardMaterial({ color: 0xf3efe6, roughness: 0.4 });
  [[3, 0], [5, 0], [7, 0], [9, 0], [12, 0.011], [12, -0.011], [15, 0]].forEach(([n, y]) => {
    const d = new THREE.Mesh(new THREE.CylinderGeometry(0.0032, 0.0032, 0.0004, 20), dotM);
    d.rotation.x = Math.PI / 2; d.position.set((fretX(n - 1) + fretX(n)) / 2, y, 0.0001); neck.add(d);
  });
  const head = new THREE.Mesh(new THREE.BoxGeometry(0.17, 0.085, 0.014), wood);
  head.position.set(-0.092, 0, -0.008); head.rotation.y = 0.18; neck.add(head);
  for (let i = 0; i < 6; i++) {
    const side = i < 3 ? 1 : -1, k = i % 3;
    const peg = new THREE.Mesh(new THREE.CylinderGeometry(0.0045, 0.0045, 0.018, 12), metal);
    peg.rotation.x = Math.PI / 2; peg.position.set(-0.04 - k * 0.04, side * 0.028, 0.006); neck.add(peg);
    const key = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.02, 0.004), metal);
    key.position.set(-0.04 - k * 0.04, side * 0.052, -0.006); neck.add(key);
  }
  const bodyShape = new THREE.Shape(); bodyShape.absellipse(0, 0, 0.2, 0.17, 0, Math.PI * 2);
  const body = new THREE.Mesh(new THREE.ExtrudeGeometry(bodyShape, { depth: 0.09, bevelEnabled: true, bevelSize: 0.004, bevelThickness: 0.004, curveSegments: 48 }), top);
  body.position.set(xEnd + 0.17, 0, -0.1); neck.add(body);
  const hole = new THREE.Mesh(new THREE.CircleGeometry(0.045, 40), new THREE.MeshBasicMaterial({ color: 0x0c0a08 }));
  hole.position.set(xEnd + 0.07, 0, -0.0058); neck.add(hole);
  const strings = [];
  for (let s = 1; s <= 6; s++) {
    const r = [0.00025, 0.0003, 0.0004, 0.0005, 0.00062, 0.00075][s - 1];
    const a = v3(-0.004, strY(s, -0.004), STR_Z), b = v3(xEnd + 0.2, strY(s, xEnd + 0.2), STR_Z);
    const st = new THREE.Mesh(new THREE.CylinderGeometry(r, r, 1, 6), s >= 4 ? bronze : metal);
    st.position.copy(a).add(b).multiplyScalar(0.5); st.scale.y = a.distanceTo(b);
    st.quaternion.setFromUnitVectors(v3(0, 1, 0), b.clone().sub(a).normalize());
    neck.add(st); strings.push(st);
  }
  return strings;
}

function labelTexture(draw) {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  draw(c.getContext('2d'));
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

const VIEWS = [
  { name: 'Frente', off: [0.01, 0.19, 0.21] },
  { name: 'Arriba', off: [0.0, 0.27, 0.04] },
  { name: 'Por debajo', off: [0.03, 0.13, -0.25] },
];

/**
 * Abre el visor dentro de host (un elemento con tamaño). opts: {background, lefty}.
 * Devuelve una promesa con {setChord(ch), strum(sounding), setLefty(b), nextView() → nombre, setBackground(css), dispose()}.
 */
export async function createViewer(host, opts = {}) {
  const canvas = document.createElement('canvas');
  canvas.className = 'm3d-canvas';
  host.appendChild(canvas);
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 1.75));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(opts.background || '#1b1d22');
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.5;
  const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 10);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true; controls.enablePan = false;
  controls.minDistance = 0.16; controls.maxDistance = 0.9;
  scene.add(new THREE.HemisphereLight(0xfff4e6, 0x30343c, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 2.2); sun.position.set(0.2, 0.5, 0.6); scene.add(sun);
  const fill = new THREE.DirectionalLight(0xbfd4ff, 0.6); fill.position.set(-0.4, -0.3, 0.3); scene.add(fill);

  // rig: espejo para zurdos (scale.x = -1). neck: el mástil tumbado (su z es la y del mundo).
  const rig = new THREE.Group(); scene.add(rig);
  const neck = new THREE.Group(); neck.rotation.x = -Math.PI / 2; rig.add(neck);
  const strings = buildGuitar(neck);
  const marks = new THREE.Group(); neck.add(marks);

  // Mano
  const gltf = await new GLTFLoader().loadAsync(new URL('./models/mano-izq.glb', import.meta.url).href);
  const hand = gltf.scene, bones = {}, rest = {};
  const skin = new THREE.MeshStandardMaterial({ color: 0xe6b293, roughness: 0.6, metalness: 0 });
  hand.traverse((o) => {
    if (o.isMesh) { o.frustumCulled = false; o.material = skin; }
    else if (o.name && (PALM.includes(o.name) || /-(phalanx|tip|metacarpal)/.test(o.name))) bones[o.name] = o;
  });
  neck.add(hand);
  const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.0235, 0.03, 0.26, 28, 1, true), skin);
  arm.geometry.translate(0, 0.118, 0); // empieza un poco dentro de la muñeca
  neck.add(arm);

  for (const n in bones) rest[n] = { p: bones[n].position.clone(), q: bones[n].quaternion.clone() };
  for (const ch of [...FINGERS.map((f) => SEG.map((s) => f + '-' + s)), THUMB]) {
    const P = ch.map((n) => rest[n].p);
    const axis = P[3].clone().sub(P[0]).normalize();
    // Dorso: lado hacia el que queda la recta base–punta respecto a las articulaciones medias (los dedos se curvan hacia la palma)
    const mid = P[1].clone().add(P[2]).multiplyScalar(0.5);
    const dorsal = P[0].clone().add(axis.clone().multiplyScalar(mid.clone().sub(P[0]).dot(axis))).sub(mid).normalize();
    const side = axis.clone().cross(dorsal).normalize();
    ch.forEach((n, i) => {
      const nx = i < 3 ? P[i + 1] : P[3].clone().add(P[3].clone().sub(P[2]));
      const iq = rest[n].q.clone().invert();
      rest[n].ldir = nx.clone().sub(P[i]).normalize().applyQuaternion(iq);
      rest[n].lside = side.clone().applyQuaternion(iq);
    });
    rest[ch[0]].dorsal = dorsal;
    rest[ch[0]].len = [0, 1, 2].map((i) => P[i + 1].distanceTo(P[i]));
  }
  const restKn = FINGERS.map((f) => rest[f + '-metacarpal'].p);
  const span = restKn[0].distanceTo(restKn[3]);
  const wristDist = rest.wrist.p.distanceTo(restKn.reduce((s, p) => s.add(p), v3(0, 0, 0)).multiplyScalar(0.25));

  function orient(name, dir, side) {
    const r = rest[name];
    const ld = r.ldir, ls = r.lside.clone().sub(ld.clone().multiplyScalar(r.lside.dot(ld))).normalize();
    const lm = new THREE.Matrix4().makeBasis(ld, ls, ld.clone().cross(ls));
    const d = dir.clone().normalize(), s = side.clone().sub(d.clone().multiplyScalar(side.dot(d))).normalize();
    const wm = new THREE.Matrix4().makeBasis(d, s, d.clone().cross(s));
    bones[name].quaternion.setFromRotationMatrix(wm.multiply(lm.transpose()));
  }
  function placeChain(names, P0, T, v, straight) {
    const L = rest[names[0]].len, d = T.clone().sub(P0), D = d.length(), u = d.normalize();
    const vv = v.clone().sub(u.clone().multiplyScalar(v.dot(u))).normalize();
    const k = D / (L[0] + L[1] + L[2]);
    const pts = straight ? [[0, 0], [L[0] * k, 0.002], [(L[0] + L[1]) * k, 0.002], [D, 0]] : planarChain(L, D);
    const P = pts.map(([x, y]) => P0.clone().add(u.clone().multiplyScalar(x)).add(vv.clone().multiplyScalar(y)));
    const side = u.clone().cross(vv).normalize();
    names.forEach((n, i) => { bones[n].position.copy(P[i]); orient(n, i < 3 ? P[i + 1].clone().sub(P[i]) : P[3].clone().sub(P[2]), side); });
  }

  function applyPose(pose, lift) {
    const b = pose.base, bar = pose.barre;
    const knX = (d) => (fretX(b + d - 2) + fretX(b + d - 1)) / 2;
    // Nudillos en fila bajo el borde agudo del mástil; muñeca por debajo y hacia fuera
    const kn = [1, 2, 3, 4].map((d) => { const x = knX(d) * 0.55 + knX(1) * 0.45 + (d - 1) * 0.004; return v3(x, halfW(x) + (bar ? 0.03 : 0.022), bar ? -0.008 : -0.004); });
    const kdir = kn[3].clone().sub(kn[0]).normalize(), kc = kn[0].clone().add(kn[3]).multiplyScalar(0.5);
    const tgtKn = [0, 1, 2, 3].map((i) => kc.clone().add(kdir.clone().multiplyScalar((i / 3 - 0.5) * span)));
    const wrist = kc.clone().add(v3(-0.012, 0.75, -0.66).normalize().multiplyScalar(wristDist));
    const fit = rigidFit([rest.wrist.p, ...restKn], [wrist, ...tgtKn]);
    const toPose = (p) => p.clone().applyQuaternion(fit.q).add(fit.t);
    for (const n of PALM) { bones[n].position.copy(toPose(rest[n].p)); bones[n].quaternion.copy(fit.q).multiply(rest[n].q); }

    const w = bones.wrist.position, mc = FINGERS.map((f) => bones[f + '-metacarpal'].position);
    const ax = w.clone().sub(mc.reduce((a, p) => a.add(p), v3(0, 0, 0)).multiplyScalar(0.25)).normalize();
    const wid = mc[3].clone().sub(mc[0]); wid.sub(ax.clone().multiplyScalar(wid.dot(ax))).normalize();
    arm.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(wid, ax, wid.clone().cross(ax)));
    arm.position.copy(w); arm.scale.set(1.15, 1, 0.78);

    const up = v3(0, 0, 1);
    FINGERS.forEach((f, i) => {
      const names = SEG.map((s) => f + '-' + s), P0 = toPose(rest[names[0]].p);
      let T = pose.tips[i + 1].clone(), straight = false;
      if (i === 0 && bar) {
        const x = barreX(bar[0]), z = STR_Z + 0.004;
        if (bar[2] >= 5) {
          // Cejilla completa: el dedo tendido llega hasta donde da su longitud, pasada la cuerda más grave
          const Lt = rest[names[0]].len.reduce((a, c) => a + c, 0), dx = x - P0.x, dz = z - P0.z;
          const dy = Math.sqrt(Math.max(0, Lt * Lt - dx * dx - dz * dz));
          T = v3(x, Math.max(P0.y - dy, strY(bar[2], x) - 0.009), z); straight = true;
        } else T = v3(x, strY(bar[2], x), z + 0.002); // cejilla parcial: el dedo se apoya hasta su cuerda más grave
      }
      T.z += lift * (straight ? 0.6 : 1);
      placeChain(names, P0, T, up, straight);
    });
    // Pulgar detrás del mástil
    const tx = (fretX(b) + fretX(b + 1)) / 2;
    placeChain(THUMB, toPose(rest[THUMB[0]].p), v3(tx, -halfW(tx) * 0.15, -0.024), rest[THUMB[0]].dorsal.clone().applyQuaternion(fit.q), false);
  }

  // Marcas: disco numerado bajo cada yema, barra de cejilla, ○/× junto a la cejuela
  let lefty = !!opts.lefty;
  function setMarks(ch) {
    marks.clear();
    ch.f.forEach(([s, f, d]) => {
      const t = tipTarget(s, f);
      const tex = labelTexture((g) => { g.fillStyle = FCOL[d - 1]; g.beginPath(); g.arc(32, 32, 30, 0, 7); g.fill(); g.fillStyle = '#fff'; g.font = 'bold 40px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(d, 32, 35); });
      const m = new THREE.Mesh(new THREE.CircleGeometry(0.0042, 32), new THREE.MeshBasicMaterial({ map: tex, transparent: true }));
      m.position.set(t.x - 0.0005, t.y, 0.0012); m.userData.flip = true; marks.add(m);
    });
    if (ch.barre) {
      const [fr, a, b] = ch.barre, x = barreX(fr);
      const bm = new THREE.Mesh(new THREE.PlaneGeometry(0.0075, Math.abs(strY(a, x) - strY(b, x)) + 0.0075), new THREE.MeshBasicMaterial({ color: FCOL[0], transparent: true, opacity: 0.85 }));
      bm.position.set(x, (strY(a, x) + strY(b, x)) / 2, 0.0012); marks.add(bm);
    }
    for (let s = 1; s <= 6; s++) {
      const muted = ch.m.includes(s);
      const covered = ch.f.some((f) => f[0] === s) || (ch.barre && s >= ch.barre[1] && s <= ch.barre[2]);
      if (!muted && covered) continue;
      const tex = labelTexture((g) => { g.strokeStyle = g.fillStyle = muted ? '#ff7a7a' : '#7ff0c4'; g.lineWidth = 7; g.lineCap = 'round'; g.beginPath(); if (muted) { g.moveTo(14, 14); g.lineTo(50, 50); g.moveTo(50, 14); g.lineTo(14, 50); } else g.arc(32, 32, 20, 0, 7); g.stroke(); });
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex }));
      sp.scale.set(0.008, 0.008, 1); sp.position.set(-0.016, strY(s, 0), 0.01); marks.add(sp);
    }
    flipMarks();
  }
  // En modo zurdo el rig está en espejo: los números se vuelven a girar para que se lean bien
  const flipMarks = () => marks.children.forEach((m) => { if (m.userData.flip) m.scale.x = lefty ? -1 : 1; });

  // Cámara: sigue a la zona del acorde
  let view = 0;
  const focus = v3(0.06, 0, 0), focusTo = focus.clone();
  let focusFrom = focus.x;
  const worldFocus = (p) => v3(p.x * (lefty ? -1 : 1), 0, 0);
  function setView(i) {
    view = i; const o = VIEWS[i].off, f = worldFocus(focus);
    camera.position.set(f.x + o[0] * (lefty ? -1 : 1), o[1], o[2]); controls.target.copy(f); controls.update(); dirty = true;
  }

  // Animación
  let current = null, from = null, to = null, tStart = 0, dirty = true;
  const DUR = 520;
  const lerpPose = (a, b, t) => {
    const tips = {}; for (let d = 1; d <= 4; d++) tips[d] = a.tips[d].clone().lerp(b.tips[d], t);
    return { base: t < 0.5 ? a.base : b.base, tips, barre: t < 0.5 ? a.barre : b.barre };
  };
  const vib = {};
  controls.addEventListener('change', () => { dirty = true; });
  function frame(now) {
    if (to) {
      const t = Math.min(1, (now - tStart) / DUR), e = t * t * (3 - 2 * t);
      current = lerpPose(from, to, e);
      applyPose(current, Math.sin(Math.PI * e) * 0.018);
      // la cámara se desliza con la mano
      const f0 = worldFocus(focus).x; focus.x = focusFrom + (focusTo.x - focusFrom) * e;
      const shift = worldFocus(focus).x - f0; camera.position.x += shift; controls.target.x += shift;
      if (t === 1) { current = to; to = null; applyPose(current, 0); }
      dirty = true;
    }
    let ringing = false;
    for (let s = 1; s <= 6; s++) {
      const age = vib[s] != null ? (now - vib[s]) / 1000 : 9;
      if (age < 1.5) { strings[s - 1].position.z = STR_Z + 0.0009 * Math.exp(-age * 3) * Math.sin(now * 0.12 + s); ringing = true; }
      else if (vib[s] != null) { strings[s - 1].position.z = STR_Z; delete vib[s]; ringing = true; }
    }
    controls.update();
    if (dirty || ringing) { renderer.render(scene, camera); dirty = false; }
  }
  renderer.setAnimationLoop(frame);

  function resize() {
    const w = host.clientWidth, h = host.clientHeight; if (!w || !h) return;
    renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); dirty = true;
  }
  const ro = new ResizeObserver(resize); ro.observe(host); resize();

  function setLefty(b) {
    lefty = !!b; rig.scale.x = lefty ? -1 : 1; flipMarks(); setView(view);
  }
  rig.scale.x = lefty ? -1 : 1;

  return {
    setChord(ch, animate = true) {
      const pose = chordPose(ch);
      setMarks(ch);
      const xs = [pose.base, pose.base + 3].map((f) => (fretX(f - 1) + fretX(f)) / 2);
      focusTo.x = Math.min(xs[0] * 0.5 + xs[1] * 0.5, 0.3);
      if (!current || !animate) { current = pose; to = null; applyPose(pose, 0); focus.x = focusTo.x; setView(view); return; }
      from = current; to = pose; tStart = performance.now(); focusFrom = focus.x;
    },
    strum(sounding) { const now = performance.now(); sounding.forEach((s, k) => { vib[s] = now + k * 30; }); },
    nextView() { setView((view + 1) % VIEWS.length); return VIEWS[view].name; },
    viewName: () => VIEWS[view].name,
    setLefty,
    setBackground(css) { scene.background = new THREE.Color(css); dirty = true; },
    dispose() {
      renderer.setAnimationLoop(null); ro.disconnect(); controls.dispose();
      scene.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) { if (o.material.map) o.material.map.dispose(); o.material.dispose(); } });
      pmrem.dispose(); renderer.dispose(); canvas.remove();
    },
    _debug: { frame, camera, controls, bones },
  };
}
