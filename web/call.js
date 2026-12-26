// Your camera, microphone and screen, and the connection that carries them to our server.
// You send your video once. The server passes it on, and sends you the video of the others.

import { canLock, CONNECTION, Lock } from "./lock.js";
import { blurBackground, setWantedBlur, wantedBlur } from "./blur.js";
import { mix, takeNoiseOut, wantsQuiet } from "./sound.js";

export const SLOTS = 7; // the most other people in a call

const CONNECT_LIMIT = 25_000; // on 2G, everything takes long

// When the line breaks, we first repair it, and start a new one only when that takes too long.
const BLINK = 1_500; // short breaks end by themselves
const REPAIR_LIMIT = 45_000;
const REPAIR_AGAIN = [5_000, 7_000, 10_000]; // until the next try

// Sound needs little, and it matters most. It gets less only when there is almost no internet.
// Each packet needs about 60 bytes more for its address and the encryption. So on slow internet there are fewer and
// longer ones: with 50 packets in a second, that alone would be more than the voice.
const SOUND = [
  { rate: 40_000, time: 20 },
  { rate: 16_000, time: 60, below: 150_000 },
  { rate: 10_000, time: 120, below: 32_000 },
];
const TAB_SOUND_RATE = 96_000; // music needs more than a voice
const KEEP_SOUND = 10_000; // before the sound gets better again
const LOSES = 0.3; // when this much of the smallest sound is lost, nobody can understand it

const SLOW_FILES = 400_000; // when the files of the page came slower than this, the call starts small
const SLOW_VIDEO = 80_000; // and video gets only this, until we know that there is more

// On slow internet, how long we try a bigger size, and how long we wait before that.
const LEAST_VIDEO = 50_000; // browsers send no video with less than 30 kbit/s, so below this the sound goes alone
const STUCK = 1.5; // seconds
const STUCK_RATE = 30_000;
const WEAK = 200_000; // below this, every bit counts
const NO_VIDEO = 20_000; // until we try it again. Longer each time
const GROW = 10_000; // so long the browser may take to find out that there is more now
const TRY = 4_000;
const PATIENCE = 5_000;

