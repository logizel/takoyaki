"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { billCopy, setupSteps } from "@/lib/data";

/**
 * The setup sheet as a kakejiku, a Japanese hanging scroll: washi mounted on
 * dark red cloth, hung by a cord, with a slim wooden rod at each end. It
 * winds off the lower rod as the page scrolls.
 */

/* ---------- Dimensions (world units) ---------- */
const TEX_W = 1500;
const TEX_H = 1490;
const PAPER_W = 2.1;
const PAPER_H = (TEX_H / TEX_W) * PAPER_W;

/** Radius of a cloth-covered rod, and of the full roll before it opens. */
const CORE_R = 0.05;
const FULL_R = 0.19;
/** Paper thickness that makes a sheet of PAPER_H grow the roll CORE_R → FULL_R. */
const THICKNESS = (Math.PI * (FULL_R ** 2 - CORE_R ** 2)) / PAPER_H;

/** Rolled shut, the two rolls rest against each other. */
const CLOSED = CORE_R + FULL_R;

/** Overall size including rod ends and cord, for fitting the scroll to the screen. */
const TIP_L = 0.17;
const CORD_H = 0.17;
const FULL_W = PAPER_W + TIP_L * 2;
const FULL_H = PAPER_H + CORE_R * 2 + CORD_H;

const INK = "#20140f";
/** The site's own colours: its dark lacquer, its red, and the skewers' wood. */
const CLOTH = "#3d100d";
const RED = "#981b18";
const CORD = "#ead3a0";
const WOOD = "#8f6233";
const WASHI = "#f1e8d2";
/** As `--font` in globals.css. */
const FONT = '"Japan Ramen", "Dela Gothic One", sans-serif';

/** Radius of the lower roll when `length` of the sheet is still on it. */
const rollRadius = (length: number) => Math.sqrt(CORE_R ** 2 + (length * THICKNESS) / Math.PI);

/* ---------- Printing ---------- */
function wrap(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  lineHeight: number,
) {
  let line = "";
  let cursor = y;
  text.split(" ").forEach((word) => {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) {
      ctx.fillText(line, x, cursor);
      line = word;
      cursor += lineHeight;
    } else {
      line = test;
    }
  });
  if (line) {
    ctx.fillText(line, x, cursor);
    cursor += lineHeight;
  }
  return cursor;
}

/** Same noise every time, so redrawing once the fonts load changes nothing else. */
function seeded(seed: number) {
  let value = seed;
  return () => {
    value = (value * 1664525 + 1013904223) >>> 0;
    return value / 4294967296;
  };
}

/** Dark red cloth, woven with tone-on-tone waves (seigaiha). */
function drawCloth(ctx: CanvasRenderingContext2D, w: number, h: number) {
  ctx.fillStyle = CLOTH;
  ctx.fillRect(0, 0, w, h);
  const r = 30;
  ctx.lineWidth = 1.6;
  for (let row = 0; row * (r / 2) < h + r; row++) {
    for (let x = row % 2 ? 0 : r; x < w + r; x += r * 2) {
      const y = row * (r / 2);
      ctx.fillStyle = CLOTH;
      ctx.beginPath();
      ctx.arc(x, y, r, Math.PI, 0);
      ctx.fill();
      ctx.strokeStyle = "rgba(244, 203, 140, 0.17)";
      for (const ring of [r - 1, r * 0.66, r * 0.33]) {
        ctx.beginPath();
        ctx.arc(x, y, ring, Math.PI, 0);
        ctx.stroke();
      }
    }
  }
}

/** The narrow strip of brighter cloth above and below the paper (ichimonji). */
function drawStrip(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
  ctx.fillStyle = RED;
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = "rgba(244, 203, 140, 0.5)";
  for (let sx = x + 6; sx < x + w - 4; sx += 14) {
    for (let sy = y + 6; sy < y + h - 4; sy += 14) ctx.fillRect(sx, sy, 5, 5);
  }
}

/** A dry-brush rule: it lands heavy, then thins out to the right. */
function drawStroke(ctx: CanvasRenderingContext2D, x1: number, x2: number, y: number) {
  ctx.fillStyle = "rgba(28, 22, 18, 0.82)";
  ctx.beginPath();
  ctx.moveTo(x1, y - 2);
  ctx.quadraticCurveTo(x1 + 14, y - 6, x1 + 60, y - 3.5);
  ctx.quadraticCurveTo((x1 + x2) / 2, y - 1.5, x2, y - 0.6);
  ctx.quadraticCurveTo((x1 + x2) / 2, y + 2.4, x1 + 40, y + 4);
  ctx.quadraticCurveTo(x1 + 4, y + 5, x1, y - 2);
  ctx.fill();
}

