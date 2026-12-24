// Small sounds, and the filter that takes noise out of your microphone.

let context = null;
let filters = 0;
let resting = 0;

function open() {
  clearTimeout(resting);
  context ??= new AudioContext({ sampleRate: 48_000, latencyHint: "interactive" });
  if (context.state !== "running") context.resume().catch(() => {});
  return context;
}

// Frees the memory after a call, and between two sounds.
export function close() {
  clearTimeout(resting);
  context?.close();
  context = null;
}

function rest() {
  clearTimeout(resting);
  if (!filters) resting = setTimeout(close, 3000);
}

// ---------- sounds ----------

// Clicks are short and drop in pitch, like a real switch. Notes are for people who come and go.
// Each part is [pitch, start, length].
const SOUNDS = {
  on: { clicks: [[300, 0, 0.03], [480, 0.06, 0.035]] },
  off: { clicks: [[420, 0, 0.03], [240, 0.06, 0.035]] },
  knock: { notes: [[587, 0, 0.14], [880, 0.15, 0.24]] },
  message: { notes: [[988, 0, 0.09], [1319, 0.07, 0.16]] },
  joined: { notes: [[523, 0, 0.1], [784, 0.1, 0.18]] },
  left: { notes: [[784, 0, 0.1], [523, 0.1, 0.18]] },
};

export const wantsSounds = () => localStorage.sounds !== "off";
export const setSounds = (on) => (localStorage.sounds = on ? "on" : "off");

export function play(name) {
  if (!wantsSounds()) return;
  const { clicks, notes } = SOUNDS[name];
  const { destination, currentTime } = open();
  for (const [pitch, start, length] of clicks ?? notes) {
    const from = currentTime + 0.01 + start;
    const loudness = new GainNode(context, { gain: 0 });
    loudness.gain.setValueAtTime(0, from);
    loudness.gain.linearRampToValueAtTime(clicks ? 0.2 : 0.07, from + (clicks ? 0.001 : 0.008));
    loudness.gain.exponentialRampToValueAtTime(0.0005, from + length);
    const tone = new OscillatorNode(context, { frequency: pitch });
    if (clicks) {
      tone.frequency.setValueAtTime(pitch, from);
      tone.frequency.exponentialRampToValueAtTime(pitch / 3, from + length);
    }
    tone.connect(loudness).connect(destination);
    tone.start(from);
    tone.stop(from + length);
  }
  rest();
}

// ---------- noise cancellation ----------
//
// The filter needs memory, so it is off until someone turns it on, and is loaded only then.

export const wantsQuiet = () => localStorage.quiet === "on";
export const setQuiet = (on) => (localStorage.quiet = on ? "on" : "off");

// Returns a microphone without the noise. `broken` is called when the filter stops working later.
export async function takeNoiseOut(microphone, broken) {
  filters++;
  try {
    return await startFilter(microphone, broken);
  } catch (error) {
    filters--;
    rest();
    throw error;
  }
}

async function startFilter(microphone, broken) {
  const context = open();
  const [filter] = await Promise.all([
    fetch("/noise/rnnoise.wasm").then((file) => {
      if (!file.ok) throw new Error("The noise filter is missing");
      return file.arrayBuffer();
    }),
    context.audioWorklet.addModule("/noise/rnnoise.js"),
    running(context),
  ]);
  const source = context.createMediaStreamSource(new MediaStream([microphone]));
  const node = new AudioWorkletNode(context, "@sapphi-red/web-noise-suppressor/rnnoise", {
    channelCount: 1,
    channelCountMode: "explicit",
    outputChannelCount: [1],
    processorOptions: { wasmBinary: filter, maxChannels: 1 },
  });
  const result = new MediaStreamAudioDestinationNode(context, { channelCount: 1 });
  source.connect(node).connect(result);

  let over = false;
  node.onprocessorerror = () => over || broken();
  // Phones pause the sound of a page sometimes, such as during a phone call. Nobody would hear you then.
  context.onstatechange = () => over || context.state === "running" || running(context).catch(() => over || broken());
  const [track] = result.stream.getAudioTracks();
  return {
    track,
    stop() {
      if (over) return;
      over = true;
      node.port.postMessage("destroy");
      source.disconnect();
      node.disconnect();
      track.stop();
      filters--;
      rest();
    },
  };
}

// ---------- sharing a tab with its sound ----------

// Puts sounds together in one track.
export async function mix(tracks) {
  filters++;
  const context = open();
  const result = new MediaStreamAudioDestinationNode(context, { channelCount: 1 });
  const sources = tracks.map((track) => context.createMediaStreamSource(new MediaStream([track])));
  for (const source of sources) source.connect(result);
  const [track] = result.stream.getAudioTracks();
  let over = false;
  const stop = () => {
    if (over) return;
    over = true;
    for (const source of sources) source.disconnect();
    track.stop();
    filters--;
    rest();
  };
  try {
    await running(context);
  } catch (error) {
    stop();
    throw error;
  }
  return { track, stop };
}

async function running(context) {
  for (let tries = 0; context.state !== "running"; tries++) {
    if (tries === 20 || context.state === "closed") throw new Error("The browser does not play sound yet");
    context.resume().catch(() => {});
    await new Promise((done) => setTimeout(done, 100));
  }
}
