import { defineScenario } from "screenplay-video";

// The browser every example records with: a 1280x720 page at 2x, so text stays readable
// in a small README GIF and zooms have real pixels to show.
export default defineScenario(
  { name: "harbor", viewport: { width: 1280, height: 720, deviceScaleFactor: 2 } },
  async () => {},
);
