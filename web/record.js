// Records a call: everyone's picture in one video, all the sound, and what the captions heard.
// It saves a small locked piece every two seconds, so a long call needs no more memory than a short one.

import { hueOf, initials } from "./paint.js";
import { newRecording } from "./recordings.js";

const WIDTH = 1280;
const HEIGHT = 720;
const FRAMES = 24; // in a second
const PIECE = 2000; // milliseconds
const VIDEO_RATE = 1_500_000; // bits in a second, about 700 MB in an hour
const SOUND_RATE = 96_000;
const GAP = 8;
const TYPES = [
  "video/mp4;codecs=avc1.640028,mp4a.40.2", // plays everywhere
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm",
  "video/mp4",
];
const typeToUse = () => TYPES.find((type) => MediaRecorder.isTypeSupported(type));

export const canRecord = "MediaRecorder" in window && "indexedDB" in window && "captureStream" in HTMLCanvasElement.prototype
  && Boolean(typeToUse());

export class Recorder {
  // `people()` gives who is there now: [{ name, video, isScreen, notes }], without a video when it is off.
  // A whiteboard comes as a canvas. `notes` is a canvas with what was drawn on a screen.
  // `broken()` is called when it cannot go on.
  constructor({ room, names, people, broken }) {
    this.people = people;
    this.broken = broken;
    this.info = { room, names, at: Date.now(), seconds: 0, type: "", size: 0, lines: [] };
    this.saved = newRecording(this.info);
    this.speaking = new Map(); // place -> the line that is not finished
    this.sounds = [];
    this.work = Promise.resolve();
    this.over = false;

    this.audio = new AudioContext({ latencyHint: "playback" });
    this.audio.resume().catch(() => {});
    this.mixed = this.audio.createMediaStreamDestination();
    const canvas = Object.assign(document.createElement("canvas"), { width: WIDTH, height: HEIGHT });
    this.canvas = canvas;
    this.pen = canvas.getContext("2d", { alpha: false });
    this.draw();
    // A canvas of a page that is not visible gives no pictures by itself. Where we can, we hand them over.
    if ("MediaStreamTrackGenerator" in window && "VideoFrame" in window) {
      this.picture = new MediaStreamTrackGenerator({ kind: "video" });
      this.writer = this.picture.writable.getWriter();
    } else [this.picture] = canvas.captureStream(FRAMES).getVideoTracks();

    this.recorder = new MediaRecorder(new MediaStream([this.picture, ...this.mixed.stream.getAudioTracks()]), {
      mimeType: typeToUse(), videoBitsPerSecond: VIDEO_RATE, audioBitsPerSecond: SOUND_RATE,
      videoKeyFrameIntervalDuration: PIECE, // an MP4 is only written at a whole picture, so there must be one in each piece
    });
    this.info.type = this.recorder.mimeType;
    this.finished = new Promise((done) => (this.recorder.onstop = done));
    this.recorder.ondataavailable = ({ data }) => this.keep(data);
    this.recorder.onerror = ({ error }) => this.fail(error);
    this.recorder.start(PIECE);
    this.clock = new Worker("/clock-worker.js");
    this.clock.onmessage = () => this.tick();
    this.clock.postMessage(1000 / FRAMES);
  }

  get seconds() { return (Date.now() - this.info.at) / 1000; }

  fail(error) {
    if (this.failed) return;
    this.failed = true;
    console.warn("Recording:", error);
    this.broken();
  }

  keep(data) {
    if (!this.over) this.info.seconds = this.seconds;
    this.work = this.work.then(async () => {
      if (!data.size || this.failed) return;
      this.info.size += data.size;
      await this.saved.save(await data.arrayBuffer());
    }).catch((error) => this.fail(error));
  }

  // ---------- sound ----------

  setTrack(place, track = null) {
    const old = this.sounds[place];
    if (this.over || (old?.track ?? null) === track) return;
    old?.node.disconnect();
    this.sounds[place] = track && { track, node: this.audio.createMediaStreamSource(new MediaStream([track])) };
    this.sounds[place]?.node.connect(this.mixed);
  }

  // ---------- the transcript ----------

  hear(place, name, text, isEnd) {
    if (this.over) return;
    const line = this.speaking.get(place) ?? { at: Math.max(0, this.seconds - 1), name };
    line.text = text;
    if (isEnd) {
      this.info.lines.push(line);
      this.speaking.delete(place);
    } else this.speaking.set(place, line);
  }

