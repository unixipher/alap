// Finds you in the picture of your camera, and blurs what is behind you. Runs beside the page (see blur.js).
// All of it happens on this device.

// How wide a point of light gets, as a part of the shorter side of the picture
const RADIUS = { low: 0.012, medium: 0.024, high: 0.042 };
// The size of the picture in which we look for the person
const WIDTH = 256;
const HEIGHT = 144;
const SLOW = 14;
const TOO_LONG = 22;
// It is often half sure about pillows and chairs. They are not you.
const UNSURE = 0.62;
const SURE = 0.95;

const canSwap = "MediaStreamTrackProcessor" in self && "VideoTrackGenerator" in self; // Safari
let level = "medium";

onmessage = ({ data }) => {
  if (data.ask) return postMessage({ canSwap });
  if (data.level) level = data.level;
  if (data.track || data.readable) {
    run(data).catch((error) => postMessage({ broken: String(error) }));
  }
};

async function run({ track, readable, writable }) {
  const { ImageSegmenter } = await import("/blur/vision.mjs");
  const finder = await ImageSegmenter.createFromOptions(
    { wasmLoaderPath: "/blur/vision.js", wasmBinaryPath: "/blur/vision.wasm" },
    { baseOptions: { modelAssetPath: "/blur/person.tflite", delegate: "CPU" }, runningMode: "VIDEO", outputConfidenceMasks: true, outputCategoryMask: false },
  );
  if (track) {
    readable = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 }).readable;
    const generator = new VideoTrackGenerator();
    writable = generator.writable;
    postMessage({ track: generator.track }, [generator.track]);
  }
  const small = new OffscreenCanvas(WIDTH, HEIGHT).getContext("2d", { willReadFrequently: true });
  const now = new Uint8Array(WIDTH * HEIGHT);
  const mask = new Uint8Array(WIDTH * HEIGHT);
  const painter = makePainter();
  const reader = readable.getReader();
  const writer = writable.getWriter();
  let count = 0;
  let last = 0;
  let effort = 0; // how many milliseconds it takes to find you
  for (;;) {
    const { done, value: frame } = await reader.read();
    if (done) return;
    const { timestamp } = frame;
    // On a slow device, every second picture has to be enough.
    if (count++ % (effort > SLOW ? 2 : 1) === 0) {
      const start = performance.now();
      // An upright picture gets stretched. It finds you much better than in a small one with empty sides.
      small.drawImage(frame, 0, 0, WIDTH, HEIGHT);
      last = Math.max(last + 1, performance.now());
      finder.segmentForVideo(small.canvas, last, ({ confidenceMasks: [found] }) => {
        outline(found.getAsFloat32Array(), now);
        // A bit of the last one keeps a resting edge calm. Where you move, only the new one counts.
        for (let i = 0; i < mask.length; i++) {
          const change = Math.min(1, Math.abs(now[i] - mask[i]) / 90);
          mask[i] = count === 1 ? now[i] : mask[i] + (now[i] - mask[i]) * (0.4 + 0.6 * change);
        }
      });
      effort += (performance.now() - start - effort) * 0.1;
    }
    let result;
    try {
      painter.paint(frame, mask, RADIUS[level]);
      result = new VideoFrame(painter.canvas, { timestamp });
    } finally {
      frame.close();
    }
    await writer.write(result);
    if (count === 1) postMessage({ ready: true });
  }
}

// Turns how sure it is into an outline, from 0 to 255. Spots where it is unsure are not you, unless you are all around
// them. To know that, we walk in from the top and the sides, and see where we cannot get. Narrow openings do not count.
const OPENING = 3;
const seen = new Uint8Array(WIDTH * HEIGHT);
const path = new Uint16Array(WIDTH * HEIGHT);
function outline(sure, result) {
  for (let i = 0; i < result.length; i++) result[i] = Math.min(1, Math.max(0, (sure[i] - UNSURE) / (SURE - UNSURE))) * 255;
  const isYou = (x, y) => y >= HEIGHT || (x >= 0 && x < WIDTH && y >= 0 && result[y * WIDTH + x] > 127);
  seen.fill(0);
  let length = 0;
  let wide = true;
  const visit = (x, y) => {
    if (x < 0 || y < 0 || x >= WIDTH || y >= HEIGHT) return;
    const i = y * WIDTH + x;
    if (seen[i] || isYou(x, y)) return;
    if (wide && (isYou(x - OPENING, y) || isYou(x + OPENING, y) || isYou(x, y - OPENING) || isYou(x, y + OPENING))) return;
    seen[i] = 1;
    path[length++] = i;
  };
  const walk = (from, to) => {
    for (let next = from; next < (to ?? length); next++) {
      const x = path[next] % WIDTH;
      const y = (path[next] - x) / WIDTH;
      visit(x - 1, y);
      visit(x + 1, y);
      visit(x, y - 1);
      visit(x, y + 1);
    }
  };
  for (let x = 0; x < WIDTH; x++) visit(x, 0);
  for (let y = 0; y < HEIGHT; y++) { visit(0, y); visit(WIDTH - 1, y); }
  walk(0);
  // Now the last steps up to your edge
  wide = false;
  for (let step = 0, from = 0; step <= OPENING; step++) {
    const to = length;
    walk(from, to);
    from = to;
  }
  for (let i = 0; i < result.length; i++) if (!seen[i] && sure[i] > 0.3) result[i] = 255;
}

