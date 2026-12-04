// 3D view of the MLX90520 inductive demo (stator + rotor), from mlx905xx/3d-model/preview.html (mio-90520 repo).
// Changes from the preview: lives in a canvas on the page (no window globals), loads three.js from ../vendor/three/,
// and generates the two target rings at runtime (setTracks), as docs/mlx905xx-webui-spec.md §7 asks: the rotor GLB's
// baked Target_* meshes are hidden and replaced by annular sectors from the SolidCraft parameters below.
//
// API: create(canvas, {model}) → Promise<{setMotion(deg, degPerSec, t), setAngle(deg), setFailSafe(on), setPartNumber(text),
//                                 setTracks(nOuter, nInner), setCarrier(on), resetView(), dispose()}>
//
// Motion: the page sends each measurement (unwrapped angle + speed, setMotion) and the render loop shows the angle at
// the display rate, extrapolated by the speed. Both rings sit in one group on the rotor, so they turn together; above
// the speed where a ring would alias at the display rate (wagon-wheel: a 32-tab ring looks frozen at 60 fps × 11.25°/
// frame), its tabs fade into a blurred annulus, which is also what the eye sees on a spinning target.
// Fail-safe: the sensor sends no valid angle, so the rotor is parked at 0° with the arrow hidden (no fake spinning).

import * as THREE from '../vendor/three/three.module.min.js';
import { OrbitControls } from '../vendor/three/OrbitControls.js';
import { GLTFLoader } from '../vendor/three/GLTFLoader.js';
import { RoomEnvironment } from '../vendor/three/RoomEnvironment.js';
import { MeshoptDecoder } from '../vendor/three/meshopt_decoder.module.js';  // the GLBs are meshopt-compressed

// SolidCraft model mlx90520_inductive_demo.sc (mm, Z up): target rings and their height above the board
const TGT = {
  outer: { rIn: 16, rOut: 23.6, duty: 0.5 },
  inner: { rIn: 6, rOut: 14.2, duty: 0.5 },   // r_inner_in = shaft_d / 2
  z0: 3.1, t: 0.5,                             // board_t + airgap, tgt_t
};
const CHIP_X = 33.25, CHIP_Y = 0, PCB_TOP = 1.6, IC_TOP = 2.7;

