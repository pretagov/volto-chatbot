// The only code that runs in the host page, so it stays dependency-free and
// small. It owns the iframe and its geometry; everything about how the chat
// behaves travels in the iframe URL.
//
// Two ways to use it:
//
//   Host-driven (data-auto="false") - nothing appears until the page asks:
//     <script src=".../embed/loader.js" data-auto="false"
//             data-onyx="https://onyx.example" data-persona="12"
//             data-assistant-name="B&NES"></script>
//
//     <button onclick="PretagovChat.open()">Ask a question</button>
//
//   Each trigger may configure its own chat. Anything the widget accepts can
//   travel in the call, and a list goes as an array - a data- attribute cannot
//   carry one, because duplicate attributes are illegal HTML and the parser
//   keeps only the first. A differently configured trigger gets a new panel.
//     <button onclick="PretagovChat.open({
//       persona: '13',
//       chatTitle: 'Report a problem',
//       starterPrompts: ['A pothole', 'A street light']
//     })">Report a problem</button>
//
//   Pass a target to place the panel in the page rather than floating over it;
//   the host's own stylesheet then sizes and positions that element.
//     <button onclick="PretagovChat.open({target: document.querySelector('#chat')})">
//
//   Self-contained - the loader supplies its own floating bubble:
//     <script src=".../embed/loader.js"
//             data-onyx="https://onyx.example" data-persona="12"></script>

export const WIDGET_ORIGIN_ATTR = "data-pretagov-chat";

const LAUNCHER = { width: 72, height: 72 };
const PANEL = { width: 400, height: 640 };
// The second column the widget asks for when a message's sources are opened.
// The sidebar puts them beside the answer rather than over it, which needs room
// the one-column panel does not have.
const SOURCES_COLUMN = 320;
const EDGE = 20;
// Below this the panel takes the whole width. A floating card inset by 20px a
// side wastes scarce width on a phone and reads as a mistake rather than a
// choice.
const FULL_SCREEN_BELOW = 480;
// On a phone the panel rises from the bottom and leaves the top of the page in
// view, so it reads as a popup over the page rather than a new page.
const PHONE_HEIGHT = 0.9;
const PHONE_SHADOW = "0 -8px 32px rgba(0, 0, 0, 0.25)";

function applySize(frame, size) {
  frame.style.width = `${size.width}px`;
  frame.style.height = `${size.height}px`;
}

// The panel was a fixed 400x640, which is wider than a phone: on a 375px screen
// it hung 45px off the left edge and clipped the conversation.
function fitPanel(frame, position, extra = 0) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  if (vw <= FULL_SCREEN_BELOW) {
    frame.style.position = "fixed";
    frame.style.inset = "";
    frame.style.left = "0px";
    frame.style.right = "0px";
    frame.style.top = "";
    frame.style.bottom = "0px";
    frame.style.boxShadow = PHONE_SHADOW;
    applySize(frame, { width: vw, height: Math.round(vh * PHONE_HEIGHT) });
    return;
  }

  // Never larger than the space available, so a short or narrow window still
  // gets a whole panel rather than a cropped one.
  frame.style.inset = "";
  frame.style.boxShadow = "";
  applyPosition(frame, position);
  applySize(frame, {
    width: Math.min(PANEL.width + extra, vw - EDGE * 2),
    height: Math.min(PANEL.height, vh - EDGE * 2),
  });
}

function applyPosition(frame, position) {
  frame.style.position = "fixed";
  frame.style.bottom = `${EDGE}px`;
  if (position === "left") {
    frame.style.left = `${EDGE}px`;
    frame.style.right = "";
  } else {
    frame.style.right = `${EDGE}px`;
    frame.style.left = "";
  }
}

// Sidebar: full height against one edge, rather than a floating card.
function applySidebar(frame, position, extra = 0) {
  frame.style.position = "fixed";
  frame.style.top = "0";
  frame.style.bottom = "0";
  frame.style.height = "100%";
  frame.style.width = `${Math.min(PANEL.width + extra, window.innerWidth)}px`;
  if (position === "left") {
    frame.style.left = "0";
    frame.style.right = "";
  } else {
    frame.style.right = "0";
    frame.style.left = "";
  }
}

// Attributes the loader consumes itself rather than passing on to the widget.
const LOADER_ONLY = new Set(["position", "auto", "layout"]);

