/**
 * The 3D scene behind the home page story: a doorway made from the U of our logo, the app behind it, and three
 * people shown as balls. Everything follows the scroll position `p` (0 = top of the page, 1 to 6 = the steps,
 * 7 = the door has rolled over and is the logo), so it looks the same scrolling down and up.
 */
import {
  ACESFilmicToneMapping, AdditiveBlending, BackSide, BoxGeometry, BufferAttribute, BufferGeometry, CanvasTexture,
  CatmullRomCurve3, CircleGeometry, Color, DirectionalLight, DoubleSide, ExtrudeGeometry, Fog, Group, Mesh, MeshBasicMaterial,
  MeshPhysicalMaterial, MeshStandardMaterial, Path, PerspectiveCamera, PlaneGeometry, PMREMGenerator, PointLight, Scene,
  ShaderMaterial, Shape, ShapeGeometry, SphereGeometry, SpotLight, Sprite, SpriteMaterial, SRGBColorSpace, Vector2, Vector3,
  VSMShadowMap, WebGLRenderer,
} from "three";
import { Reflector } from "three/addons/objects/Reflector.js";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { toCreasedNormals } from "three/addons/utils/BufferGeometryUtils.js";
import { clamp, ease, type Key, LAST, mix, track } from "./steps";

/** Camera: position x y z, looks at x y z, picture moved right on wide screens and down on tall ones (part of the width, the height). */
const CAMERA: Key[] = [
  [0.0, -2.7, 1.5, 12.8, 0.0, 1.62, 0.0, 0.23, 0.23],
  [0.2, -2.7, 1.5, 12.8, 0.0, 1.62, 0.0, 0.23, 0.23],
  [1.0, -1.6, 1.7, 12.4, 0.0, 1.62, 0.6, 0.23, 0.17],
  [1.3, -1.6, 1.7, 12.4, 0.0, 1.62, 0.6, 0.23, 0.17],
  [2.0, -3.0, 2.0, 10.8, 0.0, 1.55, 0.0, 0.23, 0.21],
  [2.3, -3.0, 2.0, 10.8, 0.0, 1.55, 0.0, 0.23, 0.21],
  [3.0, 3.6, 3.0, 11.2, 0.3, 1.25, 0.8, 0.23, 0.17],
  [3.3, 3.6, 3.0, 11.2, 0.3, 1.25, 0.8, 0.23, 0.17],
  [4.0, 1.8, 1.6, 9.2, 0.1, 1.3, 0.0, 0.23, 0.17],
  [4.3, 1.8, 1.6, 9.2, 0.1, 1.3, 0.0, 0.23, 0.17],
  [5.0, -1.8, 1.7, 9.2, 0.0, 1.3, 0.0, 0.23, 0.17],
  [5.3, -1.8, 1.7, 9.2, 0.0, 1.3, 0.0, 0.23, 0.17],
  [6.0, -2.4, 4.6, 12.2, 0.0, 1.05, 0.4, 0.23, 0.27],
  [6.3, -2.4, 4.6, 12.2, 0.0, 1.05, 0.4, 0.23, 0.27],
  [7.0, 0.0, 1.32, 14.5, 0.0, 1.32, 0.0, 0.0, 0],
];