/** The red name seal (hanko) a scroll is signed with. */
function drawSeal(ctx: CanvasRenderingContext2D, x: number, y: number, size: number) {
  ctx.save();
  ctx.translate(x + size / 2, y + size / 2);
  ctx.rotate(-0.035);
  ctx.fillStyle = RED;
  ctx.beginPath();
  ctx.roundRect(-size / 2, -size / 2, size, size, 9);
  ctx.fill();
  ctx.fillStyle = WASHI;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `400 ${size * 0.4}px ${FONT}`;
  // Read top to bottom, right to left.
  const q = size * 0.215;
  [["た", q, -q], ["こ", q, q], ["や", -q, -q], ["き", -q, q]].forEach(([kana, dx, dy]) =>
    ctx.fillText(kana as string, dx as number, dy as number),
  );
  ctx.restore();
}

function drawFibres(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, seed: number) {
  const random = seeded(seed);
  for (let i = 0; i < 9000; i++) {
    ctx.fillStyle = `rgba(94, 67, 34, ${random() * 0.055})`;
    ctx.fillRect(x + random() * w, y + random() * h, 1 + random() * 1.5, 1 + random() * 1.5);
  }
  ctx.lineWidth = 1;
  for (let i = 0; i < 320; i++) {
    const fx = x + random() * w;
    const fy = y + random() * h;
    const length = 6 + random() * 26;
    const angle = random() * Math.PI;
    ctx.strokeStyle = `rgba(116, 87, 46, ${0.04 + random() * 0.07})`;
    ctx.beginPath();
    ctx.moveTo(fx, fy);
    ctx.lineTo(fx + Math.cos(angle) * length, fy + Math.sin(angle) * length);
    ctx.stroke();
  }
}

function drawFront(ctx: CanvasRenderingContext2D) {
  drawCloth(ctx, TEX_W, TEX_H);

  // More cloth above the paper than below, as scrolls are always mounted.
  const px = 58;
  const top = 190;
  const bottom = TEX_H - 128;
  const pw = TEX_W - px * 2;
  const strip = 30;

  // Two ribbons (futai) hang from the upper rod.
  for (const x of [TEX_W * 0.3, TEX_W * 0.7]) drawStrip(ctx, x - 15, 0, 30, top - strip);
  drawStrip(ctx, px, top - strip, pw, strip);
  drawStrip(ctx, px, bottom, pw, strip * 0.7);

  ctx.fillStyle = WASHI;
  ctx.fillRect(px, top, pw, bottom - top);
  drawFibres(ctx, px, top, pw, bottom - top, 2026);

  const left = 150;
  const indent = 262;
  const right = TEX_W - 150;

  ctx.textAlign = "center";
  ctx.fillStyle = "#1c1612";
  ctx.font = `400 112px ${FONT}`;
  ctx.fillText(billCopy.title, TEX_W / 2, top + 122);
  ctx.font = `400 40px ${FONT}`;
  ctx.fillText(billCopy.lead, TEX_W / 2, top + 192);
  ctx.font = `400 31px ${FONT}`;
  ctx.fillStyle = "#4a4038";
  ctx.fillText(billCopy.note, TEX_W / 2, top + 246);

  let y = top + 290;
  setupSteps.forEach((step) => {
    drawStroke(ctx, left, right, y);
    ctx.textAlign = "left";
    ctx.fillStyle = RED;
    ctx.font = `400 58px ${FONT}`;
    ctx.fillText(String(Number(step.num)), left + 14, y + 76);
    ctx.fillStyle = "#1c1612";
    ctx.font = `400 45px ${FONT}`;
    ctx.fillText(step.title, indent, y + 68);
    ctx.font = `400 31px ${FONT}`;
    ctx.fillStyle = "#4a4038";
    y = wrap(ctx, step.body, indent, y + 116, right - indent, 41) + 2;
  });
  drawStroke(ctx, left, right, y);

  ctx.textAlign = "center";
  ctx.fillStyle = "#1c1612";
  ctx.font = `400 86px ${FONT}`;
  ctx.fillText(billCopy.brand, TEX_W / 2, y + 104);
  ctx.font = `400 29px ${FONT}`;
  ctx.fillStyle = "#4a4038";
  ctx.fillText(`${billCopy.estd}  ·  ${billCopy.tag}`, TEX_W / 2, y + 156);
  drawSeal(ctx, right - 122, y + 36, 118);
}

