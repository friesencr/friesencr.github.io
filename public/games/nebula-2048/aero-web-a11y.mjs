/**
 * Audited Web Accessibility (ARIA DOM mirror), IME / mobile keyboard proxy, and
 * user-gesture Clipboard bridge for hardened aero-host.wasm.
 *
 * Security invariants:
 * - Zero dynamic code evaluation (no eval, new Function, or innerHTML).
 * - Clipboard transfers run strictly inside browser user-gesture copy/cut/paste
 *   events via event.clipboardData (zero background navigator.clipboard reads).
 * - Compatible with strict CSP (default-src 'none'; script-src 'self' 'wasm-unsafe-eval').
 */

export const A11Y_ACTION = Object.freeze({
  FOCUS: 0,
  ACTIVATE: 1,
  TOGGLE: 2,
  INCREMENT: 3,
  DECREMENT: 4,
  SET_VALUE: 5,
});

export const A11Y_STATE = Object.freeze({
  DISABLED: 1 << 0,
  FOCUSED: 1 << 1,
  FOCUSABLE: 1 << 2,
  CHECKED: 1 << 3,
  SELECTED: 1 << 4,
  EXPANDED: 1 << 5,
  READONLY: 1 << 6,
  MODAL: 1 << 7,
  OFFSCREEN: 1 << 8,
  INDETERMINATE: 1 << 9,
  MULTILINE: 1 << 10,
  INVALID: 1 << 11,
});

export const AERO_KEY = Object.freeze({
  BACKSPACE: 8,
  TAB: 9,
  RETURN: 13,
  ESCAPE: 27,
  SPACE: 32,
  A: 97,
  C: 99,
  V: 118,
  X: 120,
  Y: 121,
  Z: 122,
  DELETE: 127,
  HOME: 0x4000004a,
  END: 0x4000004d,
  RIGHT: 0x4000004f,
  LEFT: 0x40000050,
  DOWN: 0x40000051,
  UP: 0x40000052,
});

export const AERO_KMOD = Object.freeze({
  NONE: 0,
  SHIFT: 0x0001,
  CTRL: 0x0040,
  ALT: 0x0100,
  GUI: 0x0400,
});

const MAX_CLIPBOARD_BYTES = 256 * 1024;
const encoder = new TextEncoder();

export function parseNodeId(id) {
  if (typeof id !== "string") return null;
  const parts = id.split(":");
  if (parts.length !== 4) return null;
  const arenaLo = Number(parts[0]) >>> 0;
  const arenaHi = Number(parts[1]) >>> 0;
  const index = Number(parts[2]) >>> 0;
  const gen = Number(parts[3]) >>> 0;
  return { arenaLo, arenaHi, index, gen };
}

function mapDomKeyToAero(key) {
  switch (key) {
    case "Backspace": return AERO_KEY.BACKSPACE;
    case "Tab": return AERO_KEY.TAB;
    case "Enter": return AERO_KEY.RETURN;
    case "Escape": return AERO_KEY.ESCAPE;
    case " ": return AERO_KEY.SPACE;
    case "Delete": return AERO_KEY.DELETE;
    case "Home": return AERO_KEY.HOME;
    case "End": return AERO_KEY.END;
    case "ArrowRight": return AERO_KEY.RIGHT;
    case "ArrowLeft": return AERO_KEY.LEFT;
    case "ArrowDown": return AERO_KEY.DOWN;
    case "ArrowUp": return AERO_KEY.UP;
    default: {
      if (typeof key === "string" && key.length === 1) {
        const lower = key.toLowerCase();
        const code = lower.charCodeAt(0);
        if (code >= 97 && code <= 122) return code;
      }
      return 0;
    }
  }
}

function mapDomModifiersToAero(event) {
  let mods = AERO_KMOD.NONE;
  if (event.shiftKey) mods |= AERO_KMOD.SHIFT;
  if (event.ctrlKey || event.metaKey) mods |= AERO_KMOD.CTRL;
  if (event.altKey) mods |= AERO_KMOD.ALT;
  return mods;
}