/** The app: position x y z and how far it is turned. Inside, out to the front at step 1, back inside at step 2. */
const APP: Key[] = [
  [0.15, 0.32, 1.24, -1.9, 0.1],
  [1.0, -0.1, 1.62, 4.9, 0.26],
  [1.35, -0.1, 1.62, 4.9, 0.26],
  [1.95, 0.5, 1.24, -1.9, 0.12],
  [2.35, 0.5, 1.24, -1.9, 0.12],
  [3.0, -0.42, 1.24, -1.9, -0.15],
  [3.35, -0.42, 1.24, -1.9, -0.15],
  [4.0, -0.2, 1.24, -1.9, 0],
  [4.35, -0.2, 1.24, -1.9, 0],
  [5.0, 0.25, 1.24, -1.9, 0.1],
];
/** People: visible or not, and how far they are on their way in. The glass is at 0.365. */
const MAYA: Key[] = [[0.15, 1, 1], [0.5, 0, 1], [2.45, 0, 0], [2.9, 1, 0], [3.35, 1, 0], [3.6, 0, 0], [4.4, 0, 0], [4.6, 1, 0], [4.78, 1, 0], [5.18, 1, 1]];
const SAM: Key[] = [[2.55, 0, 0], [3, 1, 0], [3.4, 1, 0], [3.65, 0, 0], [5.3, 0, 0], [5.45, 1, 0], [5.9, 1, 1]];
const LEE: Key[] = [[0.15, 1, 0.24], [0.5, 0, 0.24], [3.4, 0, 0], [3.55, 1, 0], [3.86, 1, 0.365], [4.2, 1, 0.365], [4.5, 0, 0.1], [5.5, 0, 0.1], [5.75, 1, 0.1]];
/** The sign-in page: how far it is down, and how many digits of the code are typed. */
const PAGE: Key[] = [[3.6, 0, 0], [3.84, 1, 0], [4.4, 1, 0], [4.5, 1, 1], [4.74, 1, 7.2], [4.78, 1, 7.2], [4.92, 0, 7.2]];
const TYPED = [undefined, "", "4", "48", "481", "4810", "48102", "481026"];
const LIGHT: Key[] = [[0.1, 1], [0.6, 0], [1.6, 0], [2, 1], [6.3, 1], [6.6, 0]];
const GLASS_THERE: Key[] = [[0.1, 1], [0.4, 0], [1.9, 0], [2.2, 1], [6.25, 1], [6.5, 0]];
/** At the end: the room goes dark, the door rolls over, the flat logo takes its place. */
const ROOM_GONE: Key[] = [[6.25, 0], [6.55, 1]];
const ROLL: Key[] = [[6.35, 0], [6.9, 1]];
const LOGO: Key[] = [[6.7, 0], [6.95, 1]];

/** The U of the logo, turned upside down, around its middle. One unit of the logo file is 0.02 here. */
const ARC = 0.24, OUTER = 1.64, INNER = 0.92, CAP = 0.36, FOOT = -1.52, MIDDLE = 1.52;
/** Height of the doorway. */
const HEIGHT = ARC + INNER - FOOT;
/** Where the logo has its dot, seen from the middle of the U. */
const DOT = new Vector3(1.5, -2, 0);
const BALL = 0.34;
const GREEN = "#30d158", PAPER = "#f5f5f7";

function archShape(): Shape {
  const s = new Shape();
  s.moveTo(-OUTER, FOOT);
  s.lineTo(-OUTER, ARC);
  s.absarc(0, ARC, OUTER, Math.PI, 0, true);
  s.lineTo(OUTER, FOOT);
  s.absarc(OUTER - CAP, FOOT, CAP, 0, -Math.PI, true);
  s.lineTo(INNER, ARC);
  s.absarc(0, ARC, INNER, 0, Math.PI, false);
  s.lineTo(-INNER, FOOT);
  s.absarc(-OUTER + CAP, FOOT, CAP, 0, -Math.PI, true);
  // Where a line meets an arc the same point comes twice, and the bevel would get a kink there.
  const points = s.getPoints(72);
  return new Shape(points.filter((q, i) => q.distanceTo(points[(i || points.length) - 1]) > 0.001));
}

function openingPath<T extends Path>(s: T, foot = FOOT): T {
  s.moveTo(-INNER, foot);
  s.lineTo(INNER, foot);
  s.lineTo(INNER, ARC);
  s.absarc(0, ARC, INNER, 0, Math.PI, false);
  s.lineTo(-INNER, foot);
  return s;
}

// ── Pictures drawn at runtime: the app and the two sign-in pages ─────────────

type Draw = (c: CanvasRenderingContext2D, text: (s: string, x: number, y: number, size: number, weight?: number, color?: string, align?: CanvasTextAlign) => void) => void;

function picture(w: number, h: number, font: string, draw: Draw): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const c = canvas.getContext("2d")!;
  draw(c, (s, x, y, size, weight = 400, color = "#111", align = "left") => {
    c.font = `${weight} ${size}px ${font}`;
    c.fillStyle = color;
    c.textAlign = align;
    c.fillText(s, x, y);
  });
  const t = new CanvasTexture(canvas);
  t.colorSpace = SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}
function box(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, fill?: string, line?: string) {
  c.beginPath();
  c.roundRect(x, y, w, h, r);
  if (fill) { c.fillStyle = fill; c.fill(); }
  if (line) { c.strokeStyle = line; c.lineWidth = 3; c.stroke(); }
}

