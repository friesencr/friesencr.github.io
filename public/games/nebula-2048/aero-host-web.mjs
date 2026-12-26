/**
 * Audited CDN embedder loader for hardened aero-host WASM builds.
 *
 * Security properties enforced by this wrapper:
 * - Zero dynamic code evaluation (no eval / new Function / innerHTML).
 * - Never auto-loads a .pak from window.location.search (?pak=...) so pages embedding
 *   this loader cannot be turned into an open arbitrary-code host.
 * - Supports mandatory SHA-256 verification (checked natively in constant time inside
 *   aero-host.wasm before parsing a single byte of the .pak).
 */

import { attachAeroWebBridge } from "./aero-web-a11y.mjs";
import { attachAeroWebHistory, normalizeAppRoute, readInitialBrowserRoute } from "./aero-web-history.mjs";

const DEFAULT_MAX_PAK_BYTES = 32 * 1024 * 1024;

function isHexSha256(value) {
  return typeof value === "string" && /^[0-9a-fA-F]{64}$/.test(value);
}

/**
 * Validates pakUrl against protocol and optional same-origin / allowedOrigins policy.
 *
 * @param {string} pakUrl
 * @param {object} [options]
 * @param {boolean} [options.sameOrigin=false] Require pakUrl to match baseHref's origin.
 * @param {readonly string[]|null} [options.allowedOrigins=null] Optional origin allowlist (e.g. ["https://cdn.example.com"]).
 * @param {string} [options.baseHref] Base URL for relative pakUrl resolution (defaults to location.href).
 * @returns {string} Resolved absolute URL string.
 */