const CAMERA = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 30 } };
// Our noise filter and the one of the browser would spoil each other.
// The echo protection takes what your speakers play out of your microphone, so it is always on. Do not ask for the
// newer "all": the browser agrees, and then ends the microphone where it cannot listen to the whole computer.
const soundFor = (quiet) => ({ echoCancellation: true, noiseSuppression: !quiet, autoGainControl: true });
const SCREEN = { width: { max: 1920 }, height: { max: 1080 }, frameRate: { ideal: 15, max: 30 } };
// The sound of a tab goes with it, but never the sound of the call, or people would hear themselves.
const SHARE = {
  video: SCREEN,
  audio: { restrictOwnAudio: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  systemAudio: "exclude",
  selfBrowserSurface: "exclude",
};

// Your video goes out once, in full size. Only when there are more people, the smaller sizes are made too.
// `needs` is the internet speed for a size, and `most` lets it use what is there when a bigger one does not fit.
// More than this looks hardly better, but fills the line, and then the voices wait in the queue too. The numbers are
// near those of LiveKit, which many calls run on.
const SIZES = [
  { rid: "q", needs: 0, scaleResolutionDownBy: 4, maxBitrate: 200_000, most: 400_000, maxFramerate: 20 },
  { rid: "h", needs: 450_000, scaleResolutionDownBy: 2, maxBitrate: 800_000, most: 1_500_000, maxFramerate: 30 },
  { rid: "f", needs: 1_700_000, scaleResolutionDownBy: 1, maxBitrate: 3_000_000, most: 3_000_000, maxFramerate: 30 },
];

// When packets need this much longer than on the free line, they wait in a queue, so video gets less at once.
const QUEUE = 0.12; // seconds
const LEAST_SCREEN = 300_000; // or nobody can read it
const settingsOf = ({ rid, scaleResolutionDownBy, maxBitrate, maxFramerate }) =>
  ({ rid, scaleResolutionDownBy, maxBitrate, maxFramerate, active: false });

// The biggest size for this speed. It does not go down too easily.
const sizeFor = (rate, now) => [2, 1, 0].find((n) => rate >= SIZES[n].needs * (now >= n ? 0.75 : 1));

// A first guess of your internet in bit/s. Some browsers know that it is slow, or that you want to save data. In the
// others, we see how long the files of this page took.
function guessSpeed() {
  const { effectiveType, saveData } = navigator.connection ?? {};
  const known = { "slow-2g": 30_000, "2g": 50_000, "3g": 300_000 }[effectiveType] ?? (saveData ? 300_000 : Infinity);
  const files = performance.getEntriesByType("resource").filter(({ name, transferSize, encodedBodySize }) =>
    name.startsWith(location.origin) && transferSize && encodedBodySize > 2000);
  const bytes = files.reduce((sum, { encodedBodySize }) => sum + encodedBodySize, 0);
  if (bytes < 30_000) return known; // they were here already
  // Only the time in which something came, as some files are asked for much later.
  let time = 0;
  let last = 0;
  for (const { startTime, responseEnd } of files.sort((a, b) => a.startTime - b.startTime)) {
    time += Math.max(0, responseEnd - Math.max(startTime, last));
    last = Math.max(last, responseEnd);
  }
  const speed = (bytes * 8000) / Math.max(time, 1);
  return Math.min(known, speed < SLOW_FILES ? speed : Infinity); // a fast one says little, as the files are small
}

// Changes what the server asks for, so that our browser makes longer packets, and almost none while you are silent.
function fitSound(sdp, size) {
  const parts = sdp.split(/^(?=m=)/m);
  const at = parts.findIndex((part) => part.startsWith("m=audio")); // the first one is what we send
  const opus = parts[at]?.match(/^a=rtpmap:(\d+) opus/m)?.[1];
  if (!opus) return sdp;
  parts[at] = parts[at]
    .replace(/^a=(max)?ptime:.*\r\n/gm, "")
    .replace(new RegExp(`^(a=fmtp:${opus} .*)\r\n`, "m"), `$1;usedtx=1\r\na=ptime:${SOUND[size].time}\r\n`);
  return parts.join("");
}

// Browsers first think that there is almost no internet, and take 20 seconds to find out the truth. On a line that seems
// good, they start with this many kbit/s. Only once, or it would fill a line that got slow later.
const START = 1000;
const startFast = (sdp) => sdp.replace(/^(a=fmtp:\d+ .*packetization-mode=.*)\r\n/gm, `$1;x-google-start-bitrate=${START}\r\n`);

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
  // `on` has: track(slot, track), connected(), lost(), changed(), secret(to, data), repairing(), repair(offer, number),
  // stuck(), weak(), ping(ms, strength)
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
    this.talking = Promise.resolve();
    this.heard = new WeakMap(); // the sum of all sound of each line, see loudness
    this.saving = "off"; // or "voice" for no video, or "text" for no sound either
    this.lock = new Lock((to, data) => this.on.secret(to, data));
  }

  // ---------- connection ----------

  // Starts a fresh connection. Returns what to send to the server.
  // `relay` is a way for networks that block UDP. The browser takes it only when it has to.
  async offer(relay) {
    this.disconnect();
    const peer = (this.peer = new RTCPeerConnection({ ...CONNECTION, iceServers: relay ? [relay] : [] }));
    this.talking = Promise.resolve();
    this.number = 0; // of our offers
    this.answer = null;
    this.worked = false;
    this.broken = 0; // since when the line is broken
    this.changing = null;
    this.wanted = [];
    const guess = (this.speed = guessSpeed());
    this.limit = guess < WEAK ? SLOW_VIDEO : Infinity; // of your camera. It grows as long as all goes well
    this.limitSince = 0;
    this.size = guess < Infinity ? 0 : 2;
    this.top = -1; // the biggest size that somebody watches
    this.trust(0);
    this.patience = PATIENCE;
    this.rate = guess; // what your internet can send, as far as we know
    this.tooSlow = false; // for any video
    this.noVideo = NO_VIDEO;
    this.tooSlowSince = 0;
    this.few = 0;
    this.freeTime = Infinity; // how long a packet needs to the server and back when nothing waits
    this.soundSize = guess < SOUND[2].below ? 2 : guess < SOUND[1].below ? 1 : 0;
    this.soundWanted = 0; // what the one with the slowest internet needs
    this.soundRate = SOUND[0].rate;
    this.soundSince = performance.now();
    this.bad = 0;
    this.answered = new Promise((done) => (this.setAnswered = done));
    this.soundLine = peer.addTransceiver(this.sound, {
      direction: "sendonly",
      sendEncodings: [{ maxBitrate: SOUND[0].rate, priority: "high", networkPriority: "high" }],
    });
    const { rid, ...full } = settingsOf(SIZES[2]);
    this.full = { sender: peer.addTransceiver("video", { direction: "sendonly", sendEncodings: [full] }).sender };
    this.small = { sender: peer.addTransceiver("video", { direction: "sendonly", sendEncodings: SIZES.slice(0, 2).map(settingsOf) }).sender };
    const slots = new Map();
    for (const kind of ["audio", "video"]) {
      for (let slot = 0; slot < SLOTS; slot++) slots.set(peer.addTransceiver(kind, { direction: "recvonly" }), slot);
    }
    preferHardwareVideo(peer);
    if (this.saving === "text") await this.soundLine.sender.replaceTrack(null);
    await this.lock.reset();
    if (peer !== this.peer) throw new Error("The call is over");
    this.lock.onSender(this.soundLine.sender, false);
    for (const { sender } of [this.full, this.small]) this.lock.onSender(sender, true);
    this.ears = [...slots.keys()].filter(({ receiver }) => receiver.track.kind === "audio").map(({ receiver }) => receiver);
    for (const [{ receiver }, slot] of slots) this.lock.onReceiver(receiver, receiver.track.kind === "video", slot);

    peer.ontrack = ({ transceiver, track }) => this.on.track(slots.get(transceiver), track);
    peer.onconnectionstatechange = () => {
      if (peer !== this.peer) return;
      if (peer.connectionState === "connected") {
        clearTimeout(this.timer);
        this.worked = true;
        if (this.rate <= WEAK) this.startSmall();
        this.broken = 0;
        clearInterval(this.fitting);
        this.fitting = setInterval(() => this.fit().catch((error) => console.warn(error)), 1500);
        this.on.connected();
      } else if (peer.connectionState === "disconnected") {
        this.breaks(BLINK);
      } else if (peer.connectionState === "failed") {
        if (this.worked) this.breaks(0);
        else this.loseAfter(0);
      }
    };
    await peer.setLocalDescription();
    return peer.localDescription.sdp;
  }

  // Descriptions of the connection change one after another.
  describe(change) {
    const { peer } = this;
    const work = this.talking.then(() => (peer && peer === this.peer ? change(peer) : null));
    this.talking = work.catch(() => {});
    return work;
  }

  accept(sdp, number = 0) {
    return this.describe(async (peer) => {
      if (peer.signalingState !== "have-local-offer" || number !== this.number) return;
      if (!number) this.loseAfter(CONNECT_LIMIT);
      const fitting = fitSound(sdp, this.soundSize);
      await peer.setRemoteDescription({ type: "answer", sdp: this.speed === Infinity && !this.worked ? startFast(fitting) : fitting });
      this.answer = sdp;
      this.setAnswered();
    });
  }

  // ---------- repair ----------
  //
  // The call stays as it is, with its keys and pictures. Only the way through the internet is new, such as when you go
  // from Wi-Fi to mobile data.

  breaks(wait) {
    if (this.broken) return;
    this.broken = performance.now();
    this.tries = 0;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.repair(), wait);
  }

  // There is a new way to the server, so do not wait for the next try.
  hurry() {
    if (!this.broken || !this.tries) return;
    clearTimeout(this.timer);
    this.repair();
  }

  repair() {
    if (!this.broken || !this.peer) return;
    if (performance.now() - this.broken > REPAIR_LIMIT) return this.loseAfter(0);
    this.on.repairing();
    const wait = REPAIR_AGAIN[Math.min(this.tries, REPAIR_AGAIN.length - 1)];
    // The server did not answer. Our line to it may be broken too, and the browser has not noticed.
    if (this.tries && this.peer.signalingState !== "stable") this.on.stuck();
    this.tries += 1;
    this.timer = setTimeout(() => this.repair(), wait);
    this.describe(async (peer) => {
      if (peer.signalingState !== "stable") await peer.setLocalDescription({ type: "rollback" });
      this.number += 1;
      await peer.setLocalDescription(await peer.createOffer({ iceRestart: true }));
      if (peer === this.peer) this.on.repair(peer.localDescription.sdp, this.number);
    }).catch((error) => console.warn(error));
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
  // `sound` is how small our sound must be for the one with the slowest internet.
  setLayers(wanted, sound) {
    this.wanted = wanted;
    this.soundWanted = Math.min(sound, SOUND.length - 1);
    return this.fit();
  }

  // Sends what your internet can carry. Fewer bits come first, then a smaller picture, and sound comes last.
  // Browsers refuse two changes at the same time, so they wait for each other.
  fit() {
    const { peer } = this;
    this.changing = Promise.all([this.answered, this.changing?.catch(() => {})]).then(async () => {
      // On a good line, a break is short, and everything stays as it is.
      if (!peer || peer !== this.peer) return;
      if (this.broken) this.on.ping(null, 0);
      if (this.broken && this.rate > WEAK) return;
      const stats = [...(await peer.getStats()).values()];
      const path = stats.find((s) => s.type === "candidate-pair" && s.nominated && s.availableOutgoingBitrate);
      if (peer !== this.peer) return;
      if (!this.broken) this.tellPing(stats);
      // When an answer takes this long, everything waits in a queue. Browsers are slow to notice that.
      let rate = path?.availableOutgoingBitrate ?? this.rate;
      const isStuck = this.broken || (path?.currentRoundTripTime > STUCK && rate < 500_000);
      if (isStuck) rate = Math.min(rate, STUCK_RATE);
      this.rate = rate;
      if (!isStuck) this.easeOff(path);
      if (isStuck) this.few = 1; // do not wait
      await this.fitVideo(rate);
      await this.fitVoice(rate);
      this.listenForWeak(stats);
    });
    return this.changing;
  }

  // The first sign of a full line is that packets take longer. Browsers wait for more signs, and the voices suffer.
  easeOff(path) {
    const time = path?.currentRoundTripTime;
    if (!time) return;
    this.freeTime = Math.min(time, this.freeTime * 1.01); // another network may be slower
    if (time < this.freeTime + QUEUE || performance.now() - this.limitSince < 2_500) return;
    this.limit = Math.max(SLOW_VIDEO, Math.min(this.limit, this.rate, SIZES[2].most) * 0.7);
    this.limitSince = performance.now();
  }

  // How loud somebody is right now, from 0 to 1. Without a place, that is you.
  async loudness(place) {
    const line = place === undefined ? this.soundLine?.sender : this.ears?.[place];
    if (!line) return 0;
    for (const { type, kind, audioLevel = 0, totalAudioEnergy } of (await line.getStats()).values()) {
      if (kind !== "audio" || (type !== "inbound-rtp" && type !== "media-source")) continue;
      // When no sound comes at all, browsers repeat the last level. The sum of all sound stands still then.
      const before = this.heard.get(line);
      this.heard.set(line, totalAudioEnergy);
      return totalAudioEnergy !== undefined && totalAudioEnergy === before ? 0 : audioLevel;
    }
    return 0;
  }

  async fitVoice(rate) {
    const now = performance.now();
    const tooSlow = (n) => rate < SOUND[n].below * (this.soundSize >= n ? 1.4 : 1);
    const needs = Math.max(tooSlow(2) ? 2 : tooSlow(1) ? 1 : 0, this.soundWanted, this.saving === "voice" ? 2 : 0);
    if (needs >= this.soundSize) this.soundSince = now;
    if (needs > this.soundSize || now - this.soundSince > KEEP_SOUND) await this.setSoundSize(needs);
    const soundRate = !this.soundSize && this.tabSound ? TAB_SOUND_RATE : SOUND[this.soundSize].rate;
    const settings = this.soundLine.sender.getParameters();
    if (settings.encodings?.length && soundRate !== this.soundRate) {
      settings.encodings[0].maxBitrate = soundRate;
      await this.soundLine.sender.setParameters(settings);
      this.soundRate = soundRate;
    }
  }

  // How long a packet is stands in the description of the other side. The server need not know, so we read its last
  // answer to our browser once more.
  setSoundSize(size) {
    return this.describe(async (peer) => {
      if (size === this.soundSize || !this.answer || this.broken || peer.signalingState !== "stable") return;
      try {
        await peer.setLocalDescription();
        await peer.setRemoteDescription({ type: "answer", sdp: fitSound(this.answer, size) });
      } catch (error) {
        console.warn(error); // the lower bitrate helps too
        if (peer.signalingState === "have-local-offer") await peer.setLocalDescription({ type: "rollback" });
      }
      this.soundSize = size;
    });
  }

  // How long a packet needs to our server and back, and how good the line is: 3 is good, 1 is bad.
  tellPing(stats) {
    const selected = stats.find((s) => s.type === "transport")?.selectedCandidatePairId;
    const path = stats.find((s) => s.id === selected) ?? stats.find((s) => s.type === "candidate-pair" && s.nominated && s.state === "succeeded");
    const sent = stats.find((s) => s.type === "remote-inbound-rtp" && s.kind === "audio");
    const seconds = path?.currentRoundTripTime ?? sent?.roundTripTime;
    if (seconds === undefined) return;
    const lost = sent?.fractionLost ?? 0;
    this.on.ping(Math.max(1, Math.round(seconds * 1000)), seconds > 0.3 || lost > 0.1 ? 1 : seconds > 0.15 || lost > 0.03 ? 2 : 3);
  }

  // Too much of the smallest sound gets lost. Only text would arrive now.
  listenForWeak(stats) {
    const { fractionLost = 0 } = stats.find((s) => s.type === "remote-inbound-rtp" && s.kind === "audio") ?? {};
    this.bad = this.soundSize === SOUND.length - 1 && fractionLost > LOSES ? this.bad + 1 : 0;
    if (this.bad === 4) this.on.weak();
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
    if (top > this.top) this.trust(this.limit < Infinity ? 0 : 2);
    this.top = top;
    this.size = this.sizeNow(rate);
    this.stopForSound(rate);
    const full = [];
    const small = [];
    if (this.tooSlow && !this.screen) {
      // Nothing. The sound needs all there is.
    } else if (wanted.size === 1 && wanted.has("f")) {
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
    this.growLimit(rate);
    const limit = this.screen ? Math.max(this.limit, LEAST_SCREEN) : this.limit;
    for (const size of [...full, ...small]) size.maxBitrate = Math.min(size.maxBitrate, limit);
    await this.make(this.full, full);
    await this.make(this.small, small);
  }

  limitVideo() {
    this.limit = SLOW_VIDEO;
    this.limitSince = performance.now();
    this.size = 0;
    this.trust(0);
  }
  // The browser knows only that a little more is possible than what it sends. So go up in steps.
  growLimit(rate) {
    if (this.limit === Infinity || this.tooSlow || performance.now() - this.limitSince < GROW / 2) return;
    if (rate < this.limit * 1.15) return;
    this.limit = this.limit >= SIZES[2].most ? Infinity : this.limit * 1.5;
    this.limitSince = performance.now();
  }

  // At the start and after a repair, the browser thinks that a lot is possible. So the sound goes first, and video a few seconds later.
  startSmall() {
    this.limitVideo();
    this.tooSlow = true;
    this.tooSlowSince = performance.now() + 5_000 - this.noVideo;
  }

  // Almost no internet is left, so your camera waits. A screen that you share goes on, as it may be what matters.
  stopForSound(rate) {
    const now = performance.now();
    const before = this.tooSlow;
    if (before) {
      if (now - this.tooSlowSince > this.noVideo) {
        this.tooSlow = false;
        this.limitVideo();
        this.tooSlowSince = now;
        this.noVideo = Math.min(this.noVideo * 2, 120_000);
      }
    } else {
      this.few = rate < LEAST_VIDEO && this.top >= 0 && (this.few || now - this.tooSlowSince > GROW) ? this.few + 1 : 0;
      this.tooSlow = this.few > 1;
      if (this.tooSlow) this.tooSlowSince = now;
      if (rate > WEAK) this.noVideo = NO_VIDEO;
    }
    if (before !== this.tooSlow && this.camera && !this.screen) this.on.changed();
  }

  // Makes these sizes. A line without any gets no picture, which frees its memory.
  async make(line, sizes) {
    const { sender } = line;
    const picture = sizes.length ? this.picture : null;
    if (sender.track !== picture) await sender.replaceTrack(picture);
    const sent = JSON.stringify([sizes, Boolean(this.screen)]);
    if (sent === line.sent) return;
    // When there is too little, a screen stays sharp, and a face keeps moving.
    for (const degradationPreference of [this.screen ? "maintain-resolution" : "maintain-framerate", "balanced"]) {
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
    const picture = this.screen ? "screen" : this.camera && !this.tooSlow ? "camera" : "off";
    return { muted: this.muted, picture, turning: this.turning, playing: Boolean(this.tabSound), recording: this.recording, translating: this.translating, saving: this.saving };
  }

  // Low data: without video, or without sound too
  async setSaving(level) {
    const before = this.saving;
    if (level === before) return;
    this.saving = level;
    this.on.changed();
    if (before === "off") {
      this.hadCamera = Boolean(this.camera);
      await this.stopSharing();
      await this.setCamera(false);
    }
    await this.connectSound();
    if (level === "off" && this.hadCamera) await this.setCamera(true);
    else await this.showPicture();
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
      if (this.peer) await this.soundLine.sender.replaceTrack(this.saving === "text" ? null : this.sound);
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
