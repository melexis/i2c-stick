// 3D view of the MLX90901 trophy hand (KB2040 version) with the measured force drawn at the contact point.
// Model: model/trophy.glb, built by tools/models/build_mlx90901.mjs from mlx90901-trophy-kb2040.sc (SolidCraft).
//
// API: create(canvas, {model}) → Promise<{setForce({on, x, y, fx, fy, fz}), setScale(mmPerN), resetView(), dispose()}>
//
// Frames. The GLB node 'mlx90901_frame' is the module's native STEP frame (mm): X along the thumb (tip at X ≈ −23.6,
// index-finger end at X ≈ 0), Y across, the flat back at Z ≈ 0…1.6 and the touch surface bulging to −Z (−7.75 mm deep
// near X = 0, curving up towards the tip). The page gives the contact point in the demo's frame (x across the pad,
// y towards the tip, origin near the index-finger end, about centred), calibrated by PAD below. The point is
// projected onto the skin along native +Z (from outside); Fz is drawn along the skin's normal there, Fx and Fy along
// the module's x and y axes laid into the tangent plane. Arrow length = force × scale (one scale for all three).
// A pressing Fz (into the skin) is drawn with its head on the contact point, coming from outside.

import * as THREE from '../vendor/three/three.module.min.js';
import { OrbitControls } from '../vendor/three/OrbitControls.js';
import { GLTFLoader } from '../vendor/three/GLTFLoader.js';
import { RoomEnvironment } from '../vendor/three/RoomEnvironment.js';
import { MeshoptDecoder } from '../vendor/three/meshopt_decoder.module.js';  // the GLB is meshopt-compressed

// Page frame (mm, as the module reports it) → native frame (mm): X = originX − gainY · y, Y = side · gainX · (x − x0).
// side −1 makes (x, y, outward normal) right-handed (outward = −Z). Calibrated 2026-12-01 (F446, owner traced the skin's
// edge with a finger): the reported point spans x −6.0…+8.2 and y −2.1…+19.3 mm, the skin is ±9.2 × 23.5 mm; those
// ends land 0.8–1 mm inside the skin's edge. A point still off the skin is drawn at the edge (see project()).
export const PAD = { side: -1, x0: 1.1, gainX: 1.15, originX: -2.9, gainY: 1 };
const PAD_CENTRE = [-11.75, 0];  // native X, Y of the middle of the touch surface (always on the skin)
const COLOR = { fz: 0xDB4140, fxy: 0xEEA320, dot: 0x65BBA9 };  // Melexis coral red, gold yellow, electric green
const HOME = { distM: 0.12, yawDeg: 40, pitchDeg: 15 };  // start view, from the pad's outward direction
const MIN_ARROW_MM = 0.4;   // shorter arrows are not drawn
const LIFT_MM = 0.35;       // shear arrows sit this far above the skin (no z-fighting)

