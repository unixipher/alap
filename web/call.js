// Your camera, microphone and screen, and the connection that carries them to our server.
// You send your video once. The server passes it on, and sends you the video of the others.

import { canLock, CONNECTION, Lock } from "./lock.js";
import { blurBackground, setWantedBlur, wantedBlur } from "./blur.js";
import { mix, takeNoiseOut, wantsQuiet } from "./sound.js";

export const SLOTS = 7; // the most other people in a call

const CONNECT_LIMIT = 12_000;
const LOST_LIMIT = 6_000;

// Sound needs little, and it matters most. It gets less only when there is almost no internet.
const SOUND_RATE = 40_000;
const WEAK_SOUND_RATE = 16_000;
const TAB_SOUND_RATE = 96_000; // music needs more than a voice
const WEAK = 150_000;

// On slow internet, how long we try a bigger size, and how long we wait before that.
const TRY = 4_000;
const PATIENCE = 5_000;

const CAMERA = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } };
// Our noise filter and the one of the browser would spoil each other.
// The echo protection takes what your speakers play out of your microphone, so it is always on. Do not ask for the
// newer "all": the browser agrees, and then ends the microphone where it cannot listen to the whole computer.
const soundFor = (quiet) => ({ echoCancellation: true, noiseSuppression: !quiet, autoGainControl: true });
const SCREEN = { width: { max: 1920 }, height: { max: 1080 }, frameRate: { ideal: 60, max: 60 } };
// The sound of a tab goes with it, but never the sound of the call, or people would hear themselves.
const SHARE = {
  video: SCREEN,
  audio: { restrictOwnAudio: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  systemAudio: "exclude",
  selfBrowserSurface: "exclude",
};

// Your video goes out once, in full size. Only when there are more people, the smaller sizes are made too.
// `needs` is the internet speed for a size, and `most` lets it use what is there when a bigger one does not fit.
const SIZES = [
  { rid: "q", needs: 0, scaleResolutionDownBy: 4, maxBitrate: 250_000, most: 700_000, maxFramerate: 30 },
  { rid: "h", needs: 550_000, scaleResolutionDownBy: 2, maxBitrate: 2_500_000, most: 3_000_000, maxFramerate: 60 },
  { rid: "f", needs: 2_200_000, scaleResolutionDownBy: 1, maxBitrate: 12_000_000, most: 12_000_000, maxFramerate: 60 },
];
const settingsOf = ({ rid, scaleResolutionDownBy, maxBitrate, maxFramerate }) =>
  ({ rid, scaleResolutionDownBy, maxBitrate, maxFramerate, active: false });

// The biggest size for this speed. It does not go down too easily.
const sizeFor = (rate, now) => [2, 1, 0].find((n) => rate >= SIZES[n].needs * (now >= n ? 0.75 : 1));

// Asks for the camera and microphone. Without a camera, the call uses sound only.
export async function openCamera() {
  if (!navigator.mediaDevices) throw new Error("Video calls need a secure (https) address.");
  // Never without encryption
  if (!canLock()) throw new Error("This browser cannot protect your call. Please update it, then try again.");
  const audio = soundFor(wantsQuiet());
  try {
    return await navigator.mediaDevices.getUserMedia({ video: { ...CAMERA, facingMode: "user" }, audio });
  } catch {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio });
    } catch {
      throw new Error("Allow the camera and microphone in your browser, then try again.");
    }
  }
}

export class Call {
  // `on` has: track(slot, track), connected(), lost(), changed(), secret(to, data)
  constructor(stream, on) {
    this.on = on;
    this.over = false;
    this.recording = false; // you record the call, and the others see that
    this.translating = false; // an AI service reads what the others say, and they see that too
    this.microphone = stream.getAudioTracks()[0];
    this.filter = null; // takes the noise out
    this.silent = false;
    this.tabSound = null; // the sound of a tab that you share
    this.mixer = null; // puts your voice and the tab together
    this.sound = this.microphone; // what the others hear
    this.wiring = Promise.resolve();
    this.turning = false;
    this.camera = stream.getVideoTracks()[0] ?? null;
    this.blur = "off";
    this.blurred = null; // makes the picture with a blurred background
    this.cameraWork = Promise.resolve();
    this.ending = new AbortController();
    this.facing = "user"; // or "environment", the camera on the back of a phone
    this.screen = null;
    this.peer = null;
    this.lock = new Lock((to, data) => this.on.secret(to, data));
  }

  // ---------- connection ----------