function elementSpecForNode(node) {
  const multiline = (node.states & A11Y_STATE.MULTILINE) !== 0;
  switch (node.role) {
    case "button": return { tag: "button", type: "button", role: null };
    case "switch": return { tag: "button", type: "button", role: "switch" };
    case "checkbox": return { tag: "input", type: "checkbox", role: null };
    case "radio": return { tag: "input", type: "radio", role: null };
    case "slider": return { tag: "input", type: "range", role: null };
    case "textbox": return multiline
      ? { tag: "textarea", type: null, role: null }
      : { tag: "input", type: "text", role: null };
    case "link": return { tag: "a", type: null, role: "link" };
    case "separator": return { tag: "hr", type: null, role: "separator" };
    case "text": return { tag: "span", type: null, role: null };
    default: return { tag: "div", type: null, role: node.role || "group" };
  }
}

function setOrRemoveAttr(el, name, value) {
  if (value === null || value === undefined || value === "") {
    el.removeAttribute(name);
  } else {
    el.setAttribute(name, String(value));
  }
}

function callWithUtf8(mod, text, fn) {
  const encoded = encoder.encode(text);
  if (encoded.byteLength > MAX_CLIPBOARD_BYTES) {
    return -7; // AERO_FULL
  }
  const ptr = encoded.byteLength > 0 ? mod._malloc(encoded.byteLength) : 0;
  if (encoded.byteLength > 0 && !ptr) {
    return -7;
  }
  try {
    if (ptr) mod.HEAPU8.set(encoded, ptr);
    return fn(ptr, encoded.byteLength);
  } finally {
    if (ptr) mod._free(ptr);
  }
}

function applyOverlayBoxStyle(el, x, y, w, h) {
  el.style.position = "absolute";
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
  el.style.width = `${Math.max(1, w)}px`;
  el.style.height = `${Math.max(1, h)}px`;
  el.style.margin = "0";
  el.style.padding = "0";
  el.style.border = "0";
  el.style.boxSizing = "border-box";
}

/**
 * Attaches the ARIA DOM mirror, IME/mobile keyboard proxy, and user-gesture clipboard
 * bridge to a mounted aero-host.wasm canvas.
 *
 * @param {object} options
 * @param {HTMLCanvasElement} options.canvas
 * @param {object} options.module Emscripten WASM module instance.
 * @param {"auto"|"always"|"off"} [options.accessibility="auto"]
 * @param {boolean} [options.clipboard=true]
 * @param {boolean} [options.ime=true]
 * @param {HTMLElement} [options.overlayContainer] Optional positioned container for the semantic overlay.
 * @param {Document} [options.document] Optional Document override (for headless unit testing).
 * @param {Window} [options.window] Optional Window override (for headless unit testing).
 */