const fetchModel = async (f) => {
  const r = await fetch(new URL('./model/' + f, import.meta.url));
  if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`);
  return r.arrayBuffer();
};

// Shaft + cone in one group, base at the origin, pointing along +Y; sized in mm, placed in metres.
function makeArrow(color) {
  const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.35, metalness: 0.05 });
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 20).translate(0, 0.5, 0), mat);
  const head = new THREE.Mesh(new THREE.ConeGeometry(1, 1, 28).translate(0, 0.5, 0), mat);
  const g = new THREE.Group();
  g.add(shaft, head);
  for (const m of [shaft, head]) m.castShadow = true;
  g.visible = false;
  const up = new THREE.Vector3(0, 1, 0);
  return {
    group: g,
    /** tail (world, m), unit direction, length (mm) */
    set(tail, dir, mm) {
      if (!(mm >= MIN_ARROW_MM)) { g.visible = false; return; }
      const headL = Math.min(3.2, mm * 0.45), headR = Math.min(1.25, headL * 0.42), r = Math.min(0.45, headR * 0.45);
      shaft.scale.set(r, mm - headL, r);
      head.scale.set(headR, headL, headR);
      head.position.y = mm - headL;
      g.position.copy(tail);
      g.quaternion.setFromUnitVectors(up, dir);
      g.scale.setScalar(0.001);
      g.visible = true;
    },
    hide() { g.visible = false; },
    dispose() { shaft.geometry.dispose(); head.geometry.dispose(); mat.dispose(); },
  };
}

export async function create(canvas, { model = fetchModel } = {}) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 0.9;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.8;

  const camera = new THREE.PerspectiveCamera(35, 1, 0.003, 3);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.minDistance = 0.035;
  controls.maxDistance = 0.8;

  const key = new THREE.DirectionalLight(0xffffff, 1.6);
  key.position.set(0.25, 0.45, 0.30);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.bias = -0.0003;
  key.shadow.normalBias = 0.0008;
  Object.assign(key.shadow.camera, { left: -0.16, right: 0.16, top: 0.16, bottom: -0.16, near: 0.05, far: 1.2 });
  scene.add(key);
  scene.add(new THREE.HemisphereLight(0xffffff, 0xb2c4cb, 0.25));
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ opacity: 0.16 }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  // ---- load
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const gltf = await loader.parseAsync(await model('trophy.glb'), '');
  const root = gltf.scene;
  root.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
  scene.add(root);
  root.updateMatrixWorld(true);
  const frameNode = root.getObjectByName('mlx90901_frame');
  const skin = root.getObjectByName('mlx90901_skin');
  if (!frameNode || !skin || !skin.isMesh) throw new Error('trophy.glb has no mlx90901_frame / mlx90901_skin');
  const M = frameNode.matrixWorld;                              // native mm → world m
  const box = new THREE.Box3().setFromObject(root, true);
  ground.position.y = box.min.y - 0.0002;

  const nat = (x, y, z) => new THREE.Vector3(x, y, z).applyMatrix4(M);
  const natDir = (x, y, z) => new THREE.Vector3(x, y, z).transformDirection(M);
  const outward = natDir(0, 0, -1);                             // the module's touch direction (native −Z)

  // ---- home view: orbit around the pad centre (the MLX90901), seen at three-quarters so that Fz (along the normal)
  // and Fx/Fy (along the skin) are all seen from the side, the thumb upright
  const home = { pos: new THREE.Vector3(), target: new THREE.Vector3() };
  {
    const skinBox = new THREE.Box3().setFromObject(skin, true);
    home.target.copy(skinBox.getCenter(new THREE.Vector3()));
    const dir = new THREE.Vector3(outward.x, 0, outward.z).normalize()
      .applyAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(HOME.yawDeg));
    dir.y = Math.tan(THREE.MathUtils.degToRad(HOME.pitchDeg));
    home.pos.copy(home.target).addScaledVector(dir.normalize(), HOME.distM);
  }
  function resetView() { camera.position.copy(home.pos); controls.target.copy(home.target); controls.update(); }
  resetView();

  // ---- arrows + contact dot
  const arrows = { fz: makeArrow(COLOR.fz), fx: makeArrow(COLOR.fxy), fy: makeArrow(COLOR.fxy) };
  for (const a of Object.values(arrows)) scene.add(a.group);
  const dotMat = new THREE.MeshStandardMaterial({ color: COLOR.dot, roughness: 0.4 });
  const dot = new THREE.Mesh(new THREE.SphereGeometry(0.0007, 20, 14), dotMat);
  dot.visible = false;
  scene.add(dot);

  const ray = new THREE.Raycaster();
  const nm = new THREE.Matrix3().getNormalMatrix(skin.matrixWorld);
  const tri = { a: new THREE.Vector3(), b: new THREE.Vector3(), c: new THREE.Vector3(), na: new THREE.Vector3(), nb: new THREE.Vector3(), nc: new THREE.Vector3() };
  // Contact point (page frame, mm) → {p, n} on the skin (world), or null if even the pad's middle is missed.
  function project(x, y) {
    const nx = PAD.originX - PAD.gainY * y, ny = PAD.side * PAD.gainX * (x - PAD.x0);
    const d = natDir(0, 0, 1);                                     // from outside the pad, towards its back
    const cast = (X, Y) => { ray.set(nat(X, Y, -25), d); return ray.intersectObject(skin, false)[0]; };
    let hit = cast(nx, ny);
    if (!hit) {  // off the skin: the last point on the skin towards the pad's middle (bisection, < 0.2 mm)
      const [cx, cy] = PAD_CENTRE;
      let lo = 0, hi = 1;
      for (let i = 0; i < 7; i++) {
        const m = (lo + hi) / 2, h = cast(cx + m * (nx - cx), cy + m * (ny - cy));
        if (h) { lo = m; hit = h; } else hi = m;
      }
      hit = hit || cast(cx, cy);
      if (!hit) return null;
    }
    const pos = skin.geometry.attributes.position, nrm = skin.geometry.attributes.normal;
    const local = skin.worldToLocal(hit.point.clone());
    const { a, b, c } = hit.face;
    tri.a.fromBufferAttribute(pos, a); tri.b.fromBufferAttribute(pos, b); tri.c.fromBufferAttribute(pos, c);
    let n;
    if (nrm) {
      tri.na.fromBufferAttribute(nrm, a); tri.nb.fromBufferAttribute(nrm, b); tri.nc.fromBufferAttribute(nrm, c);
      n = THREE.Triangle.getInterpolation(local, tri.a, tri.b, tri.c, tri.na, tri.nb, tri.nc, new THREE.Vector3());
    } else n = hit.face.normal.clone();
    n.applyMatrix3(nm).normalize();
    if (n.dot(d) > 0) n.negate();
    return { p: hit.point, n };
  }

  let scaleMmPerN = 3;
  let want = { on: false };
  let shownKey = '';
  let cache = { x: NaN, y: NaN, hit: null };
  const tx0 = () => natDir(0, PAD.side, 0), ty0 = () => natDir(-1, 0, 0);
  const inPlane = (t, n) => t.clone().addScaledVector(n, -t.dot(n)).normalize();
  function draw() {
    const f = want;
    const key = f.on ? [f.x, f.y, f.fx, f.fy, f.fz, scaleMmPerN].map((v) => v.toFixed(3)).join() : 'off';
    if (key === shownKey) return;
    shownKey = key;
    if (!f.on) { for (const a of Object.values(arrows)) a.hide(); dot.visible = false; return; }
    if (!(Math.abs(f.x - cache.x) <= 0.005 && Math.abs(f.y - cache.y) <= 0.005)) cache = { x: f.x, y: f.y, hit: project(f.x, f.y) };  // NaN at first
    const h = cache.hit;
    if (!h) { for (const a of Object.values(arrows)) a.hide(); dot.visible = false; return; }
    dot.position.copy(h.p);
    dot.visible = true;
    // Fz along the normal: pressing (into the skin) = head on the contact point; pulling = from the point outwards
    const lz = Math.abs(f.fz) * scaleMmPerN;
    if (f.fz <= 0) arrows.fz.set(h.p.clone().addScaledVector(h.n, lz / 1000), h.n.clone().negate(), lz);
    else arrows.fz.set(h.p, h.n, lz);
    const lifted = h.p.clone().addScaledVector(h.n, LIFT_MM / 1000);
    const tx = inPlane(tx0(), h.n), ty = inPlane(ty0(), h.n);
    arrows.fx.set(lifted, f.fx >= 0 ? tx : tx.negate(), Math.abs(f.fx) * scaleMmPerN);
    arrows.fy.set(lifted, f.fy >= 0 ? ty : ty.negate(), Math.abs(f.fy) * scaleMmPerN);
  }

  // ---- render loop: only while the canvas is on screen
  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const pr = renderer.getPixelRatio();
    if (canvas.width !== Math.floor(w * pr) || canvas.height !== Math.floor(h * pr)) {
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      const a = w / h, tanH = Math.tan(THREE.MathUtils.degToRad(35 / 2)) * (4 / 3);  // as the angle-sensor page's view
      camera.fov = a >= 4 / 3 ? 35 : Math.min(2 * THREE.MathUtils.radToDeg(Math.atan(tanH / a)), 100);
      camera.updateProjectionMatrix();
    }
  }
  let visible = true;
  const io = new IntersectionObserver((e) => { visible = e[0].isIntersecting; });
  io.observe(canvas);
  renderer.setAnimationLoop(() => {
    if (!visible) return;
    draw();
    resize();
    controls.update();
    renderer.render(scene, camera);
  });

  return {
    /** on: show the force; x, y: contact point (mm, page frame); fx, fy, fz: N (page frame, Fz < 0 = pressing) */
    setForce(f) { want = f && f.on ? { on: true, x: +f.x, y: +f.y, fx: +f.fx, fy: +f.fy, fz: +f.fz } : { on: false }; },
    setScale(mmPerN) { if (mmPerN > 0) scaleMmPerN = mmPerN; },
    resetView,
    dispose() {
      renderer.setAnimationLoop(null);
      io.disconnect();
      controls.dispose();
      for (const a of Object.values(arrows)) a.dispose();
      scene.traverse((o) => {
        o.geometry?.dispose();
        for (const m of [].concat(o.material || [])) m.dispose();
      });
      pmrem.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