function makeTexture(w: number, h: number, draw: (ctx: CanvasRenderingContext2D) => void) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (ctx) draw(ctx);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  return { texture, redraw: () => ctx && draw(ctx) };
}

/** The back of the sheet, which is what shows on the outside of a roll. */
function drawBack(ctx: CanvasRenderingContext2D) {
  const { width: w, height: h } = ctx.canvas;
  ctx.fillStyle = "#e6d9b8";
  ctx.fillRect(0, 0, w, h);
  drawFibres(ctx, 0, 0, w, h, 77);
  // Faint laid lines: they are what you see turning as it rolls.
  const random = seeded(9);
  for (let y = 0; y < h; y += 22) {
    ctx.fillStyle = `rgba(96, 70, 34, ${0.04 + random() * 0.12})`;
    ctx.fillRect(0, y + random() * 9, w, 1.5 + random() * 2);
  }
}

/* ---------- Rods ---------- */
/** A plain wooden rod end (jikusaki), flaring a little toward the tip:
    [distance out from the cloth, radius]. */
const TIP: [number, number][] = [
  [-0.02, 0], [-0.02, 0.052], [0.02, 0.05], [0.07, 0.052], [0.12, 0.06],
  [0.148, 0.064], [0.16, 0.062], [0.166, 0.054], [0.166, 0],
];

function lathe(profile: [number, number][], grow = 0) {
  const points = profile.map(
    ([along, radius], i) =>
      new THREE.Vector2(radius ? radius + grow : 0, along + (i < profile.length / 2 ? -grow : grow)),
  );
  return new THREE.LatheGeometry(points, 48);
}

function RodTip({ side }: { side: 1 | -1 }) {
  const [body, outline] = useMemo(() => [lathe(TIP), lathe(TIP, 0.007)], []);
  return (
    <group position={[(side * PAPER_W) / 2, 0, 0]} rotation={[0, 0, (-side * Math.PI) / 2]}>
      <mesh geometry={body}>
        <meshStandardMaterial color={WOOD} metalness={0} roughness={0.7} side={THREE.DoubleSide} />
      </mesh>
      <mesh geometry={outline}>
        <meshBasicMaterial color={INK} side={THREE.BackSide} />
      </mesh>
    </group>
  );
}

/** A slim rod sleeved in the mounting cloth, bare wood at both ends. */
function Rod({ cloth }: { cloth: THREE.Texture }) {
  return (
    <group>
      <mesh rotation={[0, 0, Math.PI / 2]}>
        <cylinderGeometry args={[CORE_R, CORE_R, PAPER_W, 48]} />
        <meshLambertMaterial map={cloth} />
      </mesh>
      <mesh rotation={[0, 0, Math.PI / 2]}>
        <cylinderGeometry args={[CORE_R + 0.007, CORE_R + 0.007, PAPER_W + 0.014, 48]} />
        <meshBasicMaterial color={INK} side={THREE.BackSide} />
      </mesh>
      <RodTip side={1} />
      <RodTip side={-1} />
    </group>
  );
}

/** The cord it hangs by (kakeo), tied at two points and lifted at the middle. */
function Cord() {
  const geometry = useMemo(() => {
    const x = PAPER_W * 0.2;
    const path = new THREE.CurvePath<THREE.Vector3>();
    const points = [
      [-x, CORE_R * 0.6], [-0.03, CORD_H + CORE_R - 0.012], [0.03, CORD_H + CORE_R - 0.012], [x, CORE_R * 0.6],
    ].map(([px, py]) => new THREE.Vector3(px, py, CORE_R));
    for (let i = 0; i < 3; i++) path.add(new THREE.LineCurve3(points[i], points[i + 1]));
    return new THREE.TubeGeometry(path as unknown as THREE.Curve<THREE.Vector3>, 90, 0.011, 8);
  }, []);
  return (
    <group>
      <mesh geometry={geometry}>
        <meshLambertMaterial color={CORD} />
      </mesh>
      {[-1, 1].map((side) => (
        <mesh key={side} position={[side * PAPER_W * 0.2, 0, CORE_R]} rotation={[0, 0, Math.PI / 2]}>
          <cylinderGeometry args={[CORE_R + 0.011, CORE_R + 0.011, 0.03, 32]} />
          <meshLambertMaterial color={CORD} />
        </mesh>
      ))}
    </group>
  );
}

