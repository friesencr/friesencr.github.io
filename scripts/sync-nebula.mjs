import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const sourceDir = resolve(process.cwd(), "../fun-app/dist-web");
const targetDir = resolve(process.cwd(), "public/games/nebula-2048");
const iconsDir = resolve(targetDir, "icons");

if (!existsSync(sourceDir)) {
  throw new Error(`Source directory not found: ${sourceDir}`);
}

mkdirSync(targetDir, { recursive: true });

// Remove old files except the generated icons/ directory
for (const entry of readdirSync(targetDir)) {
  if (entry === "icons") continue;
  rmSync(resolve(targetDir, entry), { recursive: true, force: true });
}

cpSync(sourceDir, targetDir, { recursive: true });

// Normalize .pak file permissions
for (const entry of readdirSync(targetDir)) {
  if (entry.endsWith(".pak")) {
    chmodSync(resolve(targetDir, entry), 0o644);
  }
}

// Extract PAK_URL and PAK_SHA256 from pak-meta.mjs
const pakMeta = readFileSync(resolve(targetDir, "pak-meta.mjs"), "utf8");
const pakUrlMatch = pakMeta.match(/PAK_URL\s*=\s*"([^"]+)"/);
const pakShaMatch = pakMeta.match(/PAK_SHA256\s*=\s*"([^"]+)"/);
if (!pakUrlMatch || !pakShaMatch) {
  throw new Error("Could not parse PAK_URL and PAK_SHA256 from pak-meta.mjs");
}
const pakUrl = pakUrlMatch[1];
const cacheVersion = pakShaMatch[1].slice(0, 12);

// Ensure manifest.webmanifest has PWA icons & scope
const manifestPath = resolve(targetDir, "manifest.webmanifest");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
manifest.id = "./";
manifest.scope = "./";
manifest.icons = [
  { src: "./icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" },
  { src: "./icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
];
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

// Ensure index.html has apple-touch-icon and Service Worker registration
const indexPath = resolve(targetDir, "index.html");
let html = readFileSync(indexPath, "utf8");
if (!html.includes("apple-touch-icon")) {
  html = html.replace(
    '<link rel="manifest" href="./manifest.webmanifest">',
    '<link rel="apple-touch-icon" sizes="180x180" href="./icons/icon-180.png">\n  <link rel="icon" type="image/png" sizes="192x192" href="./icons/icon-192.png">\n  <link rel="manifest" href="./manifest.webmanifest">'
  );
}
if (!html.includes('serviceWorker.register("./sw.js"')) {
  html = html.replace(
    "</body>",
    `  <script>\n    if ("serviceWorker" in navigator) {\n      window.addEventListener("load", () => {\n        navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => {});\n      });\n    }\n  </script>\n</body>`
  );
}
writeFileSync(indexPath, html);

// Generate versioned offline Service Worker
const precacheUrls = [
  "./",
  "./index.html",
  "./boot.mjs",
  "./pak-meta.mjs",
  "./aero-host.js",
  "./aero-host.wasm",
  "./aero-host-web.mjs",
  "./aero-web-a11y.mjs",
  "./aero-web-history.mjs",
  pakUrl,
  "./manifest.webmanifest",
  ...(existsSync(iconsDir) ? ["./icons/icon-180.png", "./icons/icon-192.png", "./icons/icon-512.png"] : []),
];

const swSource = `const CACHE_NAME = "nebula-2048-${cacheVersion}";

const PRECACHE_URLS = ${JSON.stringify(precacheUrls, null, 2)};

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("nebula-2048-") && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(request)
        .then((response) => {
          if (response.ok && response.type === "basic") {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => {
          if (request.mode === "navigate") {
            return caches.match("./index.html");
          }
          return Response.error();
        });
    })
  );
});
`;
writeFileSync(resolve(targetDir, "sw.js"), swSource);
console.log(`Synced Nebula 2048 (${pakUrl}, cache=nebula-2048-${cacheVersion}) -> ${targetDir}`);
