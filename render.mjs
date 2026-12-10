import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { chromium } from "playwright";
import { createHmac } from "node:crypto";

const TIMEOUT_MS = 15 * 60 * 1000;
const ATTEMPTS = 2;
const env = process.env;
const jobId = env.JOB_ID ?? "";
let stage = "debut";
let uploadedKey = "";

function hmac(data) {
  return createHmac("sha256", env.JOB_SECRET.trim()).update(data).digest("hex");
}

function signedPath(path) {
  const exp = Math.floor(Date.now() / 1000) + 300;
  return `${path}?exp=${exp}&sig=${hmac(`${path}.${exp}`)}`;
}

async function notify(status, extra = {}) {
  try {
    const body = JSON.stringify({ job_id: jobId, status, ...extra });
    const ts = String(Math.floor(Date.now() / 1000));
    await fetch(new URL("/api/job/webhook", env.PAGE_URL), {
      method: "POST",
      headers: { "content-type": "application/json", "x-ts": ts, "x-sig": hmac(`${ts}.${body}`) },
      body,
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    // le statut est secondaire : on ne bloque pas le rendu
  }
}

async function loadJob() {
  const local = `samples/${jobId}.json`;
  if (existsSync(local)) return { project: JSON.parse(await readFile(local, "utf8")), assets: {} };
  const res = await fetch(new URL(signedPath(`/api/job/${jobId}`), env.PAGE_URL));
  if (!res.ok) throw Object.assign(new Error("fiche"), { $metadata: { httpStatusCode: res.status } });
  return res.json();
}

function startFfmpeg(args, stdin) {
  const child = spawn("ffmpeg", ["-y", "-loglevel", "quiet", ...args], { stdio: [stdin, "ignore", "ignore"] });
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (c) => (c === 0 ? resolve() : reject(new Error("ffmpeg"))));
  });
  done.catch(() => {});
  return { child, done };
}

function mixArgs(video, output, cues, files, seconds) {
  const inputs = cues.flatMap((c) => ["-i", files[c.assetId]]);
  const chains = cues.map((c, i) => {
    const d = c.durationMs / 1000;
    const f = [`atrim=start=${c.trimStartMs / 1000}:duration=${d}`, "asetpts=PTS-STARTPTS", "aresample=48000", `volume=${c.volume}`];
    if (c.fadeInMs > 0) f.push(`afade=t=in:st=0:d=${c.fadeInMs / 1000}`);
    if (c.fadeOutMs > 0) f.push(`afade=t=out:st=${Math.max(0, d - c.fadeOutMs / 1000)}:d=${c.fadeOutMs / 1000}`);
    f.push(`adelay=${Math.round(c.startMs)}:all=1`);
    return `[${i + 1}:a]${f.join(",")}[a${i}]`;
  });
  const labels = cues.map((_, i) => `[a${i}]`).join("");
  chains.push(`${labels}amix=inputs=${cues.length}:duration=longest:normalize=0,apad[mix]`);
  return ["-i", video, ...inputs, "-filter_complex", chains.join(";"), "-map", "0:v", "-map", "[mix]",
    "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-t", String(seconds), "-movflags", "+faststart", output];
}

async function upload(file) {
  const client = new S3Client({
    endpoint: `https://${env.B2_ENDPOINT.trim()}`,
    region: env.B2_ENDPOINT.trim().split(".")[1],
    credentials: { accessKeyId: env.B2_KEY_ID.trim(), secretAccessKey: env.B2_APP_KEY.trim() },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  await client.send(new PutObjectCommand({
    Bucket: env.B2_BUCKET.trim(),
    Key: (uploadedKey = `renders/${jobId}-${Date.now()}.mp4`),
    Body: await readFile(file),
    ContentType: "video/mp4",
  }));
}

async function render() {
  const dir = await mkdtemp(join(tmpdir(), "job-"));
  let browser;
  let ffmpeg;
  let timer;

  const work = async () => {
    stage = "fiche";
    const { project, assets } = await loadJob();

    stage = "page";
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.goto(env.PAGE_URL, { waitUntil: "networkidle" });
    await page.waitForFunction(() => typeof window.__loadProject === "function");
    const ok = await page.evaluate(([p, a]) => window.__loadProject(p, a), [project, assets]);
    if (!ok) throw new Error("projet");
    await page.setViewportSize(await page.evaluate(() => window.__getFrameSize()));
    const duration = await page.evaluate(() => window.__getDuration());
    const cues = await page.evaluate(() => window.__getAudioCues());
    const frames = Math.round((duration * project.fps) / 1000);

    stage = "sons";
    const files = {};
    for (const id of new Set(cues.map((c) => c.assetId))) {
      if (!assets[id]) throw new Error("son");
      const url = new URL(assets[id], env.PAGE_URL);
      if (url.origin !== new URL(env.PAGE_URL).origin) throw new Error("son");
      const res = await fetch(url);
      if (!res.ok) throw new Error("son");
      files[id] = join(dir, `son${Object.keys(files).length}`);
      await writeFile(files[id], Buffer.from(await res.arrayBuffer()));
    }

    stage = "images";
    const video = join(dir, "video.mp4");
    ffmpeg = startFfmpeg(["-f", "image2pipe", "-framerate", String(project.fps), "-c:v", "png", "-i", "-",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", video], "pipe");
    ffmpeg.child.stdin.on("error", () => {});
    for (let i = 0; i < frames; i++) {
      await page.evaluate((t) => window.__setTime(t), (i * 1000) / project.fps);
      const image = await page.screenshot({ type: "png" });
      if (!ffmpeg.child.stdin.write(image)) await Promise.race([once(ffmpeg.child.stdin, "drain"), ffmpeg.done]);
      if (i % 60 === 0) console.log(`images ${i}/${frames}`);
    }
    ffmpeg.child.stdin.end();
    await ffmpeg.done;

    let output = video;
    if (cues.length > 0) {
      stage = "mixage";
      output = join(dir, "final.mp4");
      ffmpeg = startFfmpeg(mixArgs(video, output, cues, files, duration / 1000), "ignore");
      await ffmpeg.done;
    }

    stage = "envoi";
    await upload(output);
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
    ffmpeg?.child.kill("SIGKILL");
    await browser?.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}

const needed = ["PAGE_URL", "JOB_SECRET", "B2_ENDPOINT", "B2_BUCKET", "B2_KEY_ID", "B2_APP_KEY"];
if (!/^[a-z0-9-]{1,64}$/i.test(jobId) || needed.some((k) => !env[k])) {
  console.log("configuration invalide");
  process.exit(1);
}
for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
  try {
    await notify("rendering");
    await render();
    await notify("done", { file: uploadedKey });
    console.log("termine");
    process.exit(0);
  } catch (error) {
    const status = error?.$metadata?.httpStatusCode ?? "-";
    console.log(`echec ${attempt}/${ATTEMPTS} etape=${stage} code=${status} type=${error?.name}`);
  }
}
await notify("failed", { stage });
process.exit(1);