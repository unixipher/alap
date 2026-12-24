// Your camera, microphone and screen, and the connection that carries them to our server.
// You send your video once. The server passes it on, and sends you the video of the others.

export const SLOTS = 7; // the most other people in a call

const CONNECT_LIMIT = 12_000;
const LOST_LIMIT = 6_000;

// Sound needs little, and it matters most. It gets less only when there is almost no internet.
const SOUND_RATE = 40_000;
const WEAK_SOUND_RATE = 16_000;
const WEAK = 150_000;

// On slow internet, how long we try a bigger size, and how long we wait before that.
const TRY = 4_000;
const PATIENCE = 5_000;

const CAMERA = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 }, facingMode: "user" };
const SOUND = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const SCREEN = { width: { max: 1920 }, height: { max: 1080 }, frameRate: { ideal: 60, max: 60 } };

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
  try {
    return await navigator.mediaDevices.getUserMedia({ video: CAMERA, audio: SOUND });
  } catch {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: SOUND });
    } catch {
      throw new Error("Allow the camera and microphone in your browser, then try again.");
    }
  }
}

export class Call {
  // `on` has: track(slot, track), connected(), lost(), changed()
  constructor(stream, on) {
    this.on = on;
    this.over = false;
    this.sound = stream.getAudioTracks()[0];
    this.camera = stream.getVideoTracks()[0] ?? null;
    this.screen = null;
    this.peer = null;
  }
