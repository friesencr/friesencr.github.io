import createHostModule from "./aero-host.js";
import { mountAeroApp } from "./aero-host-web.mjs";
import { PAK_SHA256, PAK_URL } from "./pak-meta.mjs";

const canvas = document.getElementById("canvas");
const overlay = document.getElementById("overlay");
const statusDetail = document.getElementById("status-detail");
const reloadBtn = document.getElementById("reload-btn");
const fullscreenBtn = document.getElementById("fullscreen-btn");
const fullscreenLabel = document.getElementById("fullscreen-label");

// Cap backing WebGL resolution on ultra-high-DPR phones (e.g. 3x iPhone / 3.5x Android)
// to 2x Retina: cuts GPU fragment fill-rate & memory bandwidth by 2.25x-3x while keeping
// crisp 300+ PPI visuals. Also hint high-performance WebGL2 GPU clock state.
const isMobileTouch =
  (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches) ||
  (navigator.maxTouchPoints ?? 0) > 0;
if (isMobileTouch && window.devicePixelRatio > 2) {
  try {
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      get: () => 2,
    });
  } catch {}
}
const origGetContext = canvas.getContext.bind(canvas);
canvas.getContext = (type, attrs) => {
  if (type === "webgl2" || type === "webgl") {
    return origGetContext(type, {
      ...(attrs || {}),
      powerPreference: "high-performance",
      antialias: false,
      depth: false,
      stencil: false,
    });
  }
  return origGetContext(type, attrs);
};

reloadBtn.addEventListener("click", () => location.reload());

function showError(message) {
  overlay.hidden = false;
  overlay.classList.remove("fade-out");
  overlay.classList.add("error");
  statusDetail.textContent = message;
}

function hideOverlay() {
  overlay.classList.add("fade-out");
  window.setTimeout(() => {
    if (overlay.classList.contains("fade-out")) {
      overlay.hidden = true;
    }
  }, 240);
}

// Keep keyboard navigation focused on the WebGL canvas
canvas.addEventListener("pointerdown", () => {
  canvas.focus({ preventScroll: true });
});

// Native-feeling mobile touch swipe -> direct WASM key dispatch (W/A/S/D).
// Dispatches synchronously into aero-host.wasm via _aero_web_host_key_down so swipes
// work identically on iOS Safari and Android Chrome without DOM focus quirks or
// synthetic KeyboardEvent timing races. Uses W/A/S/D (not Arrow keys) so modal
// scrolling/sliders/focus remain untouched whenever a dialog is open.
const SWIPE_KEYS = {
  up: { aeroKey: 119, key: "w", code: "KeyW", keyCode: 87 },
  down: { aeroKey: 115, key: "s", code: "KeyS", keyCode: 83 },
  left: { aeroKey: 97, key: "a", code: "KeyA", keyCode: 65 },
  right: { aeroKey: 100, key: "d", code: "KeyD", keyCode: 68 },
};

let hostMod = null;

function makeKeyEvent(type, spec) {
  const ev = new KeyboardEvent(type, {
    key: spec.key,
    code: spec.code,
    keyCode: spec.keyCode,
    which: spec.keyCode,
    bubbles: true,
    cancelable: true,
  });
  if (ev.keyCode !== spec.keyCode) {
    try {
      Object.defineProperty(ev, "keyCode", { value: spec.keyCode });
      Object.defineProperty(ev, "which", { value: spec.keyCode });
    } catch {}
  }
  return ev;
}

function dispatchSwipeDirection(dir) {
  const spec = SWIPE_KEYS[dir];
  if (!spec) return;
  if (hostMod && typeof hostMod._aero_web_host_key_down === "function") {
    hostMod._aero_web_host_key_down(spec.aeroKey, 0);
    return;
  }
  canvas.focus({ preventScroll: true });
  window.dispatchEvent(makeKeyEvent("keydown", spec));
  window.setTimeout(() => {
    window.dispatchEvent(makeKeyEvent("keyup", spec));
  }, 24);
}

let touchTracking = false;
let touchSwiped = false;
let touchId = null;
let touchStartX = 0;
let touchStartY = 0;

function resetTouchTracking() {
  touchTracking = false;
  touchSwiped = false;
  touchId = null;
}

function tryCommitTouchSwipe(x, y, thresholdPx) {
  const dx = x - touchStartX;
  const dy = y - touchStartY;
  if (Math.hypot(dx, dy) < thresholdPx) return false;
  const dir = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? "right" : "left") : dy > 0 ? "down" : "up";
  touchSwiped = true;
  dispatchSwipeDirection(dir);
  return true;
}

canvas.addEventListener(
  "touchstart",
  (event) => {
    if (event.touches.length !== 1) {
      resetTouchTracking();
      return;
    }
    const t = event.touches[0];
    touchId = t.identifier;
    touchStartX = t.clientX;
    touchStartY = t.clientY;
    touchTracking = true;
    touchSwiped = false;
  },
  { passive: true }
);