const VERTEX = `#version 300 es
out vec2 at;
void main() {
  at = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0;
  gl_Position = vec4(at * 2.0 - 1.0, 0, 1);
}`;
const START = `#version 300 es
precision highp float;
in vec2 at;
out vec4 color;
uniform sampler2D picture, person, near, soft;
uniform vec2 point;
uniform float radius;
`;
// A smaller picture, with the rough outline of the person as the fourth number
const SHRINK = `${START}
void main() {
  vec3 sum = vec3(0);
  for (int i = 0; i < 4; i++) sum += texture(picture, at + point * (vec2(i & 1, i >> 1) - 0.5) * 0.5).rgb;
  color = vec4(sum / 4.0, texture(person, vec2(at.x, 1.0 - at.y)).r);
}`;
// The outline is much too coarse for hair and shoulders. So each point looks at the points around it, and follows
// those that have its own color. This moves the outline to the real edge. (A "joint bilateral filter")
const FOLLOW = `${START}
void main() {
  vec4 here = texture(near, at);
  float sum = 0.0, all = 0.0;
  for (int y = -REACH; y <= REACH; y++) for (int x = -REACH; x <= REACH; x++) {
    vec4 there = texture(near, at + vec2(x, y) * point);
    vec3 other = there.rgb - here.rgb;
    float weight = exp(-float(x * x + y * y) / float(REACH * REACH) - other.x * other.x * SHARP - other.y * other.y * SHARP - other.z * other.z * SHARP);
    sum += there.a * weight;
    all += weight;
  }
  color = vec4(here.rgb, sum / all);
}`;
// The picture without the person, so they get no glow around them. Light adds up as in a lens, so it is squared.
const TAKE_OUT = `${START}
void main() {
  vec4 here = texture(near, at);
  color = vec4(here.rgb * here.rgb, 1) * max(1.0 - smoothstep(0.05, 0.5, here.a), 0.0005);
}`;
// Every point of light becomes a disc, as in a camera. Bright ones shine more.
const LENS = `${START}
void main() {
  color = vec4(0);
  for (int i = 0; i < POINTS; i++) {
    float angle = float(i) * 2.39996;
    vec4 there = texture(soft, at + point * radius * sqrt((float(i) + 0.5) / float(POINTS)) * vec2(cos(angle), sin(angle)));
    vec3 light = there.rgb / there.a;
    color += there * (1.0 + 3.0 * pow(max(light.r, max(light.g, light.b)), 4.0));
  }
  color /= float(POINTS);
}`;
const SMOOTH = `${START}
void main() {
  color = vec4(0);
  for (int i = 0; i < 9; i++) color += texture(soft, at + point * (vec2(i % 3, i / 3) - 1.0) * 1.3) / 9.0;
}`;
// The full picture, once more following the colors, so single hairs stay sharp
const TOGETHER = `${START}
void main() {
  vec3 here = texture(picture, at).rgb;
  float sum = 0.0, all = 0.0;
  for (int y = -REACH; y <= REACH; y++) for (int x = -REACH; x <= REACH; x++) {
    vec4 there = texture(near, at + vec2(x, y) * point);
    vec3 other = there.rgb - here;
    float weight = exp(-float(x * x + y * y) * 0.4 - (other.x * other.x + other.y * other.y + other.z * other.z) * 90.0) + 0.00001;
    sum += there.a * weight;
    all += weight;
  }
  vec4 behind = texture(soft, at);
  color = vec4(mix(sqrt(behind.rgb / behind.a), here, smoothstep(0.3, 0.7, sum / all)), 1);
}`;

