// Your own picture on an iPhone.
//
// When you come back to the page, Safari may draw the video of your camera in a small box, as if the phone was on its
// side, and keep it like that. Nothing on the page can tell. So there we hide the video and paint what it shows.

const LONGEST = 960; // of the painted picture

export const isNeeded = () => "GestureEvent" in window && matchMedia("(pointer: coarse)").matches;

// Returns { picture, again() }: the canvas, and a new start for when the video has another camera, or the page is back.
export function paint(video) {
  const picture = document.createElement("canvas");
  picture.className = "painted";
  picture.width = picture.height = 0; // nothing yet
  const brush = picture.getContext("2d", { alpha: false });
  video.after(picture);
  video.parentElement.classList.add("by-hand");
  let next = 0;
  const step = () => {
    next = video.requestVideoFrameCallback(step);
    const { videoWidth, videoHeight } = video;
    if (!videoWidth || document.hidden) return;
    const size = Math.min(1, LONGEST / Math.max(videoWidth, videoHeight));
    const [width, height] = [Math.round(videoWidth * size), Math.round(videoHeight * size)];
    if (picture.width !== width || picture.height !== height) Object.assign(picture, { width, height });
    brush.drawImage(video, 0, 0, width, height);
  };
  const again = () => {
    video.cancelVideoFrameCallback(next);
    next = video.requestVideoFrameCallback(step);
    if (video.srcObject) video.play().catch(() => {});
  };
  again();
  return { picture, again };
}
