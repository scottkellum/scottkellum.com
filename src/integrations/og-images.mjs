// Generates Open Graph images for every built page.
//
// After `astro build`, this finds each HTML page with an `og:image` pointing at
// `/og/…png`, loads `/og-template/?title=…` (src/pages/og-template.astro) in a
// headless browser, and screenshots it to that path in `dist`. The template
// page itself is deleted from the build output afterwards.

import { readdir, readFile, rm, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TEMPLATE_DIR = "og-template";
const IMAGE_PREFIX = "/og/";
const WIDTH = 1200;
const HEIGHT = 630;
// Requests are served straight from `dist` through Playwright's router, so no
// local server is needed. Only these remote hosts (web fonts) are allowed.
const ORIGIN = "http://og.local";
const ALLOWED_HOSTS = ["typographer.io"];

export default function ogImages() {
  return {
    name: "og-images",
    hooks: {
      "astro:build:done": async ({ dir, logger }) => {
        const root = fileURLToPath(dir);
        try {
          const jobs = await collectJobs(root);
          if (jobs.length === 0) return;

          const browser = await launchBrowser(logger);
          if (!browser) return;

          try {
            await render(browser, root, jobs, logger);
            logger.info(`Generated ${jobs.length} OG images`);
          } finally {
            await browser.close();
          }
        } finally {
          await rm(path.join(root, TEMPLATE_DIR), {
            recursive: true,
            force: true,
          });
        }
      },
    },
  };
}

async function collectJobs(root) {
  const jobs = new Map();
  for await (const file of walkHtml(root)) {
    if (path.relative(root, file).startsWith(TEMPLATE_DIR + path.sep)) continue;

    const html = await readFile(file, "utf8");
    const image = getMeta(html, "og:image");
    if (!image) continue;

    const { pathname } = new URL(image, ORIGIN);
    if (!pathname.startsWith(IMAGE_PREFIX)) continue;

    const title = cleanTitle(getMeta(html, "og:title") ?? "");
    jobs.set(pathname, {
      title,
      output: path.join(root, decodeURIComponent(pathname)),
    });
  }
  return [...jobs.values()];
}

// Strips the site name that page <title>s carry, since the image already shows it.
function cleanTitle(title) {
  return title
    .replace(/\s*\|\s*Scott Kellum$/, "")
    .replace(/^Scott Kellum\s*[—–-]\s*/, "")
    .trim();
}

async function launchBrowser(logger) {
  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    logger.warn(
      "Skipping OG images: the `playwright` package is not installed.",
    );
    return null;
  }

  // Prefer Playwright's bundled Chromium (`npx playwright install chromium`),
  // falling back to a locally installed Google Chrome.
  try {
    return await chromium.launch();
  } catch {}
  try {
    return await chromium.launch({ channel: "chrome" });
  } catch {}

  logger.warn(
    "Skipping OG images: no browser found. Run `npx playwright install chromium` or install Google Chrome.",
  );
  return null;
}

async function render(browser, root, jobs, logger) {
  const context = await browser.newContext({
    viewport: { width: WIDTH, height: HEIGHT },
    deviceScaleFactor: 1,
    reducedMotion: "reduce",
  });

  await context.route(`${ORIGIN}/**`, async (route) => {
    let pathname = decodeURIComponent(new URL(route.request().url()).pathname);
    if (pathname.endsWith("/")) pathname += "index.html";
    const file = path.join(root, pathname);
    if (!file.startsWith(root)) return route.fulfill({ status: 403 });
    try {
      await route.fulfill({ path: file });
    } catch {
      await route.fulfill({ status: 404 });
    }
  });
  // Block anything else outside of the build output (analytics, beacons, etc).
  await context.route(
    (url) => url.origin !== ORIGIN && !ALLOWED_HOSTS.includes(url.hostname),
    (route) => route.abort(),
  );

  const page = await context.newPage();
  const failedFonts = new Set();
  for (const { title, output } of jobs) {
    const query = new URLSearchParams({ title });
    await page.goto(`${ORIGIN}/${TEMPLATE_DIR}/?${query}`, {
      waitUntil: "load",
    });
    const failed = await page.evaluate(async () => {
      document.body.getBoundingClientRect();
      await document.fonts.ready;
      return [...document.fonts]
        .filter((font) => font.status === "error")
        .map((font) => `${font.family} ${font.weight} ${font.style}`);
    });
    failed.forEach((font) => failedFonts.add(font));
    await mkdir(path.dirname(output), { recursive: true });
    await page.screenshot({ path: output, type: "png" });
  }

  if (failedFonts.size) {
    logger.warn(
      `Some fonts failed to load in OG images: ${[...failedFonts].join(", ")}`,
    );
  }

  await context.close();
}

async function* walkHtml(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walkHtml(full);
    else if (entry.name.endsWith(".html")) yield full;
  }
}

function getMeta(html, property) {
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = Object.fromEntries(
      [...tag.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)].map(([, key, value]) => [
        key.toLowerCase(),
        value,
      ]),
    );
    if (attrs.property === property) return decodeEntities(attrs.content ?? "");
  }
  return undefined;
}

function decodeEntities(text) {
  const named = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: "\u00a0",
  };
  return text.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (match, entity) => {
    if (entity[0] === "#") {
      const hex = entity[1].toLowerCase() === "x";
      return String.fromCodePoint(
        parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10),
      );
    }
    return named[entity.toLowerCase()] ?? match;
  });
}