window.addEventListener(
  "touchmove",
  (event) => {
    if (!touchTracking) return;
    if (event.touches.length === 1) {
      event.preventDefault();
    }
    if (touchSwiped) return;
    for (let i = 0; i < event.changedTouches.length; i++) {
      const t = event.changedTouches[i];
      if (t.identifier === touchId) {
        tryCommitTouchSwipe(t.clientX, t.clientY, 22);
        break;
      }
    }
  },
  { passive: false }
);

window.addEventListener(
  "touchend",
  (event) => {
    if (!touchTracking) return;
    for (let i = 0; i < event.changedTouches.length; i++) {
      const t = event.changedTouches[i];
      if (t.identifier === touchId) {
        if (!touchSwiped) {
          tryCommitTouchSwipe(t.clientX, t.clientY, 16);
        }
        resetTouchTracking();
        return;
      }
    }
    if (event.touches.length === 0) {
      resetTouchTracking();
    }
  },
  { passive: true }
);

window.addEventListener(
  "touchcancel",
  () => {
    resetTouchTracking();
  },
  { passive: true }
);

// Prevent browser scroll/navigation defaults on arrow keys while playing
window.addEventListener(
  "keydown",
  (event) => {
    if (
      event.key === "ArrowUp" ||
      event.key === "ArrowDown" ||
      event.key === "ArrowLeft" ||
      event.key === "ArrowRight"
    ) {
      event.preventDefault();
    }
    if (event.key === "f" || event.key === "F") {
      if (!event.metaKey && !event.ctrlKey && !event.altKey) {
        toggleFullscreen();
      }
    }
  },
  { passive: false }
);

function syncFullscreenLabel() {
  const isFs = Boolean(document.fullscreenElement);
  fullscreenLabel.textContent = isFs ? "Exit Fullscreen" : "Fullscreen";
}

async function toggleFullscreen() {
  if (!document.fullscreenEnabled) return;
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await document.documentElement.requestFullscreen();
    }
  } catch {
    // Fullscreen can be declined by browser gesture or iframe policy
  } finally {
    canvas.focus({ preventScroll: true });
  }
}

if (document.fullscreenEnabled) {
  fullscreenBtn.hidden = false;
  fullscreenBtn.addEventListener("click", () => {
    toggleFullscreen();
  });
  document.addEventListener("fullscreenchange", syncFullscreenLabel);
  syncFullscreenLabel();
}

canvas.addEventListener("webglcontextlost", (event) => {
  event.preventDefault();
  showError("WebGL 2 graphics context was lost. Reload to continue.");
});

async function start() {
  if (typeof WebGL2RenderingContext === "undefined") {
    showError("This browser does not support WebGL 2, which Nebula 2048 requires.");
    return;
  }

  const hostErrors = [];
  const t0 = performance.now();
  const wrappedCreateHostModule = async (moduleArg) => {
    const origPrintErr = moduleArg?.printErr;
    const mod = await createHostModule({
      ...moduleArg,
      printErr: (text) => {
        const line = String(text ?? "");
        if (!line.includes("Backend diagnostic item 11")) {
          hostErrors.push(line);
          if (hostErrors.length > 40) hostErrors.shift();
        }
        if (typeof origPrintErr === "function") origPrintErr(text);
      },
    });
    hostMod = mod;
    // Skip per-frame WASM accessibility snapshot + JSON serialization until a screen reader
    // or caller activates accessibility (force=1), keeping mobile frame pacing lock-smooth.
    if (typeof mod._aero_web_host_a11y_poll === "function") {
      const rawA11yPoll = mod._aero_web_host_a11y_poll.bind(mod);
      let a11yPollActive = false;
      mod._aero_web_host_a11y_poll = (force) => {
        if (force) a11yPollActive = true;
        return a11yPollActive ? rawA11yPoll(force) : 0;
      };
    }
    return mod;
  };

  try {
    statusDetail.textContent = "Verifying & mounting Nebula 2048…";
    const handle = await mountAeroApp({
      canvas,
      createHostModule: wrappedCreateHostModule,
      pakUrl: PAK_URL,
      sha256: PAK_SHA256,
      sameOrigin: true,
      ime: false,
    });

    window.addEventListener("beforeunload", () => {
      try {
        handle.unmount();
      } catch {
        // Ignore teardown errors on unload
      }
    });

    canvas.focus({ preventScroll: true });
    hideOverlay();
  } catch (err) {
    const elapsedMs = Math.round(performance.now() - t0);
    const errText = err instanceof Error ? err.message : String(err);
    console.error("[Nebula 2048 WASM]", err);
    const rootCause = hostErrors.find((l) => l.includes("[ERROR]") || l.includes("Caused by:")) ?? "";
    const detail = [
      rootCause || errText,
      "",
      `elapsed=${elapsedMs}ms vp=${window.innerWidth}x${window.innerHeight} dpr=${window.devicePixelRatio}`,
      ...(hostErrors.length ? ["", ...hostErrors.slice(0, 12)] : []),
    ].join("\n");
    showError(detail);
    try {
      fetch("./__diag", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userAgent: navigator.userAgent,
          elapsedMs,
          vp: `${window.innerWidth}x${window.innerHeight}`,
          dpr: window.devicePixelRatio,
          error: errText,
          hostErrors,
        }),
      }).catch(() => {});
    } catch {}
  }
}

start();