export function attachAeroWebBridge(options) {
  const {
    canvas,
    module: mod,
    accessibility = "auto",
    clipboard = true,
    ime = true,
    overlayContainer = null,
    document: doc = globalThis.document,
    window: win = globalThis.window,
  } = options;

  if (!doc || !canvas || !mod) {
    return {
      isAccessibilityEnabled: () => false,
      enableAccessibility() {},
      sync() {},
      dispose() {},
    };
  }

  let disposed = false;
  let a11yEnabled = accessibility === "always";
  let syncingFromNative = false;
  let composing = false;
  let imeActive = false;
  let lastFocusedId = null;
  let lastStatusAnnouncement = "";
  let lastCopyShortcutRev = -1;
  let rafId = 0;

  /** @type {Map<string, { el: HTMLElement, specKey: string, node: object }>} */
  const mirrored = new Map();

  // Mount overlay container as a sibling of canvas (never reparents canvas).
  const hostParent = overlayContainer ?? canvas.parentElement ?? doc.body;
  const rootEl = doc.createElement("div");
  rootEl.setAttribute("data-aero-a11y-host", "true");
  rootEl.style.position = "absolute";
  rootEl.style.pointerEvents = "none";
  rootEl.style.overflow = "hidden";
  rootEl.style.opacity = "0.0001";
  rootEl.style.zIndex = "1";

  const treeEl = doc.createElement("div");
  treeEl.setAttribute("data-aero-a11y-tree", "true");
  rootEl.appendChild(treeEl);

  const liveRegionEl = doc.createElement("div");
  liveRegionEl.setAttribute("role", "status");
  liveRegionEl.setAttribute("aria-live", "polite");
  liveRegionEl.setAttribute("aria-atomic", "true");
  liveRegionEl.setAttribute("data-aero-a11y-live", "true");
  applyOverlayBoxStyle(liveRegionEl, 0, 0, 1, 1);
  rootEl.appendChild(liveRegionEl);

  let activatorEl = null;
  if (accessibility === "auto") {
    activatorEl = doc.createElement("button");
    activatorEl.type = "button";
    activatorEl.setAttribute("aria-label", "Enable accessibility");
    activatorEl.textContent = "Enable accessibility";
    applyOverlayBoxStyle(activatorEl, 0, 0, 1, 1);
    const onActivateA11y = () => enableAccessibility();
    activatorEl.addEventListener("focus", onActivateA11y);
    activatorEl.addEventListener("click", onActivateA11y);
    rootEl.appendChild(activatorEl);
  }

  // Lightweight IME / mobile virtual keyboard proxy (used when ARIA mirror isn't active).
  let imeEl = null;
  if (ime) {
    imeEl = doc.createElement("textarea");
    imeEl.setAttribute("data-aero-ime-proxy", "true");
    imeEl.setAttribute("autocomplete", "off");
    imeEl.setAttribute("autocorrect", "off");
    imeEl.setAttribute("autocapitalize", "off");
    imeEl.setAttribute("spellcheck", "false");
    imeEl.setAttribute("aria-hidden", "true");
    imeEl.tabIndex = -1;
    applyOverlayBoxStyle(imeEl, 0, 0, 1, 1);
    rootEl.appendChild(imeEl);
  }

  function syncOverlayBounds() {
    const left = typeof canvas.offsetLeft === "number" ? canvas.offsetLeft : 0;
    const top = typeof canvas.offsetTop === "number" ? canvas.offsetTop : 0;
    const width = canvas.clientWidth || canvas.width || 0;
    const height = canvas.clientHeight || canvas.height || 0;
    rootEl.style.left = `${left}px`;
    rootEl.style.top = `${top}px`;
    rootEl.style.width = `${width}px`;
    rootEl.style.height = `${height}px`;
  }

  if (hostParent && typeof hostParent.appendChild === "function") {
    hostParent.appendChild(rootEl);
    syncOverlayBounds();
  }

  function dispatchAction(nodeId, action, value = 0) {
    if (disposed || typeof mod._aero_web_host_a11y_action !== "function") return -3;
    const parsed = parseNodeId(nodeId);
    if (!parsed) return -1;
    return mod._aero_web_host_a11y_action(
      parsed.arenaLo,
      parsed.arenaHi,
      parsed.index,
      parsed.gen,
      action,
      value
    );
  }

  function dispatchText(text, pasted) {
    if (disposed || typeof mod._aero_web_host_text_input !== "function") return -3;
    return callWithUtf8(mod, text, (ptr, len) => mod._aero_web_host_text_input(ptr, len, pasted ? 1 : 0));
  }

  function dispatchEditing(text, start, length) {
    if (disposed || typeof mod._aero_web_host_text_editing !== "function") return -3;
    return callWithUtf8(mod, text, (ptr, len) => mod._aero_web_host_text_editing(ptr, len, start, length));
  }

  function dispatchKeyDown(keycode, modifiers) {
    if (disposed || typeof mod._aero_web_host_key_down !== "function") return -3;
    return mod._aero_web_host_key_down(keycode, modifiers);
  }

  function setNativeClipboard(text) {
    if (disposed || typeof mod._aero_web_host_clipboard_set !== "function") return -3;
    return callWithUtf8(mod, text, (ptr, len) => mod._aero_web_host_clipboard_set(ptr, len));
  }

  function getNativeClipboard() {
    if (disposed || typeof mod._aero_web_host_clipboard_get !== "function") return "";
    const ptr = mod._aero_web_host_clipboard_get();
    return ptr ? mod.UTF8ToString(ptr) : "";
  }

  function getClipboardRevision() {
    if (disposed || typeof mod._aero_web_host_clipboard_revision !== "function") return 0;
    return mod._aero_web_host_clipboard_revision() >>> 0;
  }

  function isHostFocused() {
    const active = doc.activeElement;
    if (!active) return false;
    if (active === canvas || active === imeEl) return true;
    return typeof rootEl.contains === "function" ? rootEl.contains(active) : false;
  }

  // Wire IME proxy events.
  if (imeEl) {
    imeEl.addEventListener("compositionstart", () => {
      composing = true;
    });
    imeEl.addEventListener("compositionupdate", (e) => {
      composing = true;
      const text = typeof e.data === "string" ? e.data : imeEl.value || "";
      dispatchEditing(text, 0, text.length);
    });
    imeEl.addEventListener("compositionend", (e) => {
      composing = false;
      dispatchEditing("", 0, 0);
      const text = typeof e.data === "string" ? e.data : imeEl.value || "";
      imeEl.value = "";
      if (text.length > 0) dispatchText(text, false);
    });
    imeEl.addEventListener("input", () => {
      if (composing) return;
      const text = imeEl.value || "";
      imeEl.value = "";
      if (text.length > 0) dispatchText(text, false);
    });
    imeEl.addEventListener("keydown", (e) => {
      if (composing) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const lower = typeof e.key === "string" ? e.key.toLowerCase() : "";
        if (lower === "v" || lower === "c" || lower === "x") {
          // Let browser copy/cut/paste handlers run.
          e.stopPropagation();
          return;
        }
      }
      const aeroKey = mapDomKeyToAero(e.key);
      if (aeroKey) {
        const mods = mapDomModifiersToAero(e);
        const isNavOrControl =
          aeroKey === AERO_KEY.BACKSPACE ||
          aeroKey === AERO_KEY.DELETE ||
          aeroKey === AERO_KEY.RETURN ||
          aeroKey === AERO_KEY.TAB ||
          aeroKey === AERO_KEY.ESCAPE ||
          aeroKey === AERO_KEY.HOME ||
          aeroKey === AERO_KEY.END ||
          aeroKey === AERO_KEY.LEFT ||
          aeroKey === AERO_KEY.RIGHT ||
          aeroKey === AERO_KEY.UP ||
          aeroKey === AERO_KEY.DOWN ||
          (mods & AERO_KMOD.CTRL) !== 0;
        if (isNavOrControl) {
          e.preventDefault();
          e.stopPropagation();
          dispatchKeyDown(aeroKey, mods);
        }
      }
    });
  }

  // Wire user-gesture browser clipboard bridge (zero background clipboard reads).
  const onWindowKeyDownCapture = (e) => {
    if (disposed || !clipboard || !isHostFocused()) return;
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const lower = typeof e.key === "string" ? e.key.toLowerCase() : "";
    if (lower === "v") {
      // Stop SDL from consuming Ctrl+V with a stale session clipboard before the
      // browser fires the synchronous user-gesture `paste` event with OS clipboard data.
      if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
      return;
    }
    if (lower === "c" || lower === "x") {
      lastCopyShortcutRev = getClipboardRevision();
    }
  };

  const onCopy = (e) => {
    if (disposed || !clipboard || !isHostFocused() || !e.clipboardData) return;
    const currentRev = getClipboardRevision();
    if (lastCopyShortcutRev === -1 || currentRev === lastCopyShortcutRev) {
      dispatchKeyDown(AERO_KEY.C, AERO_KMOD.CTRL);
    }
    lastCopyShortcutRev = -1;
    const text = getNativeClipboard();
    if (text.length > 0) {
      e.clipboardData.setData("text/plain", text);
      e.preventDefault();
    }
  };

  const onCut = (e) => {
    if (disposed || !clipboard || !isHostFocused() || !e.clipboardData) return;
    const currentRev = getClipboardRevision();
    if (lastCopyShortcutRev === -1 || currentRev === lastCopyShortcutRev) {
      dispatchKeyDown(AERO_KEY.X, AERO_KMOD.CTRL);
    }
    lastCopyShortcutRev = -1;
    const text = getNativeClipboard();
    if (text.length > 0) {
      e.clipboardData.setData("text/plain", text);
      e.preventDefault();
    }
  };

  const onPaste = (e) => {
    if (disposed || !clipboard || !isHostFocused() || !e.clipboardData) return;
    const text = e.clipboardData.getData("text/plain");
    if (typeof text === "string" && text.length > 0) {
      e.preventDefault();
      setNativeClipboard(text);
      dispatchText(text, true);
    }
  };

  if (clipboard && win && typeof win.addEventListener === "function") {
    win.addEventListener("keydown", onWindowKeyDownCapture, true);
  }
  if (clipboard && doc && typeof doc.addEventListener === "function") {
    doc.addEventListener("copy", onCopy);
    doc.addEventListener("cut", onCut);
    doc.addEventListener("paste", onPaste);
  }

  function wireMirroredElement(el, nodeId) {
    el.addEventListener("focus", () => {
      if (syncingFromNative || disposed) return;
      dispatchAction(nodeId, A11Y_ACTION.FOCUS, 0);
    });
    el.addEventListener("click", (e) => {
      if (syncingFromNative || disposed) return;
      const entry = mirrored.get(nodeId);
      if (!entry) return;
      const n = entry.node;
      if (n.role === "checkbox" || n.role === "radio" || n.role === "switch") {
        if ((n.actions & (1 << A11Y_ACTION.TOGGLE)) !== 0) {
          dispatchAction(nodeId, A11Y_ACTION.TOGGLE, 0);
        } else if ((n.actions & (1 << A11Y_ACTION.ACTIVATE)) !== 0) {
          dispatchAction(nodeId, A11Y_ACTION.ACTIVATE, 0);
        }
        e.preventDefault();
      } else if (
        n.role === "button" ||
        n.role === "link" ||
        n.role === "menuitem" ||
        n.role === "tab" ||
        (n.actions & (1 << A11Y_ACTION.ACTIVATE)) !== 0
      ) {
        dispatchAction(nodeId, A11Y_ACTION.ACTIVATE, 0);
        e.preventDefault();
      }
    });
    el.addEventListener("input", () => {
      if (syncingFromNative || disposed) return;
      const entry = mirrored.get(nodeId);
      if (!entry) return;
      const n = entry.node;
      if (n.role === "slider") {
        const num = Number(el.value);
        if (Number.isFinite(num)) dispatchAction(nodeId, A11Y_ACTION.SET_VALUE, num);
        return;
      }
      if (n.role === "textbox" && !composing) {
        const prev = typeof n.text === "string" ? n.text : "";
        const next = typeof el.value === "string" ? el.value : "";
        if (next.startsWith(prev) && next.length > prev.length) {
          dispatchText(next.slice(prev.length), false);
        } else if (prev.startsWith(next) && next.length === prev.length - 1) {
          dispatchKeyDown(AERO_KEY.BACKSPACE, AERO_KMOD.NONE);
        } else if (next !== prev) {
          dispatchKeyDown(AERO_KEY.A, AERO_KMOD.CTRL);
          if (next.length > 0) {
            dispatchText(next, false);
          } else {
            dispatchKeyDown(AERO_KEY.BACKSPACE, AERO_KMOD.NONE);
          }
        }
        n.text = next;
      }
    });
    el.addEventListener("compositionstart", () => {
      composing = true;
    });
    el.addEventListener("compositionupdate", (e) => {
      composing = true;
      const text = typeof e.data === "string" ? e.data : "";
      dispatchEditing(text, 0, text.length);
    });
    el.addEventListener("compositionend", (e) => {
      composing = false;
      dispatchEditing("", 0, 0);
      const text = typeof e.data === "string" ? e.data : "";
      if (text.length > 0) dispatchText(text, false);
    });
    el.addEventListener("keydown", (e) => {
      if (syncingFromNative || disposed || composing) return;
      const entry = mirrored.get(nodeId);
      if (!entry) return;
      const n = entry.node;
      if (n.role === "slider") {
        if (e.key === "ArrowUp" || e.key === "ArrowRight") {
          e.preventDefault();
          dispatchAction(nodeId, A11Y_ACTION.INCREMENT, 0);
        } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
          e.preventDefault();
          dispatchAction(nodeId, A11Y_ACTION.DECREMENT, 0);
        }
      }
    });
  }

  function updateMirroredElement(el, node) {
    const states = node.states | 0;
    const disabled = (states & A11Y_STATE.DISABLED) !== 0;
    const focusable = (states & A11Y_STATE.FOCUSABLE) !== 0;
    const checked = (states & A11Y_STATE.CHECKED) !== 0;
    const indeterminate = (states & A11Y_STATE.INDETERMINATE) !== 0;
    const selected = (states & A11Y_STATE.SELECTED) !== 0;
    const expanded = (states & A11Y_STATE.EXPANDED) !== 0;
    const readonly = (states & A11Y_STATE.READONLY) !== 0;
    const modal = (states & A11Y_STATE.MODAL) !== 0;
    const invalid = (states & A11Y_STATE.INVALID) !== 0;

    const rect = Array.isArray(node.rect) ? node.rect : [0, 0, 1, 1];
    applyOverlayBoxStyle(el, rect[0] || 0, rect[1] || 0, rect[2] || 1, rect[3] || 1);

    setOrRemoveAttr(el, "aria-label", node.name || null);
    setOrRemoveAttr(el, "aria-description", node.desc || null);
    setOrRemoveAttr(el, "aria-disabled", disabled ? "true" : null);
    setOrRemoveAttr(el, "aria-invalid", invalid ? "true" : null);

    if (node.role === "dialog") {
      setOrRemoveAttr(el, "aria-modal", modal ? "true" : "false");
    }
    if (node.role === "checkbox" || node.role === "radio") {
      el.checked = checked;
      el.disabled = disabled;
      if (node.role === "checkbox") el.indeterminate = indeterminate;
      setOrRemoveAttr(el, "aria-checked", indeterminate ? "mixed" : checked ? "true" : "false");
    } else if (node.role === "switch") {
      el.disabled = disabled;
      setOrRemoveAttr(el, "aria-checked", checked ? "true" : "false");
    } else if (node.role === "button") {
      el.disabled = disabled;
      if (node.name) el.textContent = node.name;
    } else if (node.role === "slider") {
      el.disabled = disabled;
      if (typeof node.min === "number") el.min = String(node.min);
      if (typeof node.max === "number") el.max = String(node.max);
      if (typeof node.step === "number") el.step = String(node.step);
      if (typeof node.num === "number") el.value = String(node.num);
      setOrRemoveAttr(el, "aria-valuemin", typeof node.min === "number" ? node.min : null);
      setOrRemoveAttr(el, "aria-valuemax", typeof node.max === "number" ? node.max : null);
      setOrRemoveAttr(el, "aria-valuenow", typeof node.num === "number" ? node.num : null);
      setOrRemoveAttr(el, "aria-valuetext", node.val || null);
    } else if (node.role === "progressbar") {
      setOrRemoveAttr(el, "aria-valuemin", typeof node.min === "number" ? node.min : null);
      setOrRemoveAttr(el, "aria-valuemax", typeof node.max === "number" ? node.max : null);
      setOrRemoveAttr(el, "aria-valuenow", typeof node.num === "number" ? node.num : null);
      setOrRemoveAttr(el, "aria-valuetext", node.val || null);
    } else if (node.role === "textbox") {
      el.disabled = disabled;
      el.readOnly = readonly;
      setOrRemoveAttr(el, "aria-readonly", readonly ? "true" : null);
      if (typeof node.text === "string" && !composing && el.value !== node.text) {
        el.value = node.text;
      }
      if (
        typeof node.selStart === "number" &&
        typeof node.selEnd === "number" &&
        typeof el.setSelectionRange === "function" &&
        doc.activeElement === el
      ) {
        try {
          el.setSelectionRange(node.selStart, node.selEnd);
        } catch {}
      }
    } else if (node.role === "text" || node.role === "status" || node.role === "link") {
      const label = node.name || node.text || node.val || "";
      if (el.textContent !== label) el.textContent = label;
    }

    if (
      node.role === "tab" ||
      node.role === "listitem" ||
      node.role === "treeitem" ||
      node.role === "row" ||
      node.role === "cell"
    ) {
      setOrRemoveAttr(el, "aria-selected", selected ? "true" : "false");
    }
    if (node.role === "combobox" || node.role === "treeitem" || node.role === "button") {
      if (expanded || node.role === "combobox") {
        setOrRemoveAttr(el, "aria-expanded", expanded ? "true" : "false");
      } else {
        el.removeAttribute("aria-expanded");
      }
    }

    if (focusable && !disabled) {
      el.tabIndex = 0;
    } else if (node.role === "button" || node.role === "checkbox" || node.role === "radio" || node.role === "slider" || node.role === "textbox") {
      el.tabIndex = disabled ? -1 : 0;
    } else {
      el.removeAttribute("tabindex");
    }
  }

  function applySnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return;
    syncOverlayBounds();

    const input = snapshot.input || {};
    const nodes = Array.isArray(snapshot.nodes) ? snapshot.nodes : [];

    // 1. Update IME proxy when ARIA mirror is not active.
    if (imeEl && !a11yEnabled) {
      const wants = Boolean(input.wantsTextInput);
      const rect = Array.isArray(input.imeRect) ? input.imeRect : [0, 0, 1, 1];
      applyOverlayBoxStyle(imeEl, rect[0] || 0, rect[1] || 0, Math.max(1, rect[2] || 1), Math.max(1, rect[3] || 18));
      if (wants && !imeActive) {
        imeActive = true;
        if (typeof imeEl.focus === "function") {
          imeEl.focus({ preventScroll: true });
        }
      } else if (!wants && imeActive) {
        imeActive = false;
        composing = false;
        imeEl.value = "";
        if (doc.activeElement === imeEl && typeof imeEl.blur === "function") {
          imeEl.blur();
        }
      }
    }

    if (!a11yEnabled) return;

    // 2. Reconcile ARIA DOM nodes by stable AeroDataNode id.
    const seen = new Set();
    let focusedNodeId = null;
    let activeModalId = null;
    let statusText = "";

    syncingFromNative = true;
    try {
      for (const node of nodes) {
        if (!node || typeof node.id !== "string") continue;
        seen.add(node.id);
        if ((node.states & A11Y_STATE.FOCUSED) !== 0) focusedNodeId = node.id;
        if (node.role === "dialog" && (node.states & A11Y_STATE.MODAL) !== 0) activeModalId = node.id;
        if (node.role === "status") {
          const msg = node.name || node.text || node.val || "";
          if (msg) statusText = msg;
        }

        const spec = elementSpecForNode(node);
        const specKey = `${spec.tag}:${spec.type || ""}:${spec.role || ""}`;
        let entry = mirrored.get(node.id);
        if (!entry || entry.specKey !== specKey) {
          if (entry && entry.el.parentNode) {
            entry.el.parentNode.removeChild(entry.el);
          }
          const el = doc.createElement(spec.tag);
          if (spec.type) el.type = spec.type;
          if (spec.role) el.setAttribute("role", spec.role);
          el.setAttribute("data-aero-node", node.id);
          wireMirroredElement(el, node.id);
          entry = { el, specKey, node };
          mirrored.set(node.id, entry);
        } else {
          entry.node = node;
        }
        updateMirroredElement(entry.el, node);
      }

      // Remove retired nodes.
      for (const [id, entry] of mirrored) {
        if (!seen.has(id)) {
          if (entry.el.parentNode) entry.el.parentNode.removeChild(entry.el);
          mirrored.delete(id);
        }
      }

      // Build parent-child hierarchy (skip nesting inside void elements like <input>/<hr>).
      const isVoidTag = (tag) => tag === "input" || tag === "hr" || tag === "textarea";
      for (const node of nodes) {
        const entry = mirrored.get(node.id);
        if (!entry) continue;
        let targetParent = treeEl;
        if (node.parent && mirrored.has(node.parent)) {
          const parentEntry = mirrored.get(node.parent);
          const parentTag = parentEntry.specKey.split(":")[0];
          if (!isVoidTag(parentTag)) targetParent = parentEntry.el;
        }
        if (entry.el.parentNode !== targetParent) {
          targetParent.appendChild(entry.el);
        }
      }

      // Modal trapping: mark sibling subtrees outside the modal dialog branch inert & aria-hidden.
      const modalAncestors = new Set();
      if (activeModalId) {
        let cur = activeModalId;
        let guard = 0;
        while (cur && guard++ < 64) {
          modalAncestors.add(cur);
          const e = mirrored.get(cur);
          cur = e && e.node ? e.node.parent : null;
        }
      }
      for (const [id, entry] of mirrored) {
        const inModalBranch = !activeModalId || modalAncestors.has(id) || isDescendantOf(mirrored, id, activeModalId);
        const parentIsRootOrModalAncestor =
          entry.el.parentNode === treeEl || (entry.node.parent && modalAncestors.has(entry.node.parent));
        if (!inModalBranch && parentIsRootOrModalAncestor) {
          entry.el.setAttribute("aria-hidden", "true");
          entry.el.inert = true;
        } else {
          entry.el.removeAttribute("aria-hidden");
          entry.el.inert = false;
        }
      }

      // Live region announcement for status/toast updates.
      if (statusText && statusText !== lastStatusAnnouncement) {
        lastStatusAnnouncement = statusText;
        liveRegionEl.textContent = statusText;
      }

      // Sync focus from native -> DOM when native focus moves.
      if (focusedNodeId && focusedNodeId !== lastFocusedId) {
        lastFocusedId = focusedNodeId;
        const target = mirrored.get(focusedNodeId);
        if (target && doc.activeElement !== target.el && typeof target.el.focus === "function") {
          target.el.focus({ preventScroll: true });
        }
      } else if (!focusedNodeId) {
        lastFocusedId = null;
      }
    } finally {
      syncingFromNative = false;
    }
  }

  function isDescendantOf(map, id, ancestorId) {
    let cur = id;
    let guard = 0;
    while (cur && guard++ < 64) {
      if (cur === ancestorId) return true;
      const e = map.get(cur);
      cur = e && e.node ? e.node.parent : null;
    }
    return false;
  }

  function sync(force = false) {
    if (disposed || typeof mod._aero_web_host_a11y_poll !== "function") return;
    const ptr = mod._aero_web_host_a11y_poll(force ? 1 : 0);
    if (!ptr) return;
    const json = mod.UTF8ToString(ptr);
    if (!json) return;
    let parsed;
    try {
      parsed = JSON.parse(json);
    } catch {
      return;
    }
    applySnapshot(parsed);
  }

  function enableAccessibility() {
    if (disposed || a11yEnabled) return;
    a11yEnabled = true;
    if (activatorEl && activatorEl.parentNode) {
      activatorEl.parentNode.removeChild(activatorEl);
      activatorEl = null;
    }
    sync(true);
  }

  function scheduleLoop() {
    if (disposed) return;
    sync(false);
    if (win && typeof win.requestAnimationFrame === "function") {
      rafId = win.requestAnimationFrame(scheduleLoop);
    }
  }

  if (a11yEnabled) {
    sync(true);
  }
  if (win && typeof win.requestAnimationFrame === "function") {
    rafId = win.requestAnimationFrame(scheduleLoop);
  }

  return {
    isAccessibilityEnabled: () => a11yEnabled,
    enableAccessibility,
    sync,
    applySnapshot,
    elements: () => ({ rootEl, treeEl, liveRegionEl, imeEl, activatorEl, mirrored }),
    dispose() {
      if (disposed) return;
      disposed = true;
      if (rafId && win && typeof win.cancelAnimationFrame === "function") {
        win.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (clipboard && win && typeof win.removeEventListener === "function") {
        win.removeEventListener("keydown", onWindowKeyDownCapture, true);
      }
      if (clipboard && doc && typeof doc.removeEventListener === "function") {
        doc.removeEventListener("copy", onCopy);
        doc.removeEventListener("cut", onCut);
        doc.removeEventListener("paste", onPaste);
      }
      mirrored.clear();
      if (rootEl.parentNode) rootEl.parentNode.removeChild(rootEl);
    },
  };
}
