// The fake host's inbox: every message Document View sends also lands here, for the
// scenarios to answer late, out of order, or not at all (D9).
window.__hostInbox = [];
const kitApi = window.acquireVsCodeApi;
window.acquireVsCodeApi = () => {
  const api = kitApi();
  return {
    ...api,
    postMessage: (m) => {
      api.postMessage(m);
      window.__hostInbox.push(m);
    },
  };
};