export function validatePakUrl(pakUrl, options = {}) {
  const { sameOrigin = false, allowedOrigins = null, baseHref = globalThis.location?.href } = options;
  if (typeof pakUrl !== "string" || pakUrl.length === 0) {
    throw new TypeError("pakUrl must be a non-empty string");
  }
  let parsed;
  try {
    parsed = baseHref ? new URL(pakUrl, baseHref) : new URL(pakUrl);
  } catch {
    throw new TypeError("pakUrl is not a valid URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new TypeError(`pakUrl protocol '${parsed.protocol}' is not allowed (use https: or http:)`);
  }

  let baseOrigin = null;
  if (baseHref) {
    try {
      const baseParsed = new URL(baseHref);
      if (baseParsed.origin && baseParsed.origin !== "null") baseOrigin = baseParsed.origin;
    } catch {}
  }

  const allowedSet = new Set();
  if (Array.isArray(allowedOrigins)) {
    for (const entry of allowedOrigins) {
      if (typeof entry !== "string" || !entry) {
        throw new TypeError("options.allowedOrigins entries must be non-empty origin strings");
      }
      const norm = new URL(entry).origin;
      if (!norm || norm === "null") {
        throw new TypeError(`Invalid origin in options.allowedOrigins: ${entry}`);
      }
      allowedSet.add(norm);
    }
  }
  if (sameOrigin) {
    if (!baseOrigin) {
      throw new Error("options.sameOrigin requires a non-opaque host origin");
    }
    allowedSet.add(baseOrigin);
  }
  if (sameOrigin || Array.isArray(allowedOrigins)) {
    if (!allowedSet.has(parsed.origin)) {
      throw new Error(`pakUrl origin '${parsed.origin}' is blocked by host origin policy`);
    }
  }
  return parsed.href;
}

/**
 * Mounts a compiled AeroMancer .pak inside a hardened aero-host.wasm instance.
 *
 * @param {object} options
 * @param {HTMLCanvasElement} options.canvas Target WebGL 2 canvas element.
 * @param {(moduleArg: object) => Promise<object>} options.createHostModule Emscripten ES6 factory exported by aero-host.js.
 * @param {string} [options.pakUrl] Explicit URL to fetch the .pak from (must be explicitly supplied by embedder).
 * @param {boolean} [options.sameOrigin=false] Restrict pakUrl strictly to the host page's origin.
 * @param {readonly string[]} [options.allowedOrigins] Optional origin allowlist for pakUrl fetches.
 * @param {Uint8Array} [options.pakBytes] Pre-fetched .pak bytes (alternative to pakUrl).
 * @param {string} [options.sha256] Optional 64-char hex SHA-256 digest verified in constant time inside WASM.
 * @param {number} [options.maxPakBytes] Client-side pre-flight cap (cannot exceed WASM's compiled 16 MiB ceiling).
 * @param {number} [options.width] Initial logical width (defaults to canvas clientWidth).
 * @param {number} [options.height] Initial logical height (defaults to canvas clientHeight).
 * @param {"auto"|"always"|"off"} [options.accessibility="auto"] DOM/ARIA accessibility mirror mode.
 * @param {boolean} [options.clipboard=true] Enable user-gesture copy/cut/paste bridge.
 * @param {boolean} [options.ime=true] Enable hidden IME / mobile keyboard proxy.
 * @param {"off"|"path"|"hash"|"callback"} [options.history="off"] Opt-in HTML5 History or callback router sync mode.
 * @param {string} [options.basePath=""] Base URL prefix when options.history === "path" (e.g. "/studio").
 * @param {string} [options.initialRoute] Explicit starting route (overrides window.location; ideal for callback/iframe embeds).
 * @param {(info: { route: string; previousRoute: string; replace: boolean; source: "app" | "popstate" }) => boolean | void} [options.onRouteChange] Route-change callback (works in any history mode; return false to veto pushState).
 * @param {number} [options.historyCoalesceMs=300] Coalesce window for same-path query/hash replaceState updates.
 * @param {HTMLElement} [options.overlayContainer] Optional positioned container for the ARIA/IME overlay.
 * @returns {Promise<{ resize(width: number, height: number): void; enableAccessibility(): void; syncAccessibility(force?: boolean): void; navigate(route: string, opts?: { replace?: boolean }): void; unmount(): void }>}
 */
export async function mountAeroApp(options) {
  if (!options || typeof options !== "object") {
    throw new TypeError("mountAeroApp requires an options object");
  }
  const { canvas, createHostModule, pakUrl, pakBytes, sha256 } = options;
  if (!(canvas instanceof HTMLCanvasElement)) {
    throw new TypeError("options.canvas must be an HTMLCanvasElement");
  }
  if (typeof createHostModule !== "function") {
    throw new TypeError("options.createHostModule must be the Emscripten ES6 module factory");
  }
  if (sha256 !== undefined && sha256 !== null && !isHexSha256(sha256)) {
    throw new TypeError("options.sha256 must be a 64-character hex SHA-256 digest");
  }
  const maxBytes = Math.min(
    typeof options.maxPakBytes === "number" && options.maxPakBytes > 0 ? options.maxPakBytes : DEFAULT_MAX_PAK_BYTES,
    DEFAULT_MAX_PAK_BYTES
  );

  let pakPromise;
  if (pakBytes instanceof Uint8Array) {
    pakPromise = Promise.resolve(pakBytes);
  } else if (typeof pakUrl === "string" && pakUrl.length > 0) {
    const resolvedPakUrl = validatePakUrl(pakUrl, {
      sameOrigin: Boolean(options.sameOrigin),
      allowedOrigins: options.allowedOrigins ?? null,
    });
    pakPromise = fetch(resolvedPakUrl, { credentials: "omit", cache: "force-cache" }).then(async (response) => {
      if (!response.ok) {
        throw new Error(`Failed to fetch pak (${response.status} ${response.statusText})`);
      }
      return new Uint8Array(await response.arrayBuffer());
    });
  } else {
    throw new TypeError("Provide either options.pakBytes (Uint8Array) or options.pakUrl (string)");
  }

  // Overlap .pak download with aero-host.wasm fetch + streaming compilation.
  const [bytes, mod] = await Promise.all([
    pakPromise,
    createHostModule({
      canvas,
      noInitialRun: true,
      printErr: (text) => console.error("[aero-host]", text),
    }),
  ]);

  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
    throw new RangeError(`Pak size (${bytes.byteLength} bytes) is outside allowed bounds (1..${maxBytes})`);
  }

  const width = Math.max(1, Math.round(options.width ?? (canvas.clientWidth || canvas.width || 1280)));
  const height = Math.max(1, Math.round(options.height ?? (canvas.clientHeight || canvas.height || 720)));

  const historyMode = options.history ?? "off";
  const basePath = options.basePath ?? "";
  let initialRoute = null;
  if (options.initialRoute !== undefined && options.initialRoute !== null) {
    initialRoute = normalizeAppRoute(options.initialRoute);
    if (!initialRoute) {
      throw new TypeError("options.initialRoute must be a clean relative route starting with '/'");
    }
  } else {
    initialRoute = readInitialBrowserRoute({ mode: historyMode, basePath });
  }

  const pakPtr = mod._malloc(bytes.byteLength);
  if (!pakPtr) {
    throw new Error("WASM allocation failed for pak buffer");
  }
  let shaPtr = 0;
  let routePtr = 0;
  try {
    mod.HEAPU8.set(bytes, pakPtr);
    if (sha256) {
      const encoded = new TextEncoder().encode(sha256 + "\0");
      shaPtr = mod._malloc(encoded.byteLength);
      if (!shaPtr) throw new Error("WASM allocation failed for sha256 buffer");
      mod.HEAPU8.set(encoded, shaPtr);
    }
    if (initialRoute) {
      const encoded = new TextEncoder().encode(initialRoute + "\0");
      routePtr = mod._malloc(encoded.byteLength);
      if (!routePtr) throw new Error("WASM allocation failed for initial route buffer");
      mod.HEAPU8.set(encoded, routePtr);
    }
    const rc = mod._aero_web_host_mount_pak(pakPtr, bytes.byteLength, shaPtr, width, height, routePtr);
    if (rc !== 0) {
      const errPtr = mod._aero_web_host_last_error();
      const msg = errPtr ? mod.UTF8ToString(errPtr) : "Failed to mount application pak";
      throw new Error(msg);
    }
  } finally {
    if (routePtr) mod._free(routePtr);
    if (shaPtr) mod._free(shaPtr);
    mod._free(pakPtr);
  }

  const bridge = attachAeroWebBridge({
    canvas,
    module: mod,
    accessibility: options.accessibility ?? "auto",
    clipboard: options.clipboard ?? true,
    ime: options.ime ?? true,
    overlayContainer: options.overlayContainer ?? null,
  });

  const historyBridge = attachAeroWebHistory({
    module: mod,
    mode: historyMode,
    basePath,
    coalesceMs: options.historyCoalesceMs ?? 300,
    initialRoute,
    onRouteChange: options.onRouteChange ?? null,
  });

  let unmounted = false;
  let observer = null;
  if (typeof ResizeObserver === "function") {
    observer = new ResizeObserver((entries) => {
      if (unmounted) return;
      for (const entry of entries) {
        const w = Math.max(1, Math.round(entry.contentRect.width));
        const h = Math.max(1, Math.round(entry.contentRect.height));
        mod._aero_web_host_resize(w, h);
        bridge.sync(false);
      }
    });
    observer.observe(canvas);
  }

  return {
    resize(w, h) {
      if (!unmounted && w > 0 && h > 0) {
        mod._aero_web_host_resize(Math.round(w), Math.round(h));
        bridge.sync(false);
      }
    },
    enableAccessibility() {
      if (!unmounted) bridge.enableAccessibility();
    },
    syncAccessibility(force = false) {
      if (!unmounted) bridge.sync(force);
    },
    navigate(route, opts) {
      if (!unmounted) historyBridge.navigate(route, opts);
    },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      historyBridge.dispose();
      bridge.dispose();
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      mod._aero_web_host_unmount();
    },
  };
}
