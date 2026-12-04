three.js r170 (npm three@0.170.0, MIT, three.LICENSE), for the 3D views of the product pages: loaded on demand; in the board bundle as embedded files (assemble_site.py BUNDLE_FILES).
- three.module.min.js: build/three.module.min.js as published, except two number literals written differently with the
  same value, so the file passes the rehearsal tree's product-name check (assemble_site.py FORBIDDEN, plan D1):
  the `blueviolet` colour from decimal to hex (`0x8a2be2`) and one constant of the ACES tone-mapping shader from decimal
  to exponent notation (`9.0537e-5`). Redo after an upgrade (the rehearsal build fails until then).
- meshopt_decoder.module.js: examples/jsm/libs/ as published (meshoptimizer, MIT, header in the file): the 3D models are
  meshopt-compressed (gltf-transform 4.1.1 `meshopt`, which also quantizes: about 6× smaller).
- GLTFLoader.js, OrbitControls.js, RoomEnvironment.js, BufferGeometryUtils.js: examples/jsm/…, with only the import
  specifiers changed (`'three'` → `'./three.module.min.js'`, `'../utils/BufferGeometryUtils.js'` → `'./BufferGeometryUtils.js'`),
  so the site needs no import map (soft navigation cannot add one after the first page).
