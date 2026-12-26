/**
 * Audited HTML5 History API (pushState / replaceState / popstate) bridge for aero-host.wasm.
 *
 * Security invariants:
 * - Opt-in only (mode defaults to "off" in mountAeroApp so untrusted CDN embeds cannot
 *   mutate the host page's address bar unless explicitly enabled).
 * - Rejects schemes (http:, javascript:), protocol-relative URLs (//evil.com), control
 *   characters, and path traversal escaping basePath or window.location.origin.
 * - Coalesces rapid query/hash updates into replaceState to avoid Safari's pushState rate limit.
 * - Gracefully degrades inside opaque-origin sandboxed iframes where pushState throws SecurityError.
 */

const MAX_ROUTE_BYTES = 8192;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const encoder = new TextEncoder();

export function normalizeBasePath(raw) {
  if (raw === undefined || raw === null || raw === "") return "";
  if (typeof raw !== "string" || CONTROL_CHAR_RE.test(raw) || SCHEME_RE.test(raw) || raw.startsWith("//")) {
    throw new TypeError("options.basePath must be a clean same-origin path prefix");
  }
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "/") return "";
  const segments = trimmed.split("/");
  const resolved = [];
  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      throw new TypeError("options.basePath must not contain '..' segments");
    }
    resolved.push(seg);
  }
  return resolved.length > 0 ? "/" + resolved.join("/") : "";
}

export function normalizeAppRoute(raw) {
  if (typeof raw !== "string") return null;
  if (raw.length === 0) return "/";
  if (CONTROL_CHAR_RE.test(raw)) return null;
  if (encoder.encode(raw).byteLength > MAX_ROUTE_BYTES) return null;
  if (raw.startsWith("//") || SCHEME_RE.test(raw)) return null;

  let pathPart = raw;
  let hashPart = "";
  const hashIdx = pathPart.indexOf("#");
  if (hashIdx >= 0) {
    hashPart = pathPart.slice(hashIdx);
    pathPart = pathPart.slice(0, hashIdx);
  }
  let searchPart = "";
  const queryIdx = pathPart.indexOf("?");
  if (queryIdx >= 0) {
    searchPart = pathPart.slice(queryIdx);
    pathPart = pathPart.slice(0, queryIdx);
  }

  if (pathPart.startsWith("//") || SCHEME_RE.test(pathPart)) return null;
  const rawSegments = (pathPart || "/").split("/");
  const stack = [];
  for (const seg of rawSegments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(seg);
  }
  const normalizedPath = "/" + stack.join("/");
  return normalizedPath + searchPart + hashPart;
}

function routePathOnly(route) {
  let end = route.length;
  const q = route.indexOf("?");
  if (q >= 0 && q < end) end = q;
  const h = route.indexOf("#");
  if (h >= 0 && h < end) end = h;
  return route.slice(0, end) || "/";
}

/**
 * Extracts the starting app route from browser window.location according to history mode.
 *
 * @param {object} options
 * @param {"off"|"path"|"hash"|"callback"} [options.mode="off"]
 * @param {string} [options.basePath=""]
 * @param {Location} [options.location]
 * @returns {string|null} Normalized app route ("/...") or null when mode === "off" or "callback".
 */
export function readInitialBrowserRoute({ mode = "off", basePath = "", location = globalThis.location } = {}) {
  if (mode === "off" || mode === "callback" || !location) return null;
  const normBase = normalizeBasePath(basePath);
  if (mode === "hash") {
    const rawHash = typeof location.hash === "string" ? location.hash : "";
    const stripped = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
    return normalizeAppRoute(stripped.startsWith("/") ? stripped : "/" + stripped) ?? "/";
  }
  if (mode === "path") {
    const pathname = typeof location.pathname === "string" ? location.pathname : "/";
    const search = typeof location.search === "string" ? location.search : "";
    const hash = typeof location.hash === "string" ? location.hash : "";
    let relPath = pathname;
    if (normBase) {
      if (pathname === normBase) {
        relPath = "/";
      } else if (pathname.startsWith(normBase + "/")) {
        relPath = pathname.slice(normBase.length);
      } else {
        relPath = "/";
      }
    }
    return normalizeAppRoute(relPath + search + hash) ?? "/";
  }
  throw new TypeError(`Unsupported history mode: ${String(mode)}`);
}

function callWithUtf8(mod, text, fn) {
  const encoded = encoder.encode(text);
  if (encoded.byteLength > MAX_ROUTE_BYTES) return -7;
  const ptr = encoded.byteLength > 0 ? mod._malloc(encoded.byteLength) : 0;
  if (encoded.byteLength > 0 && !ptr) return -7;
  try {
    if (ptr) mod.HEAPU8.set(encoded, ptr);
    return fn(ptr, encoded.byteLength);
  } finally {
    if (ptr) mod._free(ptr);
  }
}

