/**
 * The browser entry: reads the browser once (the route, the stored run form,
 * style settings and rail state), mounts the App on #root, and provides
 * platform Layers only: the BrowserHost. The App provides its own domain
 * Layers.
 */
import "@codecaine-ai/agent-kernel-viewer-ui/styles";
import "./styles.css";
import { BrowserHost } from "@effect/ui/html";
import { Effect, Layer } from "effect";
import { App } from "./App";
import { loadDetailsCollapsed, loadDetailsWidth, loadSidebarCollapsed } from "./components/app/_lib/railState";
import { initialForm } from "./components/app/_lib/runSettings";
import { loadGrainSettings } from "./lib/styleSettings";
import { routeFromUrl } from "./routing";

// A lazy page's chunk failed to load, such as after a rebuild replaced it. The
// browser keeps the failure, so only a reload recovers. One reload a minute at
// most: a chunk that still fails then shows the page's failure line.
const RELOADED_KEY = "decomp-orchestrator:preload-reload";
window.addEventListener("vite:preloadError", () => {
  try {
    const last = Number(window.sessionStorage.getItem(RELOADED_KEY));
    if (Date.now() - last < 60_000) return;
    window.sessionStorage.setItem(RELOADED_KEY, String(Date.now()));
  } catch {
    return; // Storage is blocked: no guard against a loop, so no reload.
  }
  window.location.reload();
});

const props = {
  initialRoute: routeFromUrl(),
  ...(document.querySelector('meta[name="engine-journal"]') ? {
    journalRange: new URLSearchParams(location.search).get("range") ?? "all",
  } : {}),
  initialForm: initialForm(),
  initialGrainSettings: loadGrainSettings(),
  initialSidebarCollapsed: loadSidebarCollapsed(),
  initialDetailsCollapsed: loadDetailsCollapsed(),
  initialDetailsWidth: loadDetailsWidth(),
};

// index.html holds #root.
Layer.launch(BrowserHost.mount(App, props, document.getElementById("root")!)).pipe(Effect.runFork);