const appPicture = (font: string) => picture(960, 1280, font, (c, text) => {
  box(c, 0, 0, 960, 1280, 0, PAPER);
  text("Stock count", 72, 150, 76, 600);
  text("Friday morning", 72, 212, 38, 400, "#6e6e73");
  const rows: [string, number, number][] = [["Oat milk", 12, 0.6], ["Espresso beans", 4, 0.2], ["Paper cups", 340, 0.85], ["Lids", 310, 0.78], ["Napkins", 90, 0.45], ["Syrup", 6, 0.3]];
  rows.forEach(([name, count, level], i) => {
    const y = 268 + i * 136;
    box(c, 72, y, 816, 116, 22, "#ffffff");
    text(name, 104, y + 58, 40, 500);
    text(String(count), 856, y + 58, 44, 600, "#111", "right");
    box(c, 104, y + 82, 752, 8, 4, "#e5e5ea");
    box(c, 104, y + 82, 752 * level, 8, 4, "#1d1d1f");
  });
  box(c, 72, 1112, 816, 104, 52, "#1d1d1f");
  text("Save count", 480, 1178, 42, 600, "#ffffff", "center");
});

/** The doorway as a screen: the page a visitor gets before the app. Same words as the real pages. */
const pagePicture = (font: string, code?: string) => picture(920, 1340, font, (c, text) => {
  box(c, 0, 0, 920, 1340, 0, "#e9e9ee");
  box(c, 0, 1322, 920, 18, 0, "#1d1d1f");
  box(c, 90, 330, 740, 700, 40, "#ffffff");
  if (code === undefined) {
    text("Sign in to", 146, 424, 52, 600);
    text("access this app", 146, 486, 52, 600);
    box(c, 146, 540, 628, 100, 20, "#0d0d0d");
    text("Sign in with Utir account", 460, 602, 36, 600, "#ffffff", "center");
    text("or", 460, 694, 32, 400, "#6e6e6e", "center");
    box(c, 146, 726, 628, 96, 20, "#ffffff", "#d4d4d4");
    text("your@email.com", 178, 786, 36, 400, "#6e6e6e");
    box(c, 146, 844, 628, 100, 20, "#ffffff", "#d4d4d4");
    text("Get a sign-in code", 460, 906, 36, 600, "#0d0d0d", "center");
    return;
  }
  text("Check your email", 146, 430, 52, 600);
  text("We've sent a 6-digit code", 146, 500, 34, 400, "#555");
  text("to maya@example.com.", 146, 546, 34, 400, "#555");
  box(c, 146, 604, 628, 136, 20, "#ffffff", code ? "#0d0d0d" : "#d4d4d4");
  c.letterSpacing = "20px";
  text(code || "000000", 470, 697, 72, 600, code ? "#0d0d0d" : "#d4d4d4", "center");
  c.letterSpacing = "0px";
  box(c, 146, 772, 628, 100, 20, "#0d0d0d");
  text("Sign in", 460, 834, 36, 600, "#ffffff", "center");
  text("Send a new code", 460, 946, 34, 600, "#0d0d0d", "center");
});

