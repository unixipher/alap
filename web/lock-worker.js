// Runs frames.js beside the page, for browsers that cannot do it in the page.

import { Frames } from "./frames.js";

const frames = new Frames();
onmessage = ({ data }) => frames.tell(data);
onrtctransform = ({ transformer }) =>
  frames.run(transformer, transformer.options, () => transformer.sendKeyFrameRequest()).catch(() => {});
