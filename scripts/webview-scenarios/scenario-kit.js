/**
 * Shared helpers for webview scenario pages. Each page calls `scenario(name, fn)` for every
 * case, then `finish()`; the runner reads window.__results. The webview's acquireVsCodeApi is
 * replaced by a recorder (window.__posted); its saved state is window.__vscodeState (a page
 * sets it before the bundle loads to start the view as VS Code would after a reload).
 */
window.__posted = [];
window.__results = [];
window.acquireVsCodeApi = () => ({
  postMessage: (m) => window.__posted.push(m),
  getState: () => window.__vscodeState,
  setState: (state) => {
    window.__vscodeState = state;
  },
});
const queue = [];
window.scenario = (name, fn) => queue.push({ name, fn });
window.wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
window.posted = (type) => window.__posted.filter((m) => m.type === type);
window.clearPosted = () => {
  window.__posted.length = 0;
};
window.button = (root, text) =>
  [...root.querySelectorAll('button')].find((b) => b.textContent === text || b.title === text);
window.check = (condition, detail) => {
  if (!condition) throw new Error(detail);
};
window.finish = async () => {
  for (const { name, fn } of queue) {
    try {
      await fn();
      window.__results.push({ name, pass: true });
    } catch (error) {
      window.__results.push({
        name,
        pass: false,
        detail: String((error && error.message) || error),
      });
    }
  }
  window.__done = true;
};