  // Starts a fresh connection. Returns what to send to the server.
  async offer() {
    this.disconnect();
    const peer = (this.peer = new RTCPeerConnection(CONNECTION));
    this.changing = null;
    this.wanted = [];
    this.size = 2;
    this.top = -1; // the biggest size that somebody watches
    this.trust(0);
    this.patience = PATIENCE;
    this.soundRate = SOUND_RATE;
    this.answered = new Promise((done) => (this.setAnswered = done));
    this.soundLine = peer.addTransceiver(this.sound, {
      direction: "sendonly",
      sendEncodings: [{ maxBitrate: SOUND_RATE, priority: "high", networkPriority: "high" }],
    });
    const { rid, ...full } = settingsOf(SIZES[2]);
    this.full = { sender: peer.addTransceiver("video", { direction: "sendonly", sendEncodings: [full] }).sender };
    this.small = { sender: peer.addTransceiver("video", { direction: "sendonly", sendEncodings: SIZES.slice(0, 2).map(settingsOf) }).sender };
    const slots = new Map();
    for (const kind of ["audio", "video"]) {
      for (let slot = 0; slot < SLOTS; slot++) slots.set(peer.addTransceiver(kind, { direction: "recvonly" }), slot);
    }
    preferHardwareVideo(peer);
    await this.lock.reset();
    if (peer !== this.peer) throw new Error("The call is over");
    this.lock.onSender(this.soundLine.sender, false);
    for (const { sender } of [this.full, this.small]) this.lock.onSender(sender, true);
    for (const [{ receiver }, slot] of slots) this.lock.onReceiver(receiver, receiver.track.kind === "video", slot);

    peer.ontrack = ({ transceiver, track }) => this.on.track(slots.get(transceiver), track);
    peer.onconnectionstatechange = () => {
      if (peer !== this.peer) return;
      if (peer.connectionState === "connected") {
        clearTimeout(this.timer);
        clearInterval(this.fitting);
        this.fitting = setInterval(() => this.fit().catch((error) => console.warn(error)), 1500);
        this.on.connected();
      } else if (peer.connectionState === "disconnected") {
        this.loseAfter(LOST_LIMIT);
      } else if (peer.connectionState === "failed") {
        this.loseAfter(0);
      }
    };
    await peer.setLocalDescription();
    return peer.localDescription.sdp;
  }

  async accept(sdp) {
    if (this.peer?.signalingState !== "have-local-offer") return;
    this.loseAfter(CONNECT_LIMIT);
    await this.peer.setRemoteDescription({ type: "answer", sdp });
    this.setAnswered();
  }

