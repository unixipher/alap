// Live captions. They are made on this device, from the voices that you hear and from your own, so nobody else
// gets the sound of the call. The work happens in captions/, which loads only when you turn captions on.
// When you turn them off, the worker goes, and its memory with it.

// Whether the files are on this device already
export async function captionsAreHere() {
  const store = "caches" in window && (await caches.has("captions-1")) && (await caches.open("captions-1"));
  return Boolean(store) && (await store.keys()).length >= 5; // see FILES in captions/worker.js
}

const PLACES = 8; // the others, and you

// `on` has: loaded(percent), text(place, text, isEnd), broken()
export class Captions {
  constructor(on) {
    this.on = on;
    this.sources = []; // place -> { track, node }
    this.over = false;
  }

  // Call this right after a click, as browsers want one before they let a page listen.
  async start() {
    this.context = new AudioContext({ latencyHint: "playback" });
    this.context.resume().catch(() => {});
    this.worker = new Worker("/captions/worker.js");
    const ready = new Promise((done, fail) => {
      const lose = (reason) => {
        if (this.over) return;
        console.warn("Captions:", reason);
        fail(new Error("Captions could not start"));
        this.stop();
        this.on.broken();
      };
      this.worker.onerror = ({ message }) => lose(message);
      this.worker.onmessage = ({ data }) => {
        if (this.over) return;
        if (data.text) this.on.text(data.id, data.text, data.isEnd);
        else if (data.ready) done();
        else if (data.broken) lose(data.broken);
        else if ("percent" in data) this.on.loaded(data.percent);
      };
      this.quit = done; // so nothing waits for a worker that is gone
    });
    const { port1, port2 } = new MessageChannel();
    this.worker.postMessage(port1, [port1]);
    await Promise.all([ready, this.context.audioWorklet.addModule("/captions/listen.js")]);
    if (this.over) return;
    this.listener = new AudioWorkletNode(this.context, "listen", {
      numberOfInputs: PLACES, numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit",
    });
    this.listener.port.postMessage(port2, [port2]);
    this.sources.forEach((source, place) => this.connect(place));
  }

  // Whose voice comes from which place. Without a track, nobody is there.
  setTrack(place, track = null) {
    const old = this.sources[place];
    if (this.over || (old?.track ?? null) === track) return;
    old?.node?.disconnect();
    this.sources[place] = track && { track };
    this.connect(place);
  }

  connect(place) {
    const source = this.sources[place];
    if (!source || !this.listener) return;
    source.node = this.context.createMediaStreamSource(new MediaStream([source.track]));
    source.node.connect(this.listener, 0, place);
  }

  // Frees everything at once.
  stop() {
    if (this.over) return;
    this.over = true;
    this.worker?.terminate();
    for (const source of this.sources) source?.node?.disconnect();
    this.listener?.port.close();
    this.context?.close().catch(() => {});
    this.worker = this.listener = this.context = null;
    this.sources = [];
    this.quit?.();
  }
}