/* ---------- The scroll ---------- */
const COLS = 28;
const ROWS = 72;

function PictureScroll({ progress }: { progress: React.RefObject<number> }) {
  const group = useRef<THREE.Group>(null);
  const sheet = useRef<THREE.Mesh>(null);
  const lower = useRef<THREE.Group>(null);
  const spin = useRef<THREE.Group>(null);
  const roll = useRef<THREE.Group>(null);
  const shading = useMemo(() => new Float32Array((COLS + 1) * (ROWS + 1) * 3).fill(1), []);
  const motion = useRef({ last: 0, swing: 0, speed: 0 });

  const front = useMemo(() => makeTexture(TEX_W, TEX_H, drawFront), []);
  const back = useMemo(() => {
    const made = makeTexture(1024, 512, drawBack);
    // Cylinder UVs run round the roll; the drawing runs along it.
    made.texture.center.set(0.5, 0.5);
    made.texture.rotation = Math.PI / 2;
    return made.texture;
  }, []);
  const cloth = useMemo(() => {
    const made = makeTexture(1500, 210, (ctx) => drawCloth(ctx, ctx.canvas.width, ctx.canvas.height));
    made.texture.center.set(0.5, 0.5);
    made.texture.rotation = Math.PI / 2;
    return made.texture;
  }, []);

  // Print again once the webfonts are in. `fonts.ready` can resolve before the
  // canvas's faces were ever requested, so they are asked for by name.
  useEffect(() => {
    let live = true;
    Promise.all(
      ['400 84px "Japan Ramen"', '400 84px "Dela Gothic One"'].map(
        (font) => document.fonts.load(font, "Setup たこやき"),
      ),
    )
      .catch(() => undefined)
      .then(() => {
        if (!live) return;
        front.redraw();
        front.texture.needsUpdate = true;
      });
    return () => {
      live = false;
    };
  }, [front]);

  useFrame(({ clock, size, viewport }, rawDelta) => {
    if (!group.current || !sheet.current || !lower.current) return;
    const delta = Math.min(rawDelta, 0.05);
    const time = clock.getElapsedTime();
    const p = THREE.MathUtils.clamp(progress.current, 0, 1);
    const open = THREE.MathUtils.lerp(CLOSED, PAPER_H, p);
    const wound = PAPER_H - open;
    const radius = rollRadius(wound);

    // Pulling the scroll open makes the loose end swing, then settle.
    const m = motion.current;
    const velocity = delta > 0 ? (open - m.last) / delta : 0;
    m.last = open;
    m.speed += (THREE.MathUtils.clamp(velocity, -2, 2) * 0.05 - m.swing * 26 - m.speed * 5) * delta;
    m.swing += m.speed * delta * 6;
    const hang = open / PAPER_H;
    const drift = Math.sin(time * 0.8) * 0.012 * hang;
    const push = m.swing + Math.sin(time * 0.65 + 1) * 0.02 * hang;

    // The sheet hangs from the back of the upper roll to the back of the lower.
    const position = sheet.current.geometry.attributes.position as THREE.BufferAttribute;
    const uv = sheet.current.geometry.attributes.uv as THREE.BufferAttribute;
    const color = sheet.current.geometry.attributes.color as THREE.BufferAttribute;
    for (let row = 0; row <= ROWS; row++) {
      const s = row / ROWS;
      const ripple =
        Math.sin(Math.PI * s) * (0.05 * hang + Math.sin(s * 5 - time * 1.3) * 0.012 * hang) +
        push * s * s;
      // Each roll throws a soft, warm shadow on the sheet beside it.
      const dark =
        0.6 * Math.exp(-Math.max(0, s * open - CORE_R) / 0.05) +
        0.6 * Math.exp(-Math.max(0, (1 - s) * open - radius) / (radius * 0.45));
      for (let col = 0; col <= COLS; col++) {
        const i = row * (COLS + 1) + col;
        const across = col / COLS;
        const cup = (across - 0.5) ** 2 * 0.12 * Math.sin(Math.PI * s) * hang;
        position.setXYZ(i, (across - 0.5) * PAPER_W + drift * s * s, -s * open, ripple + cup);
        uv.setXY(i, across, 1 - (s * open) / PAPER_H);
        color.setXYZ(i, Math.max(0, 1 - dark * 0.85), Math.max(0, 1 - dark), Math.max(0, 1 - dark * 1.1));
      }
    }
    position.needsUpdate = true;
    uv.needsUpdate = true;
    color.needsUpdate = true;
    sheet.current.geometry.computeVertexNormals();

    // Lower rod: rides down on the sheet and turns by exactly the length of
    // paper that has left it (dθ = dL / R, integrated over the spiral).
    lower.current.position.set(drift, -open, push + radius);
    lower.current.rotation.z = -drift * 0.4;
    if (spin.current) spin.current.rotation.x = (-2 * Math.PI * (FULL_R - radius)) / THICKNESS;
    if (roll.current) {
      // Once the last turn is off, only the cloth-covered rod is left.
      roll.current.visible = radius > CORE_R + 0.002;
      roll.current.scale.set(1, radius, radius);
    }

    // Fill the space under the site header, whatever its shape.
    const header = document.querySelector<HTMLElement>(".site-header")?.offsetHeight ?? 0;
    const unit = viewport.height / size.height;
    const room = (size.height - header) * unit;
    const scale = Math.min((room * 0.93) / FULL_H, (viewport.width * 0.94) / FULL_W);
    group.current.scale.setScalar(scale);
    group.current.position.set(
      0,
      ((PAPER_H - CORD_H) / 2) * scale - (header * unit) / 2 + Math.sin(time * 0.5) * 0.006,
      0,
    );
  });

  return (
    <group ref={group}>
      <mesh ref={sheet} frustumCulled={false}>
        <planeGeometry args={[PAPER_W, PAPER_H, COLS, ROWS]}>
          <bufferAttribute attach="attributes-color" args={[shading, 3]} />
        </planeGeometry>
        <meshLambertMaterial map={front.texture} vertexColors side={THREE.DoubleSide} />
      </mesh>

      <Cord />
      <group position={[0, 0, CORE_R]}>
        <Rod cloth={cloth} />
      </group>

      <group ref={lower}>
        <group ref={spin}>
          <Rod cloth={cloth} />
          <group ref={roll}>
            <mesh rotation={[0, 0, Math.PI / 2]}>
              <cylinderGeometry args={[1, 1, PAPER_W, 72]} />
              <meshLambertMaterial attach="material-0" map={back} />
              <meshLambertMaterial attach="material-1" color="#c9b88f" />
              <meshLambertMaterial attach="material-2" color="#c9b88f" />
            </mesh>
            <mesh rotation={[0, 0, Math.PI / 2]} scale={[1.045, 1, 1.045]}>
              <cylinderGeometry args={[1, 1, PAPER_W + 0.014, 72]} />
              <meshBasicMaterial color={INK} side={THREE.BackSide} />
            </mesh>
          </group>
        </group>
      </group>
    </group>
  );
}