  loseAfter(time) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.disconnect();
      this.on.lost();
    }, time);
  }

  disconnect() {
    clearTimeout(this.timer);
    clearInterval(this.fitting);
    this.peer?.close();
    this.peer = null;
  }

  // The server says which sizes somebody watches, and how many bits each may use: [["f", 4000000]]
  setLayers(wanted) {
    this.wanted = wanted;
    return this.fit();
  }

  // Sends what your internet can carry. Fewer bits come first, then a smaller picture, and sound comes last.
  // Browsers refuse two changes at the same time, so they wait for each other.
  fit() {
    const { peer } = this;
    this.changing = Promise.all([this.answered, this.changing?.catch(() => {})]).then(async () => {
      if (!peer || peer !== this.peer) return;
      const stats = [...(await peer.getStats()).values()];
      const path = stats.find((s) => s.type === "candidate-pair" && s.nominated && s.availableOutgoingBitrate);
      if (peer !== this.peer) return;
      const rate = path?.availableOutgoingBitrate ?? Infinity;
      await this.fitVideo(peer.connectionState === "connected" ? rate : Infinity);
      const soundRate = rate < WEAK ? WEAK_SOUND_RATE : this.tabSound ? TAB_SOUND_RATE : SOUND_RATE;
      const settings = this.soundLine.sender.getParameters();
      if (settings.encodings?.length && soundRate !== this.soundRate) {
        settings.encodings[0].maxBitrate = soundRate;
        await this.soundLine.sender.setParameters(settings);
        this.soundRate = soundRate;
      }
    });
    return this.changing;
  }

  // The browser learns the real speed only by sending. So try a bigger size for a moment, and measure then.
  trust(size) {
    if (size) this.size = size;
    this.trying = true;
    this.until = performance.now() + TRY;
  }

  sizeNow(rate) {
    const now = performance.now();
    if (now < this.until) return this.size;
    const size = sizeFor(rate, this.size);
    if (this.trying) {
      this.trying = false;
      this.patience = size < this.size ? Math.min(this.patience * 2, 60_000) : PATIENCE;
    }
    if (size === 2 || now < this.until + this.patience) return size;
    this.trust(size + 1);
    return this.size;
  }

  async fitVideo(rate) {
    const wanted = new Map(this.wanted);
    const top = SIZES.findLastIndex(({ rid }) => wanted.has(rid));
    if (top > this.top) this.trust(2);
    this.top = top;
    this.size = this.sizeNow(rate);
    const full = [];
    const small = [];
    if (wanted.size === 1 && wanted.has("f")) {
      // Everyone gets the same video, so we can resize it.
      const limit = wanted.get("f");
      this.received = sizeFor(limit, this.received);
      const size = SIZES[Math.min(this.size, this.received)];
      full.push({ ...size, maxBitrate: Math.min(limit, size.most) });
    } else {
      // Sizes that are too big for your internet become the biggest one that fits.
      SIZES.forEach((size, n) => {
        if (n > this.size) return;
        const bigger = n === this.size && SIZES.slice(n + 1).some(({ rid }) => wanted.has(rid));
        if (!bigger && !wanted.has(size.rid)) return;
        const maxBitrate = bigger ? size.most : Math.min(wanted.get(size.rid), size.maxBitrate);
        (n === 2 ? full : small).push({ ...size, maxBitrate });
      });
    }
    await this.make(this.full, full);
    await this.make(this.small, small);
  }

  // Makes these sizes. A line without any gets no picture, which frees its memory.
  async make(line, sizes) {
    const { sender } = line;
    const picture = sizes.length ? this.picture : null;
    if (sender.track !== picture) await sender.replaceTrack(picture);
    const sent = JSON.stringify(sizes);
    if (sent === line.sent) return;
    // Keep the size and speed, and make the picture softer. The second choice is for browsers that do not know the first.
    for (const degradationPreference of ["maintain-framerate-and-resolution", "maintain-framerate"]) {
      const settings = { ...sender.getParameters(), degradationPreference };
      settings.encodings.forEach((encoding, n) => {
        const size = line === this.full ? sizes[0] : sizes.find(({ rid }) => rid === (encoding.rid ?? SIZES[n].rid));
        encoding.active = Boolean(size);
        if (!size) return;
        for (const key of ["scaleResolutionDownBy", "maxBitrate", "maxFramerate"]) encoding[key] = size[key];
      });
      try {
        await sender.setParameters(settings);
        line.sent = sent;
        return;
      } catch (error) {
        console.warn(error);
      }
    }
  }

  // ---------- what you send ----------

  get picture() { return this.screen ?? this.blurred?.track ?? this.camera; }
  get muted() { return this.silent; }
  set muted(yes) {
    this.silent = yes;
    this.applyMute();
    this.on.changed();
  }
  // Mutes your voice only. The sound of a tab that you share goes on.
  applyMute() {
    this.microphone.enabled = !this.silent;
    if (this.filter) this.filter.track.enabled = !this.silent;
  }
  get state() {
    const picture = this.screen ? "screen" : this.camera ? "camera" : "off";
    return { muted: this.muted, picture, turning: this.turning, playing: Boolean(this.tabSound), recording: this.recording, translating: this.translating };
  }

  get quiet() { return Boolean(this.filter); }

  async setQuiet(on) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: soundFor(on) });
    await this.useMicrophone(stream.getAudioTracks()[0], on);
  }

  async useMicrophone(microphone, quiet) {
    let filter = null;
    try {
      if (quiet) filter = await takeNoiseOut(microphone, () => this.setQuiet(false).catch((error) => console.error(error)));
    } catch (error) {
      // Without our filter, the one of the browser is better than nothing.
      console.warn(error);
      if (microphone !== this.microphone) microphone.stop();
      return this.over || this.setQuiet(false);
    }
    const old = { microphone: this.microphone, filter: this.filter };
    if (!this.over) {
      this.microphone = microphone;
      this.filter = filter;
      this.applyMute();
      await this.connectSound();
      this.on.changed();
    }
    // The old ones, or the new ones when the call ended meanwhile
    if (this.microphone !== microphone) microphone.stop();
    if (this.filter !== filter) filter?.stop();
    if (this.microphone !== old.microphone) old.microphone.stop();
    if (this.filter !== old.filter) old.filter?.stop();
  }

  // Sends your voice, and the sound of a tab while you share it. One change after another.
  connectSound() {
    this.wiring = this.wiring.then(async () => {
      if (this.over) return;
      const old = this.mixer;
      const voice = this.filter?.track ?? this.microphone;
      this.mixer = this.tabSound && (await mix([voice, this.tabSound]).catch((error) => (console.warn(error), null)));
      if (this.over) return this.mixer?.stop();
      this.sound = this.mixer?.track ?? voice;
      if (this.peer) await this.soundLine.sender.replaceTrack(this.sound);
      old?.stop();
    }).catch((error) => console.warn(error));
    return this.wiring;
  }

  async showPicture() {
    if (this.peer) await this.fit();
    this.on.changed();
  }

  // Blur takes a moment to start. So changes to the camera wait for each other.
  inOrder(change) {
    const work = this.cameraWork.then(() => (this.over ? null : change()));
    this.cameraWork = work.catch(() => {});
    return work;
  }

  // Really turns the camera off, so its light goes out and its memory is freed.
  setCamera(on) {
    return this.inOrder(async () => {
      if (on && !this.camera) await this.takeCamera(await this.findCamera());
      if (!on) this.dropCamera();
      await this.showPicture();
    });
  }

  dropCamera() {
    this.camera?.stop();
    this.blurred?.stop();
    this.camera = this.blurred = null;
  }

  // With blur, nobody gets the picture before it is blurred. When that fails, the camera stays off.
  async takeCamera(camera) {
    let blurred = null;
    if (camera && this.blur !== "off") {
      try {
        blurred = await this.makeBlur(camera, this.blur);
      } catch (error) {
        camera.stop();
        this.camera = null;
        this.blur = "off";
        throw error;
      }
    }
    this.blurred?.stop();
    this.camera = camera;
    this.blurred = blurred;
    if (this.over) this.dropCamera();
  }

  async makeBlur(camera, level) {
    const made = await blurBackground(camera, level, () => {
      if (this.blurred !== made) return;
      this.blur = "off";
      this.dropCamera();
      this.showPicture().catch((error) => console.warn(error));
    }, this.ending.signal);
    return made;
  }

  // For the start of a call, when you had blur on the last time.
  startWithBlur() {
    const { camera } = this;
    if (!camera || wantedBlur() === "off") return null;
    this.blur = wantedBlur();
    this.camera = null; // at once, so nobody sees the picture without blur
    return this.inOrder(async () => {
      try {
        await this.takeCamera(camera);
      } finally {
        if (!this.over) await this.showPicture();
      }
    }).finally(() => this.over && camera.stop());
  }

  setBlur(level) {
    return this.inOrder(() => this.changeBlur(level));
  }

  async changeBlur(level) {
    const before = this.blur;
    this.blur = level;
    this.on.changed();
    try {
      if (level === "off") {
        const old = this.blurred;
        this.blurred = null;
        await this.showPicture();
        old?.stop();
      } else if (this.blurred) {
        this.blurred.setLevel(level);
      } else if (this.camera) {
        const { camera } = this;
        const blurred = await this.makeBlur(camera, level);
        if (this.over || this.camera !== camera) return blurred.stop();
        this.blurred = blurred;
        await this.showPicture();
      }
      setWantedBlur(level);
    } catch (error) {
      this.blur = before;
      this.on.changed();
      throw error;
    }
  }

  async findCamera() {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { ...CAMERA, facingMode: this.facing } });
    return stream.getVideoTracks()[0];
  }

  // Changes between the front and the back of a phone. Phones open only one camera at a time.
  flipCamera() {
    return this.inOrder(() => this.takeOtherCamera());
  }

  async takeOtherCamera() {
    const before = this.facing;
    this.turning = true;
    this.on.changed(); // the others see a soft picture instead of a frozen one
    this.camera?.stop();
    this.blurred?.stop(); // so there are never two at a time
    this.facing = before === "user" ? "environment" : "user";
    let camera = null;
    try {
      camera = await this.findCamera();
    } catch (error) {
      console.warn(error);
      this.facing = before;
      camera = await this.findCamera().catch(() => null);
    }
    try {
      await this.takeCamera(camera);
    } finally {
      this.turning = false;
      if (!this.over) {
        this.on.changed(); // you see it at once
        await this.showPicture();
      }
    }
  }

  async startSharing() {
    const stream = await navigator.mediaDevices.getDisplayMedia(SHARE);
    if (this.over) return stream.getTracks().forEach((track) => track.stop());
    const [screen] = stream.getVideoTracks();
    this.screen = screen;
    this.tabSound = stream.getAudioTracks()[0] ?? null;
    screen.onended = () => this.stopSharing(); // "Stop sharing" in the browser
    if (this.tabSound) await this.connectSound();
    await this.showPicture();
  }

  async stopSharing() {
    if (!this.screen) return;
    this.screen.stop();
    this.screen = null;
    const { tabSound } = this;
    tabSound?.stop();
    this.tabSound = null;
    if (this.over) return;
    if (tabSound) await this.connectSound();
    await this.showPicture();
  }

  end() {
    this.over = true;
    this.ending.abort();
    this.disconnect();
    this.lock.close();
    for (const part of [this.microphone, this.filter, this.mixer, this.tabSound, this.camera, this.blurred, this.screen]) part?.stop();
  }
}

// H.264 is compressed by the graphics chip on most devices, which saves memory and battery.
function preferHardwareVideo(peer) {
  const codecs = RTCRtpReceiver.getCapabilities?.("video")?.codecs;
  if (!codecs) return;
  const named = (name) => codecs.filter((codec) => codec.mimeType.toLowerCase() === `video/${name}`);
  const wanted = [...named("h264"), ...named("vp8"), ...named("rtx")];
  for (const line of peer.getTransceivers()) {
    if (line.receiver.track.kind === "video") line.setCodecPreferences?.(wanted);
  }
}