// data-chat-title becomes chatTitle, so the snippet reads like HTML and the
// widget still sees its contract's names.
function camelCase(name) {
  return name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
}

function paramsFrom(script) {
  const params = new URLSearchParams();
  for (const { name, value } of script.attributes) {
    if (!name.startsWith("data-")) continue;
    const key = name.slice("data-".length);
    if (LOADER_ONLY.has(key)) continue;
    params.append(camelCase(key), value);
  }
  return params;
}

// Everything the demo needs travels in the iframe URL: which Onyx, which
// persona, and how the panel should look. No lookup, no registry, no server.
//
// Resolved against the loader's own directory rather than the origin root,
// because it is served from a subdirectory of an existing site rather than from
// a host of its own.
export function buildWidgetUrl(script, overrides = {}) {
  const params = paramsFrom(script);
  for (const [key, value] of Object.entries(overrides)) {
    if (value == null) continue;
    // A list reaches the widget as repeated parameters, which is the shape
    // readEmbedConfig reads with getAll. It cannot come from a data- attribute:
    // duplicate attributes are illegal HTML and the parser keeps only the first.
    if (Array.isArray(value)) {
      params.delete(key);
      for (const item of value) params.append(key, String(item));
      continue;
    }
    params.set(key, String(value));
  }
  const here = new URL(".", new URL(script.src, window.location.href));
  return new URL(`widget.html?${params.toString()}`, here).href;
}

function frameFor(script, url, position, layout, target = null) {
  const frame = document.createElement("iframe");
  frame.setAttribute(
    WIDGET_ORIGIN_ATTR,
    script.getAttribute("data-persona") || "",
  );
  frame.setAttribute("title", "Chat");
  frame.setAttribute("allow", "clipboard-write");
  frame.src = url;
  frame.style.border = "0";
  frame.style.colorScheme = "normal";
  frame.style.zIndex = "2147483647";
  frame.style.transition = "width 120ms ease, height 120ms ease";
  if (target) return frame;
  if (layout === "sidebar") applySidebar(frame, position);
  else applyPosition(frame, position);
  return frame;
}

/**
 * Tells the widget which page the visitor is reading, so a question about "this
 * page" can be answered: the iframe cannot read the host page itself. Sent only
 * to the widget's origin, once the widget has loaded and again whenever the
 * page changes.
 */
export function sharePage(frame, widgetOrigin, intervalMs = 1000) {
  let shared = null;
  let timer = null;
  function share() {
    if (!frame.isConnected) {
      clearInterval(timer);
      return;
    }
    const page = { url: window.location.href, title: document.title };
    const key = `${page.url}\n${page.title}`;
    if (key === shared || !frame.contentWindow) return;
    shared = key;
    frame.contentWindow.postMessage({ type: "chat:page", ...page }, widgetOrigin);
  }
  frame.addEventListener("load", () => {
    // A message sent before the widget loaded was lost.
    shared = null;
    share();
  });
  // A single-page site moves with pushState, which fires no event, so the
  // loader looks for a change.
  timer = setInterval(share, intervalMs);
}

/**
 * Builds the control surface a host page drives from its own buttons or links.
 *
 * The iframe is created on the first open rather than at page load, so a page
 * that nobody clicks never loads the chat at all.
 */
