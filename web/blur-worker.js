// Finds you in the picture of your camera, and blurs what is behind you. Runs beside the page (see blur.js).
// All of it happens on this device.

// How large the picture is that we blur. A smaller one gets softer when it is made big again.
const HEIGHTS = { low: 360, medium: 180, high: 90 };
// The size of the picture in which we look for the person
const WIDTH = 256;
const HEIGHT = 144;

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
  const mask = new Uint8Array(WIDTH * HEIGHT);
  const painter = makePainter();
  const reader = readable.getReader();
  const writer = writable.getWriter();
  let count = 0;
  let last = 0;
  for (;;) {
    const { done, value: frame } = await reader.read();
    if (done) return;
    const { displayWidth: width, displayHeight: height, timestamp } = frame;
    // The whole picture has to fit, also an upright one from a phone.
    const scale = Math.min(WIDTH / width, HEIGHT / height);
    const part = [width * scale, height * scale];
    // Every second picture is enough, as people do not move that fast.
    if (count++ % 2 === 0) {
      small.clearRect(0, 0, WIDTH, HEIGHT);
      small.drawImage(frame, 0, 0, ...part);
      last = Math.max(last + 1, performance.now());
      finder.segmentForVideo(small.canvas, last, ({ confidenceMasks: [found] }) => {
        const person = found.getAsFloat32Array();
        // A bit of the last one keeps the edge calm.
        for (let i = 0; i < mask.length; i++) mask[i] = count === 1 ? person[i] * 255 : mask[i] * 0.35 + person[i] * 255 * 0.65;
      });
    }
    let result;
    try {
      painter.paint(frame, mask, [part[0] / WIDTH, part[1] / HEIGHT], HEIGHTS[level]);
      result = new VideoFrame(painter.canvas, { timestamp });
    } finally {
      frame.close();
    }
    await writer.write(result);
    if (count === 1) postMessage({ ready: true });
  }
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
uniform sampler2D picture, person, soft;
uniform vec2 part, step;
float isPerson(vec2 at) { return texture(person, vec2(at.x, 1.0 - at.y) * part).r; }
`;
// The picture without the person, so they get no glow around them. The last number says how much is left.
const TAKE_OUT = `${START}
void main() {
  float keep = 1.0 - smoothstep(0.2, 0.6, isPerson(at));
  color = vec4(texture(picture, at).rgb, 1) * max(keep, 0.004);
}`;
const BLUR = `${START}
void main() {
  color = vec4(0);
  float sum = 0.0;
  for (int i = -4; i <= 4; i++) {
    float weight = exp(-float(i * i) / 8.0);
    color += texture(soft, at + step * float(i)) * weight;
    sum += weight;
  }
  color /= sum;
}`;
const TOGETHER = `${START}
void main() {
  vec4 behind = texture(soft, at);
  color = vec4(mix(behind.rgb / behind.a, texture(picture, at).rgb, smoothstep(0.35, 0.75, isPerson(at))), 1);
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
    ["picture", "person", "soft"].forEach((name, n) => gl.uniform1i(gl.getUniformLocation(made, name), n));
    return { made, part: gl.getUniformLocation(made, "part"), step: gl.getUniformLocation(made, "step") };
  };
  const texture = (place) => {
    const made = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + place);
    gl.bindTexture(gl.TEXTURE_2D, made);
    for (const side of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, side, gl.LINEAR);
    for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, side, gl.CLAMP_TO_EDGE);
    return made;
  };
  const takeOut = program(TAKE_OUT);
  const blur = program(BLUR);
  const together = program(TOGETHER);
  const picture = texture(0);
  const person = texture(1);
  const soft = [0, 1].map(() => ({ texture: texture(2), target: gl.createFramebuffer() }));
  let size = "";

  const draw = ({ made, part, step }, target, width, height, partNow, stepNow = [0, 0]) => {
    gl.useProgram(made);
    gl.uniform2fv(part, partNow);
    gl.uniform2fv(step, stepNow);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.viewport(0, 0, width, height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  function paint(frame, mask, part, softHeight) {
    const { displayWidth: width, displayHeight: height } = frame;
    const shape = width / height;
    // The shorter side counts, so an upright picture gets the same blur.
    const [w, h] = shape > 1 ? [Math.round(softHeight * shape), softHeight] : [softHeight, Math.round(softHeight / shape)];
    if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
    if (size !== `${w} ${h}`) {
      size = `${w} ${h}`;
      for (const { texture, target } of soft) {
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, target);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      }
    }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, picture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, person);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, WIDTH, HEIGHT, 0, gl.RED, gl.UNSIGNED_BYTE, mask);

    gl.activeTexture(gl.TEXTURE2);
    const [a, b] = soft;
    gl.bindTexture(gl.TEXTURE_2D, null);
    draw(takeOut, a.target, w, h, part);
    for (let i = 0; i < 2; i++) {
      gl.bindTexture(gl.TEXTURE_2D, a.texture);
      draw(blur, b.target, w, h, part, [1 / w, 0]);
      gl.bindTexture(gl.TEXTURE_2D, b.texture);
      draw(blur, a.target, w, h, part, [0, 1 / h]);
    }
    gl.bindTexture(gl.TEXTURE_2D, a.texture);
    draw(together, null, width, height, part);
  }
  return { canvas, paint };
}