// model(file) → Promise<ArrayBuffer>: the GLB files of ./model/. Default: fetched next to this module. The board bundle
// passes its own (there this module runs from a blob: URL, so import.meta.url has no ./model/ next to it).
const fetchModel = async (f) => {
  const r = await fetch(new URL('./model/' + f, import.meta.url));
  if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`);
  return r.arrayBuffer();
};

export async function create(canvas, { model = fetchModel } = {}) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 0.85;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  const studioEnv = (() => {  // "photo studio" reflections for the metals (see the preview)
    const s = new THREE.Scene();
    s.background = new THREE.Color(0x737b82);
    const box = (w, h, intensity, pos) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h),
        new THREE.MeshBasicMaterial({ color: new THREE.Color(1, 1, 1).multiplyScalar(intensity), side: THREE.DoubleSide }));
      m.position.set(...pos); m.lookAt(0, 0, 0); s.add(m);
    };
    box(7, 7, 2.4, [0, 6, 0]);
    const level = [5, 1.2, 3.5, 0.6, 4.5, 1.8, 3, 0.9];
    for (let i = 0; i < 8; i++) { const a = (i / 8) * Math.PI * 2; box(3.6, 5.8, level[i], [Math.cos(a) * 7, 5.4, Math.sin(a) * 7]); }
    box(30, 30, 0.12, [0, -5, 0]);
    return pmrem.fromScene(s, 0.02).texture;
  })();

  const camera = new THREE.PerspectiveCamera(35, 1, 0.002, 2);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.minDistance = 0.03;
  controls.maxDistance = 0.5;

  const key = new THREE.DirectionalLight(0xffffff, 1.2);
  key.position.set(0.08, 0.16, 0.10);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.bias = -0.0002;
  key.shadow.normalBias = 0.0004;
  Object.assign(key.shadow.camera, { left: -0.06, right: 0.06, top: 0.06, bottom: -0.06, near: 0.01, far: 0.4 });
  scene.add(key);
  scene.add(new THREE.HemisphereLight(0xffffff, 0xb2c4cb, 0.15));
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(0.4, 0.4), new THREE.ShadowMaterial({ opacity: 0.18 }));
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.0002;
  ground.receiveShadow = true;
  scene.add(ground);

  // + angle = counter-clockwise seen from above (world +Y)
  const rotorPivot = new THREE.Group();
  scene.add(rotorPivot);

  const carrierMeshes = [];
  const RIM_OK = 0xe8eef1, RIM_FAIL = 0x9e2a29;
  const failMaterial = new THREE.MeshPhysicalMaterial({
    name: 'Carrier fail-safe', color: 0xdb4140, metalness: 0, roughness: 0.1, transparent: true, opacity: 0.62,
    depthWrite: false, clearcoat: 1, clearcoatRoughness: 0.05, envMap: studioEnv, envMapIntensity: 1.5,
  });
  let targetMaterial = null;

  function prepare(root) {
    root.traverse((o) => {
      if (!o.isMesh) return;
      o.castShadow = true;
      o.receiveShadow = true;
      const m = o.material;
      if (m.name === 'Target steel') {
        Object.assign(m, { metalness: 1, roughness: 0.2, transparent: true, opacity: 0.85, depthWrite: false, envMap: studioEnv, envMapIntensity: 1.1 });
        m.color.set(0xd4d9de);
        o.renderOrder = 2;
        targetMaterial = m;
      }
      if (m.name === 'Shaft steel') Object.assign(m, { metalness: 0.9, roughness: 0.28 });
      if (m.name === 'ENIG gold') Object.assign(m, { metalness: 0.9, roughness: 0.3 });
      if (m.name === 'Tin') Object.assign(m, { metalness: 0.85, roughness: 0.35 });
      if (/carrier/i.test(o.name) || /carrier/i.test(m.name)) {
        o.material = new THREE.MeshPhysicalMaterial({
          name: m.name, color: 0xffffff, metalness: 0, roughness: 0.04, transmission: 1, thickness: 0, ior: 1.49,
          clearcoat: 1, clearcoatRoughness: 0.03, envMap: studioEnv, envMapIntensity: 2.5,
        });
        m.dispose();
        o.castShadow = false;
        o.renderOrder = 1;
        carrierMeshes.push(o);
        const rim = new THREE.LineSegments(new THREE.EdgesGeometry(o.geometry, 30),
          new THREE.LineBasicMaterial({ color: RIM_OK, transparent: true, opacity: 0.85 }));
        o.add(rim);
        o.userData.okMaterial = o.material;
        o.userData.rim = rim;
      }
    });
  }

  // ---- labels (silkscreen + IC marking), drawn live in CAD coordinates (mm, Z up)
  const cad = new THREE.Group();
  cad.rotation.x = -Math.PI / 2;
  cad.scale.setScalar(0.001);
  scene.add(cad);
  function makeLabel({ capMm, weight, color, at, angleDeg }) {
    const c = document.createElement('canvas');
    const mat = new THREE.MeshStandardMaterial({ transparent: true, roughness: 0.8, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), mat);
    mesh.position.set(...at);
    mesh.rotation.z = THREE.MathUtils.degToRad(angleDeg);
    mesh.receiveShadow = true;
    cad.add(mesh);
    return (text) => {
      const F = 160, font = `${weight} ${F}px Arial, Helvetica, "Liberation Sans", sans-serif`;
      const ctx = c.getContext('2d');
      ctx.font = font;
      const cap = ctx.measureText('H').actualBoundingBoxAscent || 0.716 * F;
      const pad = Math.round(0.2 * F);
      c.width = Math.ceil(ctx.measureText(text).width + 2 * pad);
      c.height = Math.ceil(1.25 * F + 2 * pad);
      const base = pad + F;
      ctx.font = font; ctx.fillStyle = color; ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
      ctx.fillText(text, c.width / 2, base);
      const s = capMm / cap;
      const geo = new THREE.PlaneGeometry(c.width * s, c.height * s);
      geo.translate(0, (base - c.height / 2) * s, 0);
      mesh.geometry.dispose(); mesh.geometry = geo;
      mat.map?.dispose();
      mat.map = new THREE.CanvasTexture(c);
      mat.map.colorSpace = THREE.SRGBColorSpace;
      mat.map.anisotropy = renderer.capabilities.getMaxAnisotropy();
      mat.needsUpdate = true;
    };
  }
  const silkText = makeLabel({ capMm: 1.4, weight: 'bold', color: '#f4f4ee', at: [CHIP_X, CHIP_Y + 5.5, PCB_TOP + 0.01], angleDeg: 180 });
  const icText = makeLabel({ capMm: 0.55, weight: 'normal', color: '#a3a3a6', at: [CHIP_X - 0.1, CHIP_Y, IC_TOP + 0.005], angleDeg: 270 });
  const pin1 = new THREE.Mesh(new THREE.CircleGeometry(0.3, 24),
    new THREE.MeshStandardMaterial({ color: 0xa3a3a6, roughness: 0.8, polygonOffset: true, polygonOffsetFactor: -2 }));
  pin1.position.set(CHIP_X - 1.4, CHIP_Y + 1.75, IC_TOP + 0.005);
  cad.add(pin1);

  // ---- render loop: only while the canvas is on screen
  const home = { pos: new THREE.Vector3(), target: new THREE.Vector3() };
  function resetView() { camera.position.copy(home.pos); controls.target.copy(home.target); controls.update(); }
  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const pr = renderer.getPixelRatio();
    if (canvas.width !== Math.floor(w * pr) || canvas.height !== Math.floor(h * pr)) {
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      // 35° vertical at 4:3 (the card); narrower (phone portrait, full screen): keep that horizontal field of view
      const a = w / h, tanH = Math.tan(THREE.MathUtils.degToRad(35 / 2)) * (4 / 3);
      camera.fov = a >= 4 / 3 ? 35 : Math.min(2 * THREE.MathUtils.radToDeg(Math.atan(tanH / a)), 100);
      camera.updateProjectionMatrix();
    }
  }
  let visible = true;
  const io = new IntersectionObserver((e) => { visible = e[0].isIntersecting; });
  io.observe(canvas);
  let tPrev = 0, frameDt = 1 / 60, ready = false;  // ready: models loaded, motion state below initialised
  renderer.setAnimationLoop(() => {
    const now = performance.now();
    if (tPrev) frameDt += (Math.min((now - tPrev) / 1000, 0.1) - frameDt) * 0.1;
    tPrev = now;
    if (!visible) return;
    if (ready) stepRotor(now);
    resize();
    controls.update();
    renderer.render(scene, camera);
  });

  // ---- load
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const load = async (f) => { const buf = await model(f); return new Promise((res, rej) => loader.parse(buf, '', res, rej)); };
  const [stator, rotor] = await Promise.all([load('mlx90520_stator.glb'), load('mlx90520_rotor.glb')]);
  prepare(stator.scene);
  prepare(rotor.scene);
  scene.add(stator.scene);
  rotorPivot.add(rotor.scene);
  // The rotor's root node (Z-up → Y-up, mm → m): generated targets go in there, in the same CAD frame as the GLB.
  const rotorRoot = rotor.scene.children[0];
  rotor.scene.traverse((o) => { if (o.isMesh && /^Target_/.test(o.name)) o.visible = false; });
  const arrows = [];
  rotor.scene.traverse((o) => { if (o.isMesh && /Arrow/i.test(o.name)) arrows.push(o); });
  {
    const box = new THREE.Box3().expandByObject(stator.scene, true).expandByObject(rotor.scene, true);
    const c = box.getCenter(new THREE.Vector3());
    home.target.set(c.x, 0.002, c.z - 0.008);
    home.pos.set(c.x + 0.030, 0.062, c.z - 0.076);
    resetView();
  }

  // ---- generated target rings
  let rings = null;
  function sectorGeometry(rIn, rOut, a0, a1) {
    const s = new THREE.Shape();
    s.moveTo(rOut * Math.cos(a0), rOut * Math.sin(a0));
    s.absarc(0, 0, rOut, a0, a1, false);
    s.lineTo(rIn * Math.cos(a1), rIn * Math.sin(a1));
    s.absarc(0, 0, rIn, a1, a0, true);
    s.closePath();
    const seg = Math.max(4, Math.ceil(((a1 - a0) / (2 * Math.PI)) * 160));
    const g = new THREE.ExtrudeGeometry(s, { depth: TGT.t, bevelEnabled: false, curveSegments: seg });
    g.translate(0, 0, TGT.z0);
    return g;
  }
  function ring(n, { rIn, rOut, duty }) {
    const geos = [];
    const w = (2 * Math.PI * duty) / n;
    for (let k = 0; k < n; k++) { const c = (2 * Math.PI * k) / n; geos.push(sectorGeometry(rIn, rOut, c - w / 2, c + w / 2)); }
    return geos;
  }
  function annulusGeometry(rIn, rOut) {
    const s = new THREE.Shape().absarc(0, 0, rOut, 0, 2 * Math.PI, false);
    s.holes.push(new THREE.Path().absarc(0, 0, rIn, 0, 2 * Math.PI, true));
    const g = new THREE.ExtrudeGeometry(s, { depth: TGT.t, bevelEnabled: false, curveSegments: 160 });
    g.translate(0, 0, TGT.z0);
    return g;
  }
  function setTracks(nOuter, nInner) {
    nOuter = Math.round(nOuter); nInner = Math.round(nInner);
    if (!(nOuter >= 1 && nOuter <= 63 && nInner >= 1 && nInner <= 63)) return;
    if (rings && rings.key === `${nOuter}/${nInner}`) return;
    if (rings) {
      rotorRoot.remove(rings.group);
      rings.group.traverse((o) => o.geometry?.dispose());
      for (const r of rings.list) { r.tabMat.dispose(); r.blurMat.dispose(); }
    }
    const group = new THREE.Group();  // one group: both rings turn with the rotor as a rigid body
    const list = [[nOuter, TGT.outer], [nInner, TGT.inner]].map(([n, p]) => {
      const tabMat = targetMaterial.clone(), blurMat = targetMaterial.clone();
      const tabs = new THREE.Group();
      for (const g of ring(n, p)) {
        const m = new THREE.Mesh(g, tabMat);
        m.castShadow = m.receiveShadow = true;
        m.renderOrder = 2;
        tabs.add(m);
      }
      const blur = new THREE.Mesh(annulusGeometry(p.rIn, p.rOut), blurMat);
      blur.renderOrder = 2; blur.receiveShadow = true; blur.visible = false;
      group.add(tabs, blur);
      return { pitch: 360 / n, duty: p.duty, tabs, blur, tabMat, blurMat, opacity: targetMaterial.opacity, b: 0 };
    });
    rotorRoot.add(group);
    rings = { key: `${nOuter}/${nInner}`, group, list };
  }

  // ---- motion (see the header)
  const EXTRAPOLATE_MAX_MS = 150;  // a stalled link stops the rotor instead of spinning on
  const SMOOTH_S = 0.03;           // follows new measurements within ~2 display frames
  const motion = { deg: 0, rate: 0, t: 0, shown: null };
  function setMotion(deg, rate = 0, t = performance.now()) {
    if (!Number.isFinite(deg)) return;
    Object.assign(motion, { deg, rate: Number.isFinite(rate) ? rate : 0, t });
  }
  const smoothstep = (x, a, b) => { const u = Math.min(Math.max((x - a) / (b - a), 0), 1); return u * u * (3 - 2 * u); };
  function stepRotor(now) {
    if (failSafe) {  // no valid angle: parked at 0°, crisp tabs, snap to the next measurement
      motion.shown = null;
      rotorPivot.rotation.y = 0;
      for (const r of rings ? rings.list : []) blurRing(r, 0);
      return;
    }
    const ahead = Math.min(Math.max(now - motion.t, 0), EXTRAPOLATE_MAX_MS) / 1000;
    const target = motion.deg + motion.rate * ahead;
    if (motion.shown !== null) motion.shown += motion.rate * frameDt;  // turn with the speed: no lag at constant speed
    const err = target - motion.shown;
    if (motion.shown === null || Math.abs(err) > Math.max(90, Math.abs(motion.rate) * 0.1)) motion.shown = target;
    else motion.shown += err * (1 - Math.exp(-frameDt / SMOOTH_S));     // and correct towards each new measurement
    rotorPivot.rotation.y = THREE.MathUtils.degToRad(((motion.shown % 360) + 360) % 360);
    if (!rings) return;
    const live = now - motion.t <= EXTRAPOLATE_MAX_MS;
    // degrees per display frame against the tab pitch: crisp up to 1/4 pitch, fully blurred at 1/2 pitch, where the
    // wagon-wheel effect starts (a ring stepping half its pitch per frame can as well be seen turning backwards)
    for (const r of rings.list) blurRing(r, live ? smoothstep((Math.abs(motion.rate) * frameDt) / r.pitch, 0.25, 0.5) : 0);
  }
  function blurRing(r, b) {
    if (Math.abs(b - r.b) < 0.01 && b !== 0 && b !== 1) return;
    r.b = b;
    r.tabs.visible = b < 1;
    r.tabMat.opacity = r.opacity * (1 - b);
    r.blur.visible = b > 0;
    r.blurMat.opacity = r.opacity * r.duty * b;  // steel over duty × the area, on average
  }
  setTracks(16, 5);  // the demo board, until the sensor says otherwise

  let failSafe = false, showCarrier = true;
  function updateCarrier() {
    for (const o of carrierMeshes) {
      o.material = failSafe ? failMaterial : o.userData.okMaterial;
      o.userData.rim.material.color.set(failSafe ? RIM_FAIL : RIM_OK);
      o.visible = failSafe || showCarrier;
    }
    for (const o of arrows) o.visible = !failSafe;
  }
  const setPartNumber = (t) => { t = String(t ?? '').trim(); if (t) { silkText(t); icText(t); } };
  setPartNumber('MLX90520');

  ready = true;
  return {
    setMotion,
    setAngle(deg) { setMotion(Number(deg), 0); },
    setFailSafe(on) { if (failSafe !== !!on) { failSafe = !!on; updateCarrier(); } },
    setCarrier(on) { showCarrier = !!on; updateCarrier(); },
    setPartNumber,
    setTracks,
    resetView,
    dispose() {
      renderer.setAnimationLoop(null);
      io.disconnect();
      controls.dispose();
      scene.traverse((o) => {
        o.geometry?.dispose();
        for (const m of [].concat(o.material || [])) { m.map?.dispose(); m.dispose(); }
      });
      failMaterial.dispose();
      pmrem.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