export function createChatApi(script) {
  const widgetOrigin = new URL(script.src, window.location.href).origin;
  const position =
    script.getAttribute("data-position") === "left" ? "left" : "right";
  const layout =
    script.getAttribute("data-layout") === "sidebar" ? "sidebar" : "panel";

  let frame = null;
  let currentUrl = null;
  let currentTarget = null;
  let open = false;

  function show(options) {
    const { target = null, ...config } = options;
    if (config.persona == null)
      config.persona = script.getAttribute("data-persona");
    // open=1 so the widget renders the panel directly. The host already has a
    // trigger; a bubble inside the iframe would be a second click.
    const url = buildWidgetUrl(script, { ...config, open: "1" });

    // A trigger that configures the chat differently is asking for a different
    // chat, so the frame is rebuilt rather than reused - otherwise the previous
    // one keeps answering. Keying on the whole url rather than on the persona
    // alone is what makes every argument count, not just that one.
    if (frame && (url !== currentUrl || target !== currentTarget)) {
      frame.remove();
      frame = null;
    }

    if (!frame) {
      currentUrl = url;
      currentTarget = target;
      frame = frameFor(script, url, position, layout, target);
      sharePage(frame, widgetOrigin);
      // A hosted panel is placed and sized by the page's own stylesheet; the
      // loader's fixed geometry would ignore the element it was put in.
      if (!target && layout !== "sidebar") fitPanel(frame, position);
      (target ?? document.body).appendChild(frame);
    }

    frame.style.display = "";
    open = true;
  }

  function hide() {
    // Hidden rather than removed: destroying it would throw away the
    // conversation, which is what a visitor would notice most.
    if (frame) frame.style.display = "none";
    open = false;
  }

  // Held so a resize, or a later open, keeps the room the sources are using.
  let extraWidth = 0;

  function resize() {
    if (!frame || currentTarget) return;
    if (layout === "sidebar") applySidebar(frame, position, extraWidth);
    else fitPanel(frame, position, extraWidth);
  }

  window.addEventListener("message", (event) => {
    // Any page can postMessage into this window, so anything not from the widget
    // origin is ignored outright.
    if (event.origin !== widgetOrigin) return;
    const type =
      event.data && typeof event.data === "object" ? event.data.type : null;
    if (type === "chat:close") hide();
    else if (type === "chat:open") resize();
    else if (type === "chat:sources-open") {
      extraWidth = SOURCES_COLUMN;
      resize();
    } else if (type === "chat:sources-close") {
      extraWidth = 0;
      resize();
    }
  });

  // Rotation and window resizes change what fits, and a panel sized for the old
  // viewport is exactly the overflow this avoids.
  window.addEventListener("resize", () => {
    if (open) resize();
  });

  return {
    open: (options = {}) => show(options),
    close: hide,
    toggle: (options = {}) => (open ? hide() : show(options)),
    isOpen: () => open,
  };
}

/**
 * The self-contained mode: the loader supplies its own floating bubble, which is
 * the widget rendered at launcher size and expanded on its own request.
 */
export function boot(script = document.currentScript) {
  if (!script) return null;

  const persona = script.getAttribute("data-persona");
  // No guessing: one chat is one persona, and without it there is nothing to
  // load.
  if (!persona) return null;

  // A site pasting the snippet twice should not get two launchers.
  const existing = document.querySelector(`iframe[${WIDGET_ORIGIN_ATTR}]`);
  if (existing) return existing;

  const widgetOrigin = new URL(script.src, window.location.href).origin;
  const position =
    script.getAttribute("data-position") === "left" ? "left" : "right";
  const layout =
    script.getAttribute("data-layout") === "sidebar" ? "sidebar" : "panel";

  const frame = frameFor(script, buildWidgetUrl(script), position, layout);
  sharePage(frame, widgetOrigin);
  applySize(frame, LAUNCHER);

  let extraWidth = 0;

  function resize() {
    if (layout === "sidebar") applySidebar(frame, position, extraWidth);
    else fitPanel(frame, position, extraWidth);
  }

  window.addEventListener("message", (event) => {
    if (event.origin !== widgetOrigin) return;
    const type =
      event.data && typeof event.data === "object" ? event.data.type : null;
    if (type === "chat:open") {
      resize();
    } else if (type === "chat:close") {
      extraWidth = 0;
      frame.style.inset = "";
      applyPosition(frame, position);
      applySize(frame, LAUNCHER);
    } else if (type === "chat:sources-open") {
      extraWidth = SOURCES_COLUMN;
      resize();
    } else if (type === "chat:sources-close") {
      extraWidth = 0;
      resize();
    }
  });

  document.body.appendChild(frame);
  return frame;
}

/**
 * Publishes the control surface as window.PretagovChat, which is how a host page
 * reaches it from its own click handlers.
 *
 * Separate from createChatApi so the global is an explicit step rather than a
 * side effect of building the API.
 */
export function install(script) {
  window.PretagovChat = createChatApi(script);
  return window.PretagovChat;
}

// Published either way, so a page can drive the chat from its own handlers even
// when the floating bubble is in use.
if (typeof document !== "undefined" && document.currentScript) {
  const script = document.currentScript;
  install(script);
  // Opt out with data-auto="false" when the page supplies its own trigger.
  if (script.getAttribute("data-auto") !== "false") boot(script);
}