/**
 * Attaches two-way synchronization between AeroMancer's native router and HTML5 History
 * or a host-framework / iframe-parent callback.
 *
 * @param {object} options
 * @param {object} options.module Emscripten WASM module instance.
 * @param {"off"|"path"|"hash"|"callback"} [options.mode="off"]
 * @param {string} [options.basePath=""]
 * @param {number} [options.coalesceMs=300]
 * @param {string|null} [options.initialRoute]
 * @param {(info: { route: string; previousRoute: string; replace: boolean; source: "app" | "popstate" }) => boolean | void} [options.onRouteChange]
 * @param {Window} [options.window]
 * @param {() => number} [options.now]
 */
export function attachAeroWebHistory(options) {
  const {
    module: mod,
    mode = "off",
    basePath = "",
    coalesceMs = 300,
    initialRoute = null,
    onRouteChange = null,
    window: win = globalThis.window,
    now = () => Date.now(),
  } = options || {};

  if (mode !== "off" && mode !== "path" && mode !== "hash" && mode !== "callback") {
    throw new TypeError(`Unsupported history mode: ${String(mode)}`);
  }
  if (onRouteChange !== null && onRouteChange !== undefined && typeof onRouteChange !== "function") {
    throw new TypeError("options.onRouteChange must be a function");
  }

  const useBrowserHistory = (mode === "path" || mode === "hash") && Boolean(win && win.history && win.location);
  const useCallback = typeof onRouteChange === "function";
  if (!mod || (!useBrowserHistory && !useCallback && mode !== "callback")) {
    return {
      mode: "off",
      currentRoute: () => normalizeAppRoute(initialRoute) ?? "/",
      sync() {},
      navigate() {},
      dispose() {},
    };
  }

  const normBase = useBrowserHistory ? normalizeBasePath(basePath) : "";
  let disposed = false;
  let currentIdx = 0;
  let currentRoute =
    normalizeAppRoute(initialRoute) ??
    (useBrowserHistory ? readInitialBrowserRoute({ mode, basePath: normBase, location: win.location }) : null) ??
    "/";
  let lastPushMs = -Infinity;
  let rafId = 0;

  function formatBrowserUrl(route) {
    if (!useBrowserHistory) return null;
    const norm = normalizeAppRoute(route);
    if (!norm) return null;
    if (mode === "hash") {
      const basePathname = typeof win.location.pathname === "string" ? win.location.pathname : "/";
      const baseSearch = typeof win.location.search === "string" ? win.location.search : "";
      return `${basePathname}${baseSearch}#${norm}`;
    }
    const full = normBase ? (norm === "/" ? normBase : normBase + norm) : norm;
    // Verify same-origin containment when origin is non-opaque.
    if (typeof win.location.origin === "string" && win.location.origin !== "null" && win.location.origin.length > 0) {
      try {
        const parsed = new URL(full, win.location.origin);
        if (parsed.origin !== win.location.origin) return null;
        if (normBase && parsed.pathname !== normBase && !parsed.pathname.startsWith(normBase + "/")) {
          return null;
        }
      } catch {
        return null;
      }
    }
    return full;
  }

  function safeHistoryWrite(method, state, url) {
    if (!useBrowserHistory || !url) return false;
    try {
      win.history[method](state, "", url);
      return true;
    } catch {
      // Sandboxed opaque-origin iframes (without allow-same-origin) throw SecurityError.
      return false;
    }
  }

  function readNativeUrl(force = false) {
    if (disposed || typeof mod._aero_web_host_router_poll !== "function") return null;
    const ptr = mod._aero_web_host_router_poll(force ? 1 : 0);
    if (!ptr) return null;
    return mod.UTF8ToString(ptr);
  }

  function pushNativeNavigate(route) {
    if (disposed || typeof mod._aero_web_host_router_navigate !== "function") return -3;
    return callWithUtf8(mod, route, (ptr, len) => mod._aero_web_host_router_navigate(ptr, len));
  }

  // Stamp the current history entry with initial route state without creating an extra entry.
  if (useBrowserHistory) {
    const initialBrowserUrl = formatBrowserUrl(currentRoute);
    safeHistoryWrite("replaceState", { __aeroHistory: true, route: currentRoute, idx: currentIdx }, initialBrowserUrl);
  }

  function sync(force = false) {
    if (disposed) return;
    const raw = readNativeUrl(force);
    if (raw === null) return;
    const nextRoute = normalizeAppRoute(raw);
    if (!nextRoute || nextRoute === currentRoute) return;

    const ts = now();
    const previousRoute = currentRoute;
    const samePath = routePathOnly(nextRoute) === routePathOnly(previousRoute);
    const shouldReplace = samePath && ts - lastPushMs < coalesceMs;

    let allowBrowserWrite = true;
    if (useCallback) {
      const decision = onRouteChange({
        route: nextRoute,
        previousRoute,
        replace: shouldReplace,
        source: "app",
      });
      if (decision === false) allowBrowserWrite = false;
    }

    if (useBrowserHistory && allowBrowserWrite) {
      const browserUrl = formatBrowserUrl(nextRoute);
      if (browserUrl) {
        if (shouldReplace) {
          safeHistoryWrite("replaceState", { __aeroHistory: true, route: nextRoute, idx: currentIdx }, browserUrl);
        } else {
          currentIdx += 1;
          safeHistoryWrite("pushState", { __aeroHistory: true, route: nextRoute, idx: currentIdx }, browserUrl);
        }
      }
    }
    currentRoute = nextRoute;
    lastPushMs = ts;
  }

  function handlePopState(event) {
    if (disposed) return;
    const state = event && event.state && event.state.__aeroHistory ? event.state : null;
    const targetRoute =
      (state && normalizeAppRoute(state.route)) ||
      readInitialBrowserRoute({ mode, basePath: normBase, location: win.location }) ||
      "/";
    const targetIdx = state && typeof state.idx === "number" ? state.idx : null;
    const previousRoute = currentRoute;

    if (targetIdx !== null && targetIdx < currentIdx && typeof mod._aero_web_host_router_back === "function") {
      let actual = normalizeAppRoute(readNativeUrl(true) ?? "") ?? "/";
      for (let step = 0; step < 8 && actual !== targetRoute; step++) {
        const prev = actual;
        mod._aero_web_host_router_back();
        actual = normalizeAppRoute(readNativeUrl(true) ?? "") ?? "/";
        if (actual === prev) break;
      }
      if (actual !== targetRoute) {
        pushNativeNavigate(targetRoute);
      }
      currentIdx = targetIdx;
    } else if (
      targetIdx !== null &&
      targetIdx > currentIdx &&
      typeof mod._aero_web_host_router_forward === "function"
    ) {
      let actual = normalizeAppRoute(readNativeUrl(true) ?? "") ?? "/";
      for (let step = 0; step < 8 && actual !== targetRoute; step++) {
        const prev = actual;
        mod._aero_web_host_router_forward();
        actual = normalizeAppRoute(readNativeUrl(true) ?? "") ?? "/";
        if (actual === prev) break;
      }
      if (actual !== targetRoute) {
        pushNativeNavigate(targetRoute);
      }
      currentIdx = targetIdx;
    } else {
      pushNativeNavigate(targetRoute);
      if (targetIdx !== null) currentIdx = targetIdx;
    }
    currentRoute = targetRoute;
    if (useCallback && targetRoute !== previousRoute) {
      onRouteChange({
        route: targetRoute,
        previousRoute,
        replace: false,
        source: "popstate",
      });
    }
  }

  if (useBrowserHistory && typeof win.addEventListener === "function") {
    win.addEventListener("popstate", handlePopState);
  }

  function scheduleLoop() {
    if (disposed) return;
    sync(false);
    if (win && typeof win.requestAnimationFrame === "function") {
      rafId = win.requestAnimationFrame(scheduleLoop);
    }
  }
  if (win && typeof win.requestAnimationFrame === "function") {
    rafId = win.requestAnimationFrame(scheduleLoop);
  }

  return {
    mode: useBrowserHistory ? mode : useCallback ? "callback" : mode,
    currentRoute: () => currentRoute,
    sync,
    navigate(route, { replace = false } = {}) {
      if (disposed) return;
      const norm = normalizeAppRoute(route);
      if (!norm) return;
      pushNativeNavigate(norm);
      if (norm !== currentRoute) {
        currentRoute = norm;
        lastPushMs = now();
        if (useBrowserHistory) {
          if (replace) {
            safeHistoryWrite("replaceState", { __aeroHistory: true, route: norm, idx: currentIdx }, formatBrowserUrl(norm));
          } else {
            currentIdx += 1;
            safeHistoryWrite("pushState", { __aeroHistory: true, route: norm, idx: currentIdx }, formatBrowserUrl(norm));
          }
        }
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (rafId && win && typeof win.cancelAnimationFrame === "function") {
        win.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (useBrowserHistory && win && typeof win.removeEventListener === "function") {
        win.removeEventListener("popstate", handlePopState);
      }
    },
  };
}
