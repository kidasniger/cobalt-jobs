import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import { chromium } from "playwright";

const TIMEOUT_MS = 15 * 60 * 1000;
const ATTEMPTS = 2;
const jobId = process.env.JOB_ID ?? "";
const pageUrl = process.env.PAGE_URL ?? "";

async function render() {
  const project = JSON.parse(await readFile(`samples/${jobId}.json`, "utf8"));
  const out = `out/${jobId}.mp4`;
  let browser;
  let ffmpeg;
  let timer;

  const work = async () => {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.goto(pageUrl, { waitUntil: "networkidle" });
    await page.waitForFunction(() => typeof window.__loadProject === "function");
    const ok = await page.evaluate((p) => window.__loadProject(p, {}), project);
    if (!ok) throw new Error("projet");
    await page.setViewportSize(await page.evaluate(() => window.__getFrameSize()));
    const duration = await page.evaluate(() => window.__getDuration());
    const frames = Math.round((duration * project.fps) / 1000);

    ffmpeg = spawn(
      "ffmpeg",
      ["-y", "-loglevel", "quiet", "-f", "image2pipe", "-framerate", String(project.fps), "-c:v", "png", "-i", "-",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", out],
      { stdio: ["pipe", "ignore", "ignore"] },
    );
    const closed = new Promise((resolve, reject) => {
      ffmpeg.on("error", reject);
      ffmpeg.on("close", (c) => (c === 0 ? resolve() : reject(new Error("encodage"))));
    });
    closed.catch(() => {});
    ffmpeg.stdin.on("error", () => {});

    for (let i = 0; i < frames; i++) {
      await page.evaluate((t) => window.__setTime(t), (i * 1000) / project.fps);
      const image = await page.screenshot({ type: "png" });
      if (!ffmpeg.stdin.write(image)) await Promise.race([once(ffmpeg.stdin, "drain"), closed]);
      if (i % 30 === 0) console.log(`images ${i}/${frames}`);
    }
    ffmpeg.stdin.end();
    await closed;
  };

  try {
    await Promise.race([
      work(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("delai")), TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    ffmpeg?.kill("SIGKILL");
    await browser?.close().catch(() => {});
  }
}

if (!/^[a-z0-9-]{1,64}$/i.test(jobId) || !pageUrl) {
  console.log("configuration invalide");
  process.exit(1);
}
await mkdir("out", { recursive: true });
for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
  try {
    await render();
    console.log("termine");
    process.exit(0);
  } catch {
    console.log(`echec ${attempt}/${ATTEMPTS}`);
  }
}
process.exit(1);