function makePainter() {
  const canvas = new OffscreenCanvas(2, 2);
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, desynchronized: true });
  if (!gl?.getExtension("EXT_color_buffer_float") && !gl?.getExtension("EXT_color_buffer_half_float")) throw new Error("No WebGL");

  const program = (code) => {
    const made = gl.createProgram();
    for (const [type, text] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, code]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, text);
      gl.compileShader(shader);
      gl.attachShader(made, shader);
    }
    gl.linkProgram(made);
    if (!gl.getProgramParameter(made, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(made));
    gl.useProgram(made);
    ["picture", "person", "near", "soft"].forEach((name, n) => gl.uniform1i(gl.getUniformLocation(made, name), n));
    const [dot, radius] = ["point", "radius"].map((name) => gl.getUniformLocation(made, name));
    return { made, dot, radius };
  };
  const texture = (place) => {
    const made = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + place);
    gl.bindTexture(gl.TEXTURE_2D, made);
    for (const side of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, side, gl.LINEAR);
    for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, side, gl.CLAMP_TO_EDGE);
    return made;
  };
  // The graphics chip of a slow device gets less to do.
  const makeSteps = (light) => ({
    side: light ? 240 : 360,
    shrink: program(SHRINK),
    follow: (light ? [[2, 60]] : [[4, 60], [3, 120]]).map(([reach, sharp]) =>
      program(FOLLOW.replaceAll("REACH", reach).replaceAll("SHARP", `${sharp}.0`))),
    takeOut: program(TAKE_OUT),
    lens: program(LENS.replaceAll("POINTS", light ? 20 : 64)),
    smooth: program(SMOOTH),
    together: program(TOGETHER.replaceAll("REACH", light ? 1 : 2)),
  });
  let steps = makeSteps(false);
  let light = false;
  let painted = 0;
  let slow = 0;
  const picture = texture(0);
  const person = texture(1);
  const pair = (place) => [0, 1].map(() => ({ texture: texture(place), target: gl.createFramebuffer() }));
  const near = pair(2); // smaller pictures with the outline
  const soft = pair(3); // what is behind the person
  let shape = "";

  const use = (place, texture) => {
    gl.activeTexture(gl.TEXTURE0 + place);
    gl.bindTexture(gl.TEXTURE_2D, texture);
  };
  const resize = (place, all, w, h, kind, type) => {
    for (const { texture, target } of all) {
      use(place, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, kind, w, h, 0, gl.RGBA, type, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, target);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    }
  };
  // `size` is of what we draw, and `dot` is one point of what we read.
  const draw = (step, target, size, dot, radius = 0) => {
    gl.useProgram(step.made);
    gl.uniform2f(step.dot, 1 / dot[0], 1 / dot[1]);
    gl.uniform1f(step.radius, radius);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.viewport(0, 0, ...size);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  // Waits for the graphics chip now and then, to see how long it needs.
  function check(start) {
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    slow = performance.now() - start > TOO_LONG ? slow + 1 : 0;
    if (slow < 3) return;
    light = true;
    steps = makeSteps(true);
    shape = "";
  }

  function paint(frame, mask, radius) {
    const start = performance.now();
    const { side, shrink, follow, takeOut, lens, smooth, together } = steps;
    const { displayWidth: width, displayHeight: height } = frame;
    // The shorter side counts, so an upright picture gets the same blur.
    const sized = (side) => [width, height].map((length) => Math.round((length * side) / Math.min(width, height)));
    const middle = sized(side);
    const small = sized(240);
    if (shape !== `${width} ${height}`) {
      shape = `${width} ${height}`;
      Object.assign(canvas, { width, height });
      resize(2, near, ...middle, gl.RGBA8, gl.UNSIGNED_BYTE);
      resize(3, soft, ...small, gl.RGBA16F, gl.HALF_FLOAT);
    }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    use(0, picture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    use(1, person);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, WIDTH, HEIGHT, 0, gl.RED, gl.UNSIGNED_BYTE, mask);

    use(2, null);
    use(3, null);
    draw(shrink, near[0].target, middle, middle);
    use(2, near[0].texture);
    let [from, to] = near;
    follow.forEach((step, n) => {
      draw(step, to.target, middle, n === 0 ? middle.map((side) => side / 2) : middle);
      use(2, to.texture);
      [from, to] = [to, from];
    });
    draw(takeOut, soft[0].target, small, small);
    use(3, soft[0].texture);
    draw(lens, soft[1].target, small, small, radius * 240);
    use(3, soft[1].texture);
    draw(smooth, soft[0].target, small, small);
    use(3, soft[0].texture);
    draw(together, null, [width, height], middle);
    // Not the first ones, as they are always slow
    if (!light && painted++ > 5 && (painted < 30 || painted % 30 === 0)) check(start);
  }
  return { canvas, paint };
}
