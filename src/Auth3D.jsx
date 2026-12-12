import { useEffect, useRef, useState } from 'react';

const PAUSE_KEY = 'rma.signin3d.paused';
const readPaused = () => { try { return localStorage.getItem(PAUSE_KEY) === '1'; } catch { return false; } };

// 3D story for the sign-in page, in 7 steps that loop:
// printer breaks down -> customer calls support -> RMA raised -> faulty part to OEM ->
// OEM sends part to the service office -> office ships part to customer -> printer back at work.
// Devices are original, generic models (no brand names, logos or replica designs).
// Loaded only on the sign-in page. Honours "Reduce motion" and pauses when the tab is hidden.
const STAGES = ['#6b6f8f', '#b07800', '#6e68ae', '#5a80bc', '#138da1', '#c03a96', '#4a8f37'];
const OFFICE = 'Service centre';
const STEPS = [
  [0, 'Printer breaks down at the customer'],
  [3.2, 'Customer calls the service centre'],
  [6, 'RMA raised with photos and the OEM form'],
  [9, 'Faulty part goes to the OEM'],
  [12.5, 'OEM sends the part to the service centre'],
  [16, 'Service centre ships the part to the customer'],
  [19.5, 'Printer back at work'],
];
const LOOP = 24;

function canvasTexture(THREE, w, h, paint) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  paint(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

const labelPaint = (g, w, h) => {
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  g.fillStyle = '#1e1b4b';
  g.font = 'bold 34px system-ui, sans-serif'; g.fillText('RMA', 24, 56);
  g.font = '24px system-ui, sans-serif'; g.fillText('#  1042', 24, 92);
  let x = 24;
  for (let i = 0; i < 60; i++) { const bw = [3, 5, 2, 7][(i * 7) % 4]; g.fillRect(x, 120, bw, 150); x += bw + 3; if (x > w - 24) break; }
  g.fillStyle = '#138da1'; g.fillRect(24, 300, w - 48, 16);
  g.fillStyle = '#c5c3d6'; g.fillRect(24, 336, 160, 12); g.fillRect(24, 360, 190, 12);
};
const screenPaint = (bg, head, mark) => (g, w, h) => {
  g.fillStyle = bg; g.fillRect(0, 0, w, h);
  g.fillStyle = head; g.fillRect(0, 0, w, h * 0.24);
  g.fillStyle = '#fff'; g.font = `bold ${Math.round(h * 0.4)}px system-ui, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(mark, w / 2, h * 0.62);
};
const handheldPaint = (g, w, h) => {
  g.fillStyle = '#f6f5fa'; g.fillRect(0, 0, w, h);
  g.fillStyle = '#303090'; g.fillRect(0, 0, w, 54);
  g.fillStyle = '#fff'; g.font = 'bold 26px system-ui, sans-serif'; g.fillText('New RMA', 18, 37);
  for (let i = 0; i < 4; i++) {
    const y = 80 + i * 74;
    g.fillStyle = '#ffffff'; g.fillRect(14, y, w - 28, 60);
    g.fillStyle = STAGES[(i * 2) % STAGES.length]; g.fillRect(14, y, 8, 60);
    g.fillStyle = '#1e1b4b'; g.fillRect(34, y + 14, w * 0.5, 12);
    g.fillStyle = '#c5c3d6'; g.fillRect(34, y + 36, w * 0.35, 10);
  }
  g.fillStyle = '#c03a96'; g.fillRect(14, h - 84, w - 28, 64);
};
const signPaint = (text, sub, bg) => (g, w, h) => {
  g.fillStyle = bg; g.beginPath(); g.roundRect(4, 4, w - 8, h - 8, 26); g.fill();
  g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.font = 'bold 50px system-ui, sans-serif'; g.fillText(text, w / 2, sub ? h * 0.4 : h / 2);
  if (sub) { g.globalAlpha = 0.8; g.font = '32px system-ui, sans-serif'; g.fillText(sub, w / 2, h * 0.74); }
};
const rmaCardPaint = (g, w, h) => {
  g.fillStyle = '#fff'; g.beginPath(); g.roundRect(0, 0, w, h, 24); g.fill();
  g.fillStyle = '#303090'; g.beginPath(); g.roundRect(0, 0, w, 70, [24, 24, 0, 0]); g.fill();
  g.fillStyle = '#fff'; g.font = 'bold 36px system-ui, sans-serif'; g.fillText('RMA #1042', 24, 47);
  const rows = [['Part', 'Print head'], ['Photos', '4'], ['OEM form', 'Ready']];
  rows.forEach(([k, v], i) => {
    g.fillStyle = '#5f6278'; g.font = '28px system-ui, sans-serif'; g.fillText(k, 24, 120 + i * 46);
    g.fillStyle = '#1e1b4b'; g.font = 'bold 28px system-ui, sans-serif'; g.fillText(v, 220, 120 + i * 46);
  });
  STAGES.forEach((c, i) => { g.fillStyle = c; g.beginPath(); g.roundRect(24 + i * 50, h - 40, 42, 14, 7); g.fill(); });
};

export default function Auth3D() {
  const box = useRef(null);
  const cap = useRef(null);
  const ctl = useRef(null);
  const [paused, setPaused] = useState(readPaused);
  useEffect(() => { ctl.current?.(paused); }, [paused]);
  useEffect(() => {
    let stop = () => {};
    let cancelled = false;
    import('three').then((THREE) => {
      if (cancelled || !box.current) return;
      const el = box.current;
      const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      let renderer;
      try {
        renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
      } catch { return; } // no WebGL: the page simply has no 3D
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      el.prepend(renderer.domElement);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 100);
      const CAM = new THREE.Vector3(0, 7.3, 13.6);

      scene.add(new THREE.HemisphereLight(0xdcdcff, 0x1e1b4b, 1.5));
      const sun = new THREE.DirectionalLight(0xffffff, 2.4);
      sun.position.set(4, 9, 6);
      scene.add(sun);
      const rim = new THREE.DirectionalLight(0x8d8dff, 1.6);
      rim.position.set(-6, 3, -5);
      scene.add(rim);

      const world = new THREE.Group();
      scene.add(world);
      const mat = (color, opts = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.45, metalness: 0.15, ...opts });
      const rounded = (w, h, d, r) => {
        const s = new THREE.Shape();
        s.moveTo(-w / 2 + r, -h / 2);
        s.lineTo(w / 2 - r, -h / 2); s.quadraticCurveTo(w / 2, -h / 2, w / 2, -h / 2 + r);
        s.lineTo(w / 2, h / 2 - r); s.quadraticCurveTo(w / 2, h / 2, w / 2 - r, h / 2);
        s.lineTo(-w / 2 + r, h / 2); s.quadraticCurveTo(-w / 2, h / 2, -w / 2, h / 2 - r);
        s.lineTo(-w / 2, -h / 2 + r); s.quadraticCurveTo(-w / 2, -h / 2, -w / 2 + r, -h / 2);
        const g = new THREE.ExtrudeGeometry(s, { depth: d, bevelEnabled: true, bevelSize: 0.04, bevelThickness: 0.04, bevelSegments: 3 });
        g.translate(0, 0, -d / 2);
        return g;
      };
      const add = (parent, mesh, x, y, z) => { mesh.position.set(x, y, z); parent.add(mesh); return mesh; };
      const flat = (tex) => { const m = new THREE.MeshBasicMaterial({ map: tex, transparent: true }); m.toneMapped = false; return m; };
      const sprite = (tex, w, h) => { const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false })); s.scale.set(w, h, 1); s.material.toneMapped = false; return s; };
      const labels = [];
      const printedLabel = (parent, x, y, z, w, len) => {
        const pivot = new THREE.Group();
        pivot.position.set(x, y, z);
        pivot.rotation.x = -Math.PI / 2 + 0.3;
        const m = new THREE.Mesh(new THREE.PlaneGeometry(w, len), new THREE.MeshStandardMaterial({ map: canvasTexture(THREE, 256, 400, labelPaint), roughness: 0.8, side: THREE.DoubleSide }));
        m.geometry.translate(0, -len / 2, 0);
        pivot.add(m);
        parent.add(pivot);
        labels.push(m);
        return m;
      };

      // Ground: a soft disc with three sites joined by roads.
      const floor = new THREE.Mesh(new THREE.CircleGeometry(6.6, 72), new THREE.MeshBasicMaterial({ color: 0x303090, transparent: true, opacity: 0.2 }));
      floor.rotation.x = -Math.PI / 2;
      floor.position.y = -0.02;
      world.add(floor);
      const P = { cust: new THREE.Vector3(-3.7, 0, 1.4), off: new THREE.Vector3(0.2, 0, -2.4), oem: new THREE.Vector3(3.9, 0, 1.3) };
      const pad = (v, color) => add(world, new THREE.Mesh(new THREE.CylinderGeometry(1.75, 1.75, 0.08, 48), mat(color, { roughness: 0.8 })), v.x, 0.02, v.z);
      pad(P.cust, 0x2a2760); pad(P.off, 0x2a2760); pad(P.oem, 0x2a2760);
      const road = (a, b, bend) => {
        const mid = a.clone().add(b).multiplyScalar(0.5).add(bend);
        const curve = new THREE.CatmullRomCurve3([a.clone(), mid, b.clone()]);
        const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 60, 0.16, 8), mat(0x4b4880, { roughness: 0.9 }));
        tube.scale.y = 0.25;
        world.add(tube);
        return curve;
      };
      const roadCO = road(P.cust, P.off, new THREE.Vector3(-0.6, 0, -0.6));
      const roadOE = road(P.off, P.oem, new THREE.Vector3(0.6, 0, -0.6));

      // Customer site: industrial printer, desktop printer, handheld computer.
      const cust = new THREE.Group();
      cust.position.copy(P.cust);
      world.add(cust);
      const ind = new THREE.Group();
      add(ind, new THREE.Mesh(rounded(1.7, 2.2, 2.7, 0.12), mat(0x34363d, { roughness: 0.55 })), 0, 1.1, 0);
      add(ind, new THREE.Mesh(new THREE.BoxGeometry(1.74, 0.06, 2.74), mat(0x23252b)), 0, 1.55, 0);
      const scrOk = canvasTexture(THREE, 256, 190, screenPaint('#0f2f3a', '#138da1', '✓'));
      const scrErr = canvasTexture(THREE, 256, 190, screenPaint('#4a0d0d', '#b42318', '!'));
      const scr = add(ind, new THREE.Mesh(new THREE.PlaneGeometry(0.62, 0.46), flat(scrOk)), -0.35, 1.75, 1.40);
      [[-0.75, 1.88], [-0.75, 1.62], [0.15, 1.88], [0.15, 1.62]].forEach(([x, y]) => { add(ind, new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.04, 20), mat(0x9aa0ad)), x, y, 1.40).rotation.x = Math.PI / 2; });
      add(ind, new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.06, 0.08), mat(0x111216)), -0.05, 0.62, 1.40);
      add(ind, new THREE.Mesh(new THREE.PlaneGeometry(1.9, 1.3), new THREE.MeshPhysicalMaterial({ color: 0xbfd4ff, transparent: true, opacity: 0.22, roughness: 0.05, side: THREE.DoubleSide })), 0.87, 1.35, -0.1).rotation.y = Math.PI / 2;
      add(ind, new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.45, 1.1, 40), mat(0xf6f5fa, { roughness: 0.7 })), 0.25, 1.35, -0.45).rotation.z = Math.PI / 2;
      add(ind, new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 1.0, 30), mat(0x1b1c21)), 0.25, 1.65, 0.45).rotation.z = Math.PI / 2;
      const indLabel = printedLabel(ind, -0.05, 0.62, 1.42, 1.0, 1.4);
      const beacon = add(ind, new THREE.Mesh(new THREE.SphereGeometry(0.16, 20, 20), mat(0xb42318, { emissive: 0xff2a1a, emissiveIntensity: 0 })), 0.55, 2.35, 0.9);
      ind.scale.setScalar(0.62);
      ind.position.set(0.1, 0.05, -0.2);
      ind.rotation.y = 0.35;
      cust.add(ind);
      const desk = new THREE.Group();
      add(desk, new THREE.Mesh(rounded(1.5, 0.8, 1.3, 0.16), mat(0xf4f3fb)), 0, 0.4, 0);
      add(desk, new THREE.Mesh(rounded(1.44, 0.32, 1.24, 0.14), mat(0x303090, { roughness: 0.3 })), 0, 0.9, -0.02);
      add(desk, new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.04, 0.06), mat(0x1e1b4b)), 0, 0.6, 0.69);
      printedLabel(desk, 0, 0.6, 0.71, 0.8, 0.9);
      desk.scale.setScalar(0.55);
      desk.position.set(-1.05, 0.05, 0.7);
      desk.rotation.y = 0.5;
      cust.add(desk);
      const hh = new THREE.Group();
      add(hh, new THREE.Mesh(rounded(0.62, 1.45, 0.2, 0.1), mat(0x2b2d33, { roughness: 0.7 })), 0, 0, 0);
      add(hh, new THREE.Mesh(rounded(0.66, 0.2, 0.24, 0.08), mat(0x303090)), 0, 0.64, 0);
      add(hh, new THREE.Mesh(rounded(0.66, 0.2, 0.24, 0.08), mat(0x303090)), 0, -0.64, 0);
      add(hh, new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.96), flat(canvasTexture(THREE, 256, 492, handheldPaint))), 0, 0.06, 0.145);
      hh.scale.setScalar(0.6);
      hh.position.set(1.15, 1.0, 0.9);
      hh.rotation.set(-0.3, -0.4, 0.12);
      cust.add(hh);
      // smoke puffs for the breakdown
      const smoke = Array.from({ length: 6 }, (_, i) => {
        const m = new THREE.Mesh(new THREE.SphereGeometry(0.22, 14, 14), new THREE.MeshStandardMaterial({ color: 0x9a98a8, transparent: true, opacity: 0, roughness: 1, depthWrite: false }));
        m.userData.k = i / 6;
        cust.add(m);
        return m;
      });
      // phone ring waves
      const waves = [0, 1, 2].map((i) => {
        const m = new THREE.Mesh(new THREE.TorusGeometry(0.3, 0.03, 8, 40), new THREE.MeshBasicMaterial({ color: 0x5ad1e6, transparent: true, opacity: 0 }));
        m.userData.k = i / 3;
        m.position.set(1.15, 1.0, 0.9);
        cust.add(m);
        return m;
      });
      // Faces above the printer: sad while it is down, happy once it works again.
      const face = (bg, happy) => (g, w, h) => {
        const r = w / 2 - 6;
        g.fillStyle = bg; g.beginPath(); g.arc(w / 2, h / 2, r, 0, Math.PI * 2); g.fill();
        g.lineWidth = 8; g.strokeStyle = 'rgba(0,0,0,0.25)'; g.stroke();
        g.fillStyle = '#1e1b4b';
        g.beginPath(); g.arc(w * 0.36, h * 0.4, w * 0.06, 0, Math.PI * 2); g.arc(w * 0.64, h * 0.4, w * 0.06, 0, Math.PI * 2); g.fill();
        g.strokeStyle = '#1e1b4b'; g.lineWidth = w * 0.06; g.lineCap = 'round';
        g.beginPath();
        if (happy) g.arc(w / 2, h * 0.52, w * 0.2, 0.15 * Math.PI, 0.85 * Math.PI);
        else g.arc(w / 2, h * 0.78, w * 0.2, 1.15 * Math.PI, 1.85 * Math.PI);
        g.stroke();
        if (!happy) { g.fillStyle = '#5ad1e6'; g.beginPath(); g.ellipse(w * 0.3, h * 0.56, w * 0.035, w * 0.06, 0, 0, Math.PI * 2); g.fill(); } // tear
      };
      const sadFace = sprite(canvasTexture(THREE, 256, 256, face('#f5c542', false)), 1.05, 1.05);
      const happyFace = sprite(canvasTexture(THREE, 256, 256, face('#7fd36b', true)), 1.05, 1.05);
      sadFace.position.set(0.1, 2.2, -0.1); happyFace.position.set(0.1, 2.2, -0.1);
      cust.add(sadFace); cust.add(happyFace);
      const okRing = add(cust, new THREE.Mesh(new THREE.TorusGeometry(0.6, 0.055, 12, 56), mat(0x4a8f37, { emissive: 0x4a8f37, emissiveIntensity: 1.2 })), 0.1, 2.35, -0.1); // green tick ring around the happy face
      // Confetti burst when the printer works again (positions worked out from time, so any frame can be drawn).
      let seed = 7;
      const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
      const CONF = ['#c03a96', '#5ad1e6', '#f5c542', '#4a8f37', '#6e68ae', '#ff7a59', '#ffffff'];
      const confettiGeo = new THREE.PlaneGeometry(0.15, 0.08);
      const confetti = Array.from({ length: 110 }, (_, i) => {
        const m = new THREE.Mesh(confettiGeo, new THREE.MeshBasicMaterial({ color: CONF[i % CONF.length], side: THREE.DoubleSide, transparent: true }));
        const a = rnd() * Math.PI * 2; const up = 2.6 + rnd() * 2.2; const out = 0.6 + rnd() * 1.6;
        m.userData = { vx: Math.cos(a) * out, vz: Math.sin(a) * out, vy: up, spin: 4 + rnd() * 10, delay: rnd() * 0.25, ax: rnd() * 3, az: rnd() * 3 };
        m.visible = false;
        cust.add(m);
        return m;
      });

      // Service office: two-storey building with lit windows and a sign.
      const off = new THREE.Group();
      off.position.copy(P.off);
      world.add(off);
      add(off, new THREE.Mesh(rounded(2.6, 1.9, 1.7, 0.08), mat(0xe9e8f3, { roughness: 0.6 })), 0, 0.95, 0);
      add(off, new THREE.Mesh(new THREE.BoxGeometry(2.75, 0.12, 1.85), mat(0x303090)), 0, 1.95, 0);
      const winMat = mat(0x9fd6e0, { emissive: 0x5ad1e6, emissiveIntensity: 0.35, roughness: 0.15 });
      for (let r = 0; r < 2; r++) for (let c = 0; c < 4; c++) add(off, new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.42, 0.04), winMat), -0.93 + c * 0.62, 0.62 + r * 0.72, 0.9);
      add(off, new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.7, 0.04), mat(0x303090)), 0, 0.35, 0.91);
      const officeGlow = add(off, new THREE.Mesh(new THREE.TorusGeometry(1.95, 0.05, 8, 64), new THREE.MeshBasicMaterial({ color: 0xc03a96, transparent: true, opacity: 0 })), 0, 0.08, 0);
      officeGlow.rotation.x = Math.PI / 2;
      const rmaCard = add(off, new THREE.Mesh(new THREE.PlaneGeometry(1.7, 1.05), flat(canvasTexture(THREE, 420, 260, rmaCardPaint))), 1.95, 2.55, 0.4);
      rmaCard.scale.setScalar(0.001);

      // OEM factory: saw-tooth roof and a chimney.
      const oem = new THREE.Group();
      oem.position.copy(P.oem);
      world.add(oem);
      add(oem, new THREE.Mesh(new THREE.BoxGeometry(2.4, 1.1, 1.6), mat(0x8b8fa8, { roughness: 0.7 })), 0, 0.55, 0);
      for (let i = 0; i < 3; i++) {
        const tooth = new THREE.Mesh(new THREE.CylinderGeometry(0.46, 0.46, 1.6, 3, 1), mat(0x5a80bc, { roughness: 0.5 }));
        tooth.rotation.x = Math.PI / 2; tooth.rotation.z = Math.PI / 6;
        add(oem, tooth, -0.8 + i * 0.8, 1.32, 0);
      }
      add(oem, new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.18, 1.4, 16), mat(0x6b6f8f)), 0.85, 1.5, -0.5);
      add(oem, new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.6, 0.04), mat(0x303090)), -0.5, 0.31, 0.81);

      // Site signs (always face the camera)
      const signs = [
        [cust, 'Customer', null, '#6b6f8f', 3.0],
        [off, OFFICE, 'Support & RMA', '#c03a96', 2.75],
        [oem, 'OEM', 'Manufacturer', '#5a80bc', 2.55],
      ];
      signs.forEach(([g, t, sub, bg, y]) => { const s = sprite(canvasTexture(THREE, 512, sub ? 150 : 110, signPaint(t, sub, bg)), sub ? 2.4 : 1.7, sub ? 0.7 : 0.37); s.position.set(0, y, 0); g.add(s); });

      // Call: a glowing dot that arcs from the customer to the office.
      const callCurve = new THREE.QuadraticBezierCurve3(P.cust.clone().add(new THREE.Vector3(1.1, 1.2, 0.9)), new THREE.Vector3(-1.8, 4.2, -0.8), P.off.clone().add(new THREE.Vector3(0, 2.0, 0.6)));
      const callTrail = new THREE.Mesh(new THREE.TubeGeometry(callCurve, 50, 0.025, 6), new THREE.MeshBasicMaterial({ color: 0x5ad1e6, transparent: true, opacity: 0 }));
      world.add(callTrail);
      const callDot = new THREE.Mesh(new THREE.SphereGeometry(0.13, 16, 16), new THREE.MeshBasicMaterial({ color: 0xbff4ff, transparent: true, opacity: 0 }));
      world.add(callDot);

      // Van carrying the part
      const van = new THREE.Group();
      add(van, new THREE.Mesh(rounded(0.9, 0.5, 0.48, 0.06), mat(0xf6f5fa)), -0.1, 0.36, 0);
      add(van, new THREE.Mesh(rounded(0.36, 0.38, 0.46, 0.06), mat(0x303090)), 0.48, 0.3, 0);
      add(van, new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.16, 0.38), mat(0x9fd6e0, { roughness: 0.1 })), 0.67, 0.38, 0);
      add(van, new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.08, 0.5), mat(0xc03a96)), -0.1, 0.4, 0);
      [[-0.35, 0.26], [-0.35, -0.26], [0.45, 0.26], [0.45, -0.26]].forEach(([x, z]) => { add(van, new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.11, 0.08, 16), mat(0x111216)), x, 0.11, z).rotation.x = Math.PI / 2; });
      const vanBox = add(van, new THREE.Mesh(rounded(0.36, 0.26, 0.3, 0.03), mat(0xc8935a, { roughness: 0.85, metalness: 0 })), -0.1, 0.78, 0);
      van.scale.setScalar(1.15);
      world.add(van);

      let mx = 0; let my = 0;
      const onMove = (e) => { mx = (e.clientX / window.innerWidth) * 2 - 1; my = (e.clientY / window.innerHeight) * 2 - 1; };
      window.addEventListener('pointermove', onMove);
      const resize = () => {
        const w = el.clientWidth || 1; const h = el.clientHeight || 1;
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.userData.zoom = Math.max(1, 1.85 / camera.aspect);
        camera.updateProjectionMatrix();
      };
      const ro = new ResizeObserver(resize);
      ro.observe(el);
      resize();

      const ease = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
      const span = (s, a, b) => ease((s - a) / (b - a));
      const placeVan = (curve, u, reverse) => {
        const k = reverse ? 1 - u : u;
        van.position.copy(curve.getPointAt(k));
        const tan = curve.getTangentAt(k);
        if (reverse) tan.negate();
        van.rotation.y = Math.atan2(-tan.z, tan.x);
      };
      let lastStep = -1;

      const draw = (t) => {
        const s = (t / 1000) % LOOP;
        const step = STEPS.reduce((n, [at], i) => (s >= at ? i : n), 0);
        if (step !== lastStep && cap.current) {
          lastStep = step;
          cap.current.querySelector('b').textContent = `${step + 1}`;
          cap.current.querySelector('span').textContent = STEPS[step][1];
          cap.current.style.setProperty('--c', STAGES[step]);
        }

        const z = camera.userData.zoom || 1;
        camera.position.set(CAM.x + mx * 0.8, CAM.y * z - my * 0.6, CAM.z * z);
        camera.lookAt(0, 0.7, -0.3);
        world.rotation.y = Math.sin((t / 1000) * 0.2) * 0.12;

        // 1-2: broken until the part is fitted at 19.5 s
        const broken = s >= 1.2 && s < 19.5;
        scr.material.map = broken ? scrErr : scrOk;
        beacon.material.emissiveIntensity = broken ? (Math.sin(s * 9) > 0 ? 3 : 0.2) : 0;
        smoke.forEach((m) => {
          const k = ((s * 0.5 + m.userData.k) % 1);
          const on = s >= 1.2 && s < 6;
          m.position.set(0.15 + Math.sin(k * 7) * 0.15, 1.5 + k * 1.6, -0.1);
          m.scale.setScalar(0.6 + k * 1.4);
          m.material.opacity = on ? (1 - k) * 0.55 : 0;
        });
        ind.position.x = 0.1 + (s >= 1.2 && s < 2.4 ? Math.sin(s * 60) * 0.03 : 0); // shudder when it fails
        indLabel.visible = !broken;

        // 2: call support
        const callOn = s >= 3.2 && s < 6.2;
        waves.forEach((m) => { const k = (s * 1.2 + m.userData.k) % 1; m.scale.setScalar(1 + k * 2.2); m.material.opacity = callOn ? (1 - k) * 0.8 : 0; m.lookAt(camera.position); });
        const cu = span(s, 3.6, 5.6);
        callTrail.material.opacity = 0.45 * (span(s, 3.6, 4.2) - span(s, 7.6, 8.6));
        callDot.material.opacity = callOn && cu < 1 ? 1 : 0;
        callDot.position.copy(callCurve.getPoint(cu));

        // 3: RMA raised at the office
        const rmaIn = span(s, 6, 6.8) - span(s, 8.6, 9.2);
        rmaCard.scale.setScalar(Math.max(0.001, rmaIn));
        rmaCard.lookAt(camera.position.clone().sub(off.position));
        officeGlow.material.opacity = (s >= 3.2 && s < 9) || (s >= 12.5 && s < 16.5) ? 0.5 + Math.sin(s * 5) * 0.3 : 0;

        // 4-6: van journeys
        if (s < 9) { placeVan(roadOE, 0, false); vanBox.visible = false; }
        else if (s < 12.5) { placeVan(roadOE, span(s, 9.3, 12.2), false); vanBox.visible = true; }
        else if (s < 16) { placeVan(roadOE, span(s, 12.7, 15.7), true); vanBox.visible = true; }
        else if (s < 19.5) { placeVan(roadCO, span(s, 16.2, 19.2), true); vanBox.visible = true; }
        else { placeVan(roadCO, span(s, 20.5, 23.6), false); vanBox.visible = false; }

        // 7: fixed
        sadFace.visible = broken;
        sadFace.scale.setScalar(1.05 * span(s, 1.2, 1.6));
        sadFace.position.y = 2.2 + Math.sin(s * 2.2) * 0.06;
        happyFace.visible = s >= 19.5;
        happyFace.scale.setScalar(1.05 * (span(s, 19.5, 19.9) + Math.max(0, Math.sin((s - 19.5) * 8)) * 0.08 * (1 - span(s, 19.9, 21))));
        happyFace.position.y = 2.2 + Math.abs(Math.sin(s * 3)) * 0.08;
        okRing.visible = s >= 19.5;
        okRing.position.y = happyFace.position.y;
        cust.updateWorldMatrix(true, false);
        okRing.quaternion.copy(cust.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(camera.quaternion)); // a halo facing the viewer
        okRing.scale.setScalar(Math.max(0.001, span(s, 19.5, 20.1) * (1 + Math.sin(s * 4) * 0.05)));
        confetti.forEach((m) => {
          const d = m.userData; const dt = s - 19.5 - d.delay;
          m.visible = dt > 0 && dt < 3.6;
          if (!m.visible) return;
          const drag = 1 - Math.min(0.6, dt * 0.18);
          m.position.set(0.1 + d.vx * dt * drag, 2.4 + d.vy * dt - 2.4 * dt * dt + Math.max(0, dt - 1.2) * 1.1, -0.1 + d.vz * dt * drag);
          if (m.position.y < 0.08) m.position.y = 0.08;
          m.rotation.set(d.ax + dt * d.spin, d.az + dt * d.spin * 0.7, dt * d.spin * 0.5);
          m.material.opacity = 1 - span(dt, 2.6, 3.6);
        });
        labels.forEach((m, i) => { const lp = ((s + i * 2.5) % 4) / 4; m.scale.y = Math.max(0.02, Math.min(1, lp * 1.8)); });
        hh.position.y = 1.0 + Math.sin(s * 1.4) * 0.06;

        renderer.render(scene, camera);
      };

      let raf = 0;
      let held = readPaused();
      let shown = 21000; // the frame shown while paused (starts on "Printer back at work")
      const loop2 = (t) => { shown = t; draw(t); raf = requestAnimationFrame(loop2); };
      const run = () => { cancelAnimationFrame(raf); if (still || held || document.hidden) draw(shown); else raf = requestAnimationFrame(loop2); };
      ctl.current = (p) => { held = p; run(); };
      const onVis2 = () => run();
      run();
      document.addEventListener('visibilitychange', onVis2);
      window.__auth3dDraw = draw; // used by the screenshot script only

      stop = () => {
        cancelAnimationFrame(raf);
        document.removeEventListener('visibilitychange', onVis2);
        ctl.current = null;
        window.removeEventListener('pointermove', onMove);
        ro.disconnect();
        renderer.dispose();
        renderer.domElement.remove();
      };
    }).catch(() => {});
    return () => { cancelled = true; stop(); };
  }, []);
  const toggle = () => {
    const next = !paused;
    try { localStorage.setItem(PAUSE_KEY, next ? '1' : '0'); } catch { /* private mode */ }
    setPaused(next);
  };
  return (
    <div className="auth-3d" ref={box}>
      <p className="auth-3d-cap" ref={cap} aria-hidden="true"><b>1</b><span>{STEPS[0][1]}</span></p>
      <button type="button" className="auth-3d-pause" onClick={toggle} aria-pressed={paused}>
        {paused ? 'Play animation' : 'Pause animation'}
      </button>
    </div>
  );
}
