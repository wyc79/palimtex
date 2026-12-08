/**
 * DevTools protocol calls, shared by the runner (VS Code's main process over its Node inspector,
 * for `--covered`) and the in-host scenario kit (webview and workbench pages, and input sent to
 * VS Code's window as a person's mouse and keyboard would).
 */

/**
 * Send `calls` ({ method, params }) to the DevTools target at `webSocketUrl` one after another,
 * each after the previous one answered, and return their results in order.
 */
export function callInTarget(webSocketUrl, calls) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(webSocketUrl);
    const results = [];
    const timer = setTimeout(
      () => {
        socket.close();
        reject(new Error('DevTools did not answer'));
      },
      5000 + 200 * calls.length,
    );
    const sendNext = () => {
      const call = calls[results.length];
      socket.send(JSON.stringify({ id: results.length + 1, ...call }));
    };
    socket.addEventListener('open', sendNext);
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== results.length + 1) return;
      if (message.error) {
        clearTimeout(timer);
        socket.close();
        reject(new Error(message.error.message));
        return;
      }
      results.push(message.result);
      if (results.length < calls.length) {
        sendNext();
        return;
      }
      clearTimeout(timer);
      socket.close();
      resolve(results);
    });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('DevTools connection failed'));
    });
  });
}

/**
 * Evaluate `expression` in the DevTools target at `webSocketUrl` and return its value.
 * `commandLineApi` makes the console's helpers available, e.g. `require` in a Node process.
 */
export async function evaluateInTarget(webSocketUrl, expression, { commandLineApi = false } = {}) {
  const params = {
    expression,
    returnByValue: true,
    awaitPromise: true,
    includeCommandLineAPI: commandLineApi,
  };
  const [result] = await callInTarget(webSocketUrl, [{ method: 'Runtime.evaluate', params }]);
  const thrown = result.exceptionDetails;
  if (thrown) throw new Error(thrown.exception?.description ?? 'exception');
  return result.result.value;
}