function glowPicture(): CanvasTexture {
  return picture(256, 256, "sans-serif", (c) => {
    const g = c.createRadialGradient(128, 128, 0, 128, 128, 128);
    g.addColorStop(0, "rgba(255,255,255,1)");
    g.addColorStop(0.25, "rgba(255,255,255,.42)");
    g.addColorStop(0.55, "rgba(255,255,255,.1)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    c.fillStyle = g;
    c.fillRect(0, 0, 256, 256);
  });
}

// ── Shaders ──────────────────────────────────────────────────────────────────

/** The glass in the doorway: almost invisible, a ring where somebody without an invite touches it, a hole where a guest walks in. */
const GLASS = {
  vertexShader: "varying vec2 p; void main(){ p = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }",
  fragmentShader: `
    varying vec2 p;
    uniform float on, age;
    uniform vec2 hit;
    uniform vec3 hole, green;
    void main() {
      float inside = p.y > ${ARC} ? ${INNER} - length(p - vec2(0., ${ARC})) : ${INNER} - abs(p.x);
      float rim = exp(-inside * 14.) * .5;
      float streak = smoothstep(.9, 1., sin(p.x * 1.6 - p.y * .8 + 2.6)) * .1 + smoothstep(.97, 1., sin(p.x * 1.6 - p.y * .8 + 2.1)) * .08;
      float d = length(p - hit);
      float front = (d - age * 1.35) * 6.;
      float fade = age < 2.4 ? exp(-age * 1.3) : 0.;
      float crest = exp(-front * front) * fade, trough = exp(-pow(front + 1.3, 2.)) * fade, press = exp(-d * 4.5) * exp(-age * 3.);
      float h = length(p - hole.xy) - hole.z;
      float closed = hole.z > .01 ? smoothstep(0., .04, h) : 1.;
      float ring = exp(-abs(h) * 26.) * smoothstep(${BALL}, ${BALL} + .1, hole.z);
      float light = .035 + rim + streak + crest * .95 + press * .9;
      float shade = trough * .5;
      vec3 color = mix(vec3(light / (light + shade + .0001)), green, ring);
      gl_FragColor = vec4(color, clamp((light + shade) * closed + ring, 0., 1.) * on);
      #include <colorspace_fragment>
    }`,
};

/** The polished floor: the mirror picture, blurred along the view and fading out with distance. */
const FLOOR = {
  name: "Floor",
  uniforms: { color: { value: null }, tDiffuse: { value: null }, textureMatrix: { value: null }, strength: { value: 1 } },
  vertexShader: `
    uniform mat4 textureMatrix; varying vec4 uvs; varying vec3 world;
    void main() { uvs = textureMatrix * vec4(position, 1.); world = (modelMatrix * vec4(position, 1.)).xyz; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }`,
  fragmentShader: `
    uniform sampler2D tDiffuse; uniform float strength; varying vec4 uvs; varying vec3 world;
    float noise(vec2 q) { return fract(sin(dot(q, vec2(12.9898, 78.233))) * 43758.5453); }
    void main() {
      vec2 at = uvs.xy / uvs.w;
      float jitter = noise(gl_FragCoord.xy) - .5;
      vec3 sum = vec3(0.);
      for (int i = 0; i < 9; i++) {
        float k = (float(i) - 4. + jitter) / 4.;
        sum += texture2D(tDiffuse, at + vec2(k * .0025 * sin(float(i) * 2.4), k * .014)).rgb;
      }
      float far = smoothstep(11., 2., length(world.xz)) * exp(-max(world.z, 0.) * .16);
      gl_FragColor = vec4(sum / 9. * strength * far, 1.);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }`,
};

// ── The scene ────────────────────────────────────────────────────────────────

export interface DoorScene {
  /** The graphics card is done preparing, so showing the canvas does not freeze the page. */
  ready: Promise<void>;
  setProgress(p: number, jump?: boolean): void;
  /** Step 6: who is on the list, in the order Maya, Sam, Lee. */
  setGuests(inside: readonly boolean[], jump?: boolean): void;
  setPointer(x: number, y: number): void;
  resize(): void;
  dispose(): void;
}

interface Options {
  canvas: HTMLCanvasElement;
  /** Name tags for Maya, Sam and Lee. The scene only moves them and fades them. */
  tags: readonly HTMLElement[];
  font: string;
  /** false: show the finished picture at once, without the short opening. */
  opening: boolean;
}

export function createDoorScene({ canvas, tags, font, opening }: Options): DoorScene {
  const renderer = new WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
  renderer.setClearColor(0x000000, 1);
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = VSMShadowMap;

  const scene = new Scene();
  const fog = scene.fog = new Fog(0x000000, 14, 30);
  const camera = new PerspectiveCamera(28, 1, 0.1, 60);

  // Light panels that exist only as reflections in the metal.
  const studio = new Scene();
  const panel = (w: number, h: number, x: number, y: number, z: number, light: number) => {
    const m = new Mesh(new PlaneGeometry(w, h), new MeshBasicMaterial({ color: new Color(light, light, light), side: DoubleSide }));
    m.position.set(x, y, z);
    m.lookAt(0, 0, 0);
    studio.add(m);
  };
  studio.add(new Mesh(new BoxGeometry(40, 40, 40), new MeshBasicMaterial({ color: 0x040405, side: BackSide })));
  panel(3, 14, -12, 5, 5, 8);
  panel(16, 2, 2, 13, 3, 6);
  panel(1.6, 10, 13, 3, 6, 5);
  // In front: dark at floor level, lighter towards the top, which gives the flat face of the frame its soft gradient.
  const sky = new Mesh(new PlaneGeometry(30, 9), new MeshBasicMaterial({ vertexColors: true, color: new Color(1.5, 1.5, 1.5), side: DoubleSide }));
  sky.geometry.setAttribute("color", new BufferAttribute(new Float32Array([1, 1, 0, 0].flatMap((k) => [k, k, k])), 3));
  sky.position.set(0, 3.4, 14);
  studio.add(sky);
  const pmrem = new PMREMGenerator(renderer);
  const environment = pmrem.fromScene(studio, 0.035).texture;
  scene.environment = environment;

  // The door frame.
  const door = new Group();
  door.position.y = MIDDLE;
  const metal = new MeshStandardMaterial({ color: 0x4a4a4e, metalness: 1, roughness: 0.34, dithering: true });
  const extruded = new ExtrudeGeometry(archShape(), { depth: 1.06, bevelEnabled: true, bevelThickness: 0.07, bevelSize: 0.07, bevelOffset: -0.07, bevelSegments: 8, curveSegments: 72 });
  extruded.translate(0, 0, -0.53);
  const frame = new Mesh(toCreasedNormals(extruded, 0.07), metal);
  frame.castShadow = frame.receiveShadow = true;
  // The flat logo, in the exact brand colors, laid over the frame and Maya at the very end.
  const flat = (geometry: BufferGeometry, color: string) => new Mesh(geometry, new MeshBasicMaterial({ color, toneMapped: false, transparent: true, opacity: 0, fog: false }));
  const letter = flat(new ShapeGeometry(archShape()), PAPER);
  letter.position.z = 0.61;
  door.add(frame, letter);
  scene.add(door);

  // A black wall, so that light leaves through the doorway alone.
  const wallShape = new Shape();
  wallShape.moveTo(-30, FOOT - 0.4).lineTo(30, FOOT - 0.4).lineTo(30, 14).lineTo(-30, 14).lineTo(-30, FOOT - 0.4);
  wallShape.holes.push(openingPath(new Path(), FOOT - 0.39));
  const wall = new Mesh(new ShapeGeometry(wallShape, 48), new MeshBasicMaterial({ color: 0x000000, side: DoubleSide }));
  wall.position.set(0, MIDDLE, -0.35);
  wall.castShadow = true;
  scene.add(wall);
  const wallFront = new Mesh(wall.geometry, wall.material);
  wallFront.position.set(0, MIDDLE, 0.1);
  scene.add(wallFront);

  const glassUniforms = { on: { value: 1 }, age: { value: 9 }, hit: { value: new Vector2() }, hole: { value: new Vector3() }, green: { value: new Color(GREEN) } };
  const glass = new Mesh(new ShapeGeometry(openingPath(new Shape()), 48), new ShaderMaterial({ ...GLASS, uniforms: glassUniforms, transparent: true, depthWrite: false, side: DoubleSide }));
  glass.position.set(0, MIDDLE, 0.3);
  scene.add(glass);

  // Floor: lit and shadowed below, the mirror picture added on top.
  const stone = new MeshStandardMaterial({ color: 0x1c1c1e, roughness: 0.62, metalness: 0, envMapIntensity: 0.03, dithering: true });
  const ground = new Mesh(new PlaneGeometry(60, 60), stone);
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);
  const mirror = new Reflector(new PlaneGeometry(60, 60), { textureWidth: 512, textureHeight: 512, clipBias: 0.001, multisample: 0, shader: FLOOR });
  const mirrorMaterial = mirror.material as ShaderMaterial;
  mirrorMaterial.transparent = true;
  mirrorMaterial.depthWrite = false;
  mirrorMaterial.blending = AdditiveBlending;
  mirror.rotation.x = -Math.PI / 2;
  mirror.position.y = 0.002;
  scene.add(mirror);

  // Light: one lamp behind the door, one near the app, a little from the front.
  const lamp = new SpotLight(0xffffff, 95, 24, 0.5, 0.4, 2);
  lamp.position.set(0.45, 3.1, -6.2);
  lamp.target.position.set(-0.1, 0, 1.2);
  lamp.castShadow = true;
  lamp.shadow.mapSize.setScalar(1024);
  lamp.shadow.radius = 5;
  lamp.shadow.blurSamples = 16;
  lamp.shadow.bias = -0.0002;
  lamp.shadow.camera.near = 2;
  scene.add(lamp, lamp.target);
  const inner = new PointLight(0xffffff, 14, 7, 1.8);
  inner.position.set(0, 1.9, -1.25);
  scene.add(inner);
  const front = new DirectionalLight(0xffffff, 0.35);
  front.position.set(-4, 6, 8);
  scene.add(front);

  // The app.
  const app = new Group();
  const body = new Mesh(new RoundedBoxGeometry(1.62, 2.14, 0.08, 6, 0.04), new MeshStandardMaterial({ color: 0x3a3a3d, metalness: 1, roughness: 0.3 }));
  const screenMaterial = new MeshBasicMaterial({ map: appPicture(font), toneMapped: false, fog: false });
  const screen = new Mesh(new PlaneGeometry(1.5, 2), screenMaterial);
  screen.position.z = 0.042;
  app.add(body, screen);
  scene.add(app);

  const glow = glowPicture();
  const halo = (color: string, size: number, opacity: number) => {
    const s = new Sprite(new SpriteMaterial({ map: glow, color, transparent: true, opacity, depthWrite: false, blending: AdditiveBlending, fog: false }));
    s.scale.setScalar(size);
    return s;
  };
  const appHalo = halo("#ffffff", 5.4, 0.2);
  appHalo.position.z = -0.2;
  app.add(appHalo);

  // The sign-in pages, on a shutter that comes down behind the wall and fills the doorway.
  const pageMaterial = new MeshBasicMaterial({ map: pagePicture(font), toneMapped: false, fog: false });
  const page = new Mesh(new PlaneGeometry(2 * INNER, HEIGHT), pageMaterial);
  scene.add(page);

  // Three people. Maya and Sam are on the list, Lee is not.
  const people = [
    { wait: [-0.62, 2.35], inside: [-0.4, -0.85] },
    { wait: [0.55, 3.1], inside: [0.5, -0.85] },
    { wait: [1.85, 2.6], inside: [0.05, -1.5] },
  ].map(({ wait, inside }) => {
    const material = new MeshPhysicalMaterial({ color: 0x8e8e93, roughness: 0.32, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.18, envMapIntensity: 1.5, dithering: true });
    const mesh = new Mesh(new SphereGeometry(BALL, 48, 32), material);
    mesh.castShadow = true;
    const light = halo(GREEN, 2, 0);
    mesh.add(light);
    scene.add(mesh);
    const path = new CatmullRomCurve3([[wait[0], wait[1]], [0, 1.1], [0, -0.35], [inside[0], inside[1]]].map(([x, z]) => new Vector3(x, BALL, z)), false, "centripetal");
    return { mesh, material, light, path };
  });

  const dot = flat(new CircleGeometry(0.4, 64), GREEN);
  letter.renderOrder = dot.renderOrder = 9;
  letter.material.depthTest = dot.material.depthTest = false;
  scene.add(dot);

  // ── State ──────────────────────────────────────────────────────────────────

  let goal = 0, p = 0, intro = opening ? 0 : 1, hitAge = 9, wasTouching = false, digits = 0;
  const pointer = new Vector2(), pointerGoal = new Vector2();
  // Step 6: who should be inside, how far in they are, and how white their ball is (black: not on the list).
  const listGoal = [1, 1, 0], list = [1, 1, 0], shade = [1, 1, 0];
  const v = new Vector3(), w = new Vector3();
  const tint = new Color(), white = new Color(0xe4e4e8), dark = new Color(0x2c2c30), green = new Color(GREEN), paper = new Color(PAPER), steel = new Color(0x4a4a4e);
  let width = 1, height = 1, raf = 0, last = 0, disposed = false;
  let quality = 1, slowFrames = 0, wasMoving = false;

  function place(): void {
    // Camera
    const tall = width < height; // the same rule as in home.css
    const [cx, cy, cz, lx, ly, lz, sx, sy] = track(p, CAMERA);
    const away = tall ? 1.5 : 1;
    camera.position.set(mix(lx, cx, away) + pointer.x * 0.5, mix(ly, cy, away) - pointer.y * 0.25, mix(lz, cz, away));
    camera.lookAt(lx, ly, lz);
    camera.setViewOffset(width, height, tall ? 0 : -sx * width, tall ? -sy * height : 0, width, height);
    camera.updateMatrixWorld();
    fog.near = 14 * away;
    fog.far = 30 * away;

    const [ax, ay, az, turn] = track(p, APP);
    app.position.set(ax, ay, az);
    app.rotation.set(0, -turn, 0);
    const [lit] = track(p, LIGHT);
    const [end] = track(p, ROLL);
    const [gone] = track(p, ROOM_GONE);
    app.visible = gone < 1;
    app.scale.setScalar(1 - 0.25 * gone);
    screenMaterial.color.setScalar(1 - gone);
    (appHalo.material as SpriteMaterial).opacity = 0.2 * (1 - gone) * mix(0.55, 1, lit);
    lamp.intensity = 95 * lit;
    inner.intensity = 14 * lit;
    front.intensity = 0.35 * (1 - end);

    // The door rolls over and turns into the flat logo.
    door.rotation.z = Math.PI * end;
    door.scale.z = mix(1, 0.02, end);
    metal.color.lerpColors(steel, paper, end);
    metal.metalness = 1 - end;
    metal.roughness = mix(0.34, 1, end);
    metal.envMapIntensity = 1 - end;
    metal.emissive.copy(paper).multiplyScalar(end);
    const [logo] = track(p, LOGO);
    letter.visible = dot.visible = logo > 0;
    letter.material.opacity = dot.material.opacity = logo;
    dot.position.set(DOT.x, MIDDLE + DOT.y, 0);
    ground.visible = mirror.visible = wall.visible = wallFront.visible = gone < 1;
    stone.color.setScalar(0.0116 * (1 - gone));
    mirrorMaterial.uniforms.strength.value = 0.24 * (1 - gone);

    // People
    const [mayaHere, mayaIn] = track(p, MAYA);
    const [samHere, samIn] = track(p, SAM);
    const [leeHere, leeAt] = track(p, LEE);
    const free = clamp((p - 5.9) / 0.08);
    const q = p < 0.3 ? intro : 1;
    const step = (a: number, b: number) => ease(clamp((q - a) / (b - a)));
    const inside = [mix(mayaIn, list[0], free) * step(0.58, 0.9), mix(samIn, list[1], free), mix(leeAt, list[2] > 0 ? list[2] : 0.1, free)];
    if (q < 1) inside[2] = q < 0.34 ? 0.365 * step(0, 0.3) : mix(0.365, 0.24, step(0.34, 0.54));
    const here = [mayaHere * step(0.36, 0.46), samHere, leeHere * step(0.05, 0.13)].map((x) => x * (1 - gone));

    let hole = 0;
    people.forEach(({ mesh, material, light, path }, i) => {
      const t = inside[i];
      path.getPoint(clamp(t), v);
      if (i === 0) v.x -= 1.9 * (1 - step(0.36, 0.6)); // in the opening Maya comes from the side
      const scale = i === 0 ? Math.max(here[0], end) : here[i];
      if (i === 0 && gone > 0) {
        w.copy(DOT).setY(MIDDLE + DOT.y);
        v.lerp(w, ease(clamp((p - 6.3) / 0.6)));
      }
      mesh.visible = scale > 0.001;
      mesh.position.copy(v);
      mesh.scale.setScalar(Math.max(scale, 0.001) * (i === 0 ? mix(1, 0.4 / BALL, end) : 1));
      const welcome = i === 0 && gone > 0 ? 1 : ease(clamp((t - 0.38) / 0.14));
      tint.lerpColors(dark, white, mix(i === 2 ? 0 : 1, shade[i], free));
      material.color.lerpColors(tint, green, welcome);
      material.emissive.copy(tint).multiplyScalar(0.13 * (1 - welcome)).lerp(green, welcome * mix(0.12, 1, end));
      material.envMapIntensity = 1.5 * (1 - end);
      material.clearcoat = 1 - end;
      (light.material as SpriteMaterial).opacity = welcome * 0.34 * (1 - end);
      const crossing = Math.sin(Math.PI * clamp((t - 0.38) / 0.34));
      if (scale > 0.5 && crossing > hole) {
        hole = crossing;
        // Seen from the camera, the hole stays around the ball.
        const k = (glass.position.z - camera.position.z) / (v.z - camera.position.z);
        glassUniforms.hole.value.set(mix(camera.position.x, v.x, k), mix(camera.position.y, v.y, k) - MIDDLE, (BALL + 0.13) * crossing);
      }
    });
    if (hole === 0) glassUniforms.hole.value.z = 0;

    // Lee touches the glass.
    const touching = here[2] > 0.5 && Math.abs(inside[2] - 0.365) < 0.004;
    if (touching && !wasTouching) {
      hitAge = 0;
      glassUniforms.hit.value.set(people[2].mesh.position.x, BALL - MIDDLE);
    }
    wasTouching = touching;
    glassUniforms.age.value = hitAge;
    glassUniforms.on.value = track(p, GLASS_THERE)[0];
    glass.visible = glassUniforms.on.value > 0;

    // The sign-in page comes down at step 4. At step 5 the code is typed while you scroll, then the page goes up again.
    const [down, typed] = track(p, PAGE);
    const closed = q < 1 ? step(0.14, 0.27) * (1 - step(0.54, 0.66)) : down;
    if (Math.floor(typed) !== digits) {
      digits = Math.floor(typed);
      pageMaterial.map?.dispose();
      pageMaterial.map = pagePicture(font, TYPED[digits]);
    }
    page.position.set(0, HEIGHT * (1.5 - closed) + 0.02, 0.05);
    page.visible = closed > 0.001;
    glassUniforms.on.value *= 1 - 0.7 * closed;

    // Name tags
    people.forEach(({ mesh }, i) => {
      const tag = tags[i];
      if (!tag) return;
      // Under the ball. Lee stands behind the others when he is inside, so his goes above.
      const above = i === 2 ? clamp((inside[2] - 0.6) / 0.2) : 0;
      w.copy(mesh.position).setY(mesh.position.y + mix(-BALL - 0.1, BALL + 0.42, above)).project(camera);
      const show = here[i] * (1 - gone) * step(0.9, 1);
      tag.style.opacity = String(show);
      tag.style.transform = `translate(${(w.x * 0.5 + 0.5) * width}px, ${(0.5 - w.y * 0.5) * height}px) translate(-50%, 0)`;
    });
  }

  function draw(now: number): void {
    raf = 0;
    // On a slow device draw fewer pixels instead of stuttering.
    if (wasMoving && now - last > 40) slowFrames++;
    if (slowFrames > 14 && quality > 0.5) {
      quality *= 0.75;
      slowFrames = 0;
      resize();
    }
    const dt = Math.min((now - last) / 1000, 0.05);
    last = now;
    const near = (a: number, b: number, speed: number) => (Math.abs(b - a) < 0.0004 ? b : mix(a, b, 1 - Math.exp(-dt * speed)));
    p = near(p, goal, 7);
    pointer.set(near(pointer.x, pointerGoal.x, 4), near(pointer.y, pointerGoal.y, 4));
    const towards = (x: number, to: number, step: number) => (to > x ? Math.min(to, x + step) : Math.max(to, x - step));
    listGoal.forEach((to, i) => {
      list[i] = towards(list[i], to, dt * 0.75);
      shade[i] = towards(shade[i], to, dt * 3);
    });
    intro = Math.min(1, intro + dt / 4.8);
    hitAge = Math.min(9, hitAge + dt);
    place();
    renderer.render(scene, camera);
    const moving = p !== goal || (p < 0.3 && intro < 1) || hitAge < 2.4 || !pointer.equals(pointerGoal) || list.some((x, i) => x !== listGoal[i]);
    wasMoving = moving;
    if (moving) request();
  }
  function request(): void {
    if (!raf && !disposed) raf = requestAnimationFrame(draw);
  }
  function resize(): void {
    width = Math.max(1, canvas.clientWidth);
    height = Math.max(1, canvas.clientHeight);
    const ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(6e6 / (width * height))) * quality;
    renderer.setPixelRatio(ratio);
    renderer.setSize(width, height, false);
    mirror.getRenderTarget().setSize(Math.round(width * ratio * 0.4), Math.round(height * ratio * 0.4));
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    request();
  }

  resize();
  return {
    ready: renderer.compileAsync(scene, camera).then(() => undefined),
    setProgress(next, jump) { goal = clamp(next, 0, LAST); if (jump) { p = goal; intro = 1; } request(); },
    setGuests(inside, jump) { inside.forEach((on, i) => { listGoal[i] = Number(on); if (jump) list[i] = shade[i] = Number(on); }); request(); },
    setPointer(x, y) { pointerGoal.set(x, y); request(); },
    resize,
    dispose() {
      disposed = true;
      cancelAnimationFrame(raf);
      scene.traverse((o) => {
        const { geometry, material } = o as Mesh;
        if (geometry instanceof BufferGeometry) geometry.dispose();
        for (const m of [material].flat()) m?.dispose?.();
      });
      pageMaterial.map?.dispose();
      screenMaterial.map?.dispose();
      glow.dispose();
      environment.dispose();
      pmrem.dispose();
      mirror.dispose();
      renderer.dispose();
    },
  };
}