  // ---------- the picture ----------

  tick() {
    if (this.over) return;
    this.draw();
    if (!this.writer || this.writer.desiredSize <= 0) return; // a slow computer leaves a picture out
    const frame = new VideoFrame(this.canvas, { timestamp: performance.now() * 1000 });
    this.writer.write(frame).catch(() => frame.close());
  }

  draw() {
    const { pen } = this;
    pen.fillStyle = "#0e1214";
    pen.fillRect(0, 0, WIDTH, HEIGHT);
    const people = this.people();
    const screen = people.find(({ isScreen, video }) => isScreen && video);
    const others = people.filter((person) => person !== screen);
    if (screen) {
      const strip = others.length ? 240 : 0;
      this.drawOne(screen, GAP, GAP, WIDTH - strip - GAP * (strip ? 3 : 2), HEIGHT - GAP * 2);
      const high = Math.min(150, (HEIGHT - GAP * (others.length + 1)) / others.length);
      others.forEach((person, n) => this.drawOne(person, WIDTH - strip - GAP, GAP + n * (high + GAP), strip, high));
      return;
    }
    const wide = Math.ceil(Math.sqrt(others.length));
    const rows = Math.ceil(others.length / wide);
    const [width, height] = [(WIDTH - GAP * (wide + 1)) / wide, (HEIGHT - GAP * (rows + 1)) / rows];
    others.forEach((person, n) => {
      const row = Math.floor(n / wide);
      const empty = Math.max(0, (row + 1) * wide - others.length) * (width + GAP); // the last row is in the middle
      this.drawOne(person, GAP + (n % wide) * (width + GAP) + empty / 2, GAP + row * (height + GAP), width, height);
    });
  }

  drawOne({ name, video, isScreen, notes }, x, y, width, height) {
    const { pen } = this;
    pen.save();
    pen.beginPath();
    pen.roundRect(x, y, width, height, 20);
    pen.clip();
    pen.fillStyle = "#283034";
    pen.fillRect(x, y, width, height);
    pen.textBaseline = "middle";
    const [videoWidth, videoHeight] = [video?.videoWidth ?? video?.width, video?.videoHeight ?? video?.height];
    if (videoWidth && (video.readyState ?? 2) >= 2) {
      // A screen is always whole. A face fills its place.
      const size = (isScreen ? Math.min : Math.max)(width / videoWidth, height / videoHeight);
      const [w, h] = [videoWidth * size, videoHeight * size];
      for (const picture of [video, notes]) if (picture) pen.drawImage(picture, x + (width - w) / 2, y + (height - h) / 2, w, h);
    } else {
      const round = Math.min(width, height) / 5;
      pen.fillStyle = `hsl(${hueOf(name)} 62% 45%)`;
      pen.beginPath();
      pen.arc(x + width / 2, y + height / 2, round, 0, 2 * Math.PI);
      pen.fill();
      pen.fillStyle = "#fff";
      pen.font = `500 ${round * 0.75}px "DM Sans", system-ui, sans-serif`;
      pen.textAlign = "center";
      pen.fillText(initials(name), x + width / 2, y + height / 2);
    }
    pen.font = '500 18px "DM Sans", system-ui, sans-serif';
    pen.textAlign = "left";
    const long = Math.min(pen.measureText(name).width, width - 48);
    pen.fillStyle = "rgba(14, 18, 20, 0.8)";
    pen.beginPath();
    pen.roundRect(x + 10, y + height - 42, long + 28, 32, 16);
    pen.fill();
    pen.fillStyle = "#fff";
    pen.fillText(name, x + 24, y + height - 25, long);
    pen.restore();
  }

  // ---------- the end ----------

  // Frees everything at once, and returns when the last piece is saved.
  async stop() {
    if (this.over) return this.ended;
    this.info.seconds = this.seconds;
    this.info.lines.push(...this.speaking.values());
    this.over = true;
    return (this.ended = this.finish());
  }

  async finish() {
    this.clock.terminate();
    if (this.recorder.state !== "inactive") this.recorder.stop();
    await this.finished;
    for (const sound of this.sounds) sound?.node.disconnect();
    this.sounds = [];
    this.picture.stop();
    this.audio.close().catch(() => {});
    this.canvas.width = this.canvas.height = 0;
    await this.work;
    if (this.info.size && !this.failed) await this.saved.save().catch((error) => console.warn(error));
  }
}