/** Soft room reflections, so the wood has a polish to it. */
function Reflections() {
  const { gl, scene } = useThree();
  useEffect(() => {
    const pmrem = new THREE.PMREMGenerator(gl);
    const target = pmrem.fromScene(new RoomEnvironment(), 0.04);
    scene.environment = target.texture;
    scene.environmentIntensity = 0.55;
    return () => {
      scene.environment = null;
      target.dispose();
      pmrem.dispose();
    };
  }, [gl, scene]);
  return null;
}

export default function PaperBill({ onReady }: { onReady?: () => void }) {
  const progress = useRef(0);
  const holder = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);

  useEffect(() => {
    gsap.registerPlugin(ScrollTrigger);
    const tween = gsap.to(progress, {
      current: 1,
      ease: "none",
      // Open well before the section lets go, so the full sheet can be read.
      scrollTrigger: { trigger: "[data-bill]", start: "top 45%", end: "bottom 135%", scrub: 0.7 },
    });

    // Only animate while the scroll is on or near the screen.
    const observer = new IntersectionObserver(([entry]) => setNear(entry.isIntersecting), {
      rootMargin: "25% 0px",
    });
    if (holder.current) observer.observe(holder.current);

    return () => {
      observer.disconnect();
      tween.scrollTrigger?.kill();
      tween.kill();
    };
  }, []);

  return (
    <div ref={holder} style={{ height: "100%" }}>
      <Canvas
        flat
        dpr={[1, 2]}
        frameloop={near ? "always" : "demand"}
        onCreated={onReady}
        gl={{ antialias: true, alpha: true, powerPreference: "high-performance" }}
        camera={{ position: [0, 0, 7], fov: 28, near: 0.1, far: 50 }}
      >
        <Reflections />
        <ambientLight intensity={1.2} />
        <directionalLight position={[2.5, 5, 5]} intensity={2.5} />
        <PictureScroll progress={progress} />
      </Canvas>
    </div>
  );
}
