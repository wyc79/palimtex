/**
 * One DevTools protocol call, shared by the runner (VS Code's main process over its Node
 * inspector, for `--covered`) and the in-host scenario kit (webview and workbench pages).
 */

/**
 * Evaluate `expression` in the DevTools target at `webSocketUrl` and return its value.
 * `commandLineApi` makes the console's helpers available, e.g. `require` in a Node process.
 */
export function evaluateInTarget(webSocketUrl, expression, { commandLineApi = false } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(webSocketUrl);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('DevTools did not answer'));
    }, 5000);
    socket.addEventListener('open', () => {
      const params = {
        expression,
        returnByValue: true,
        awaitPromise: true,
        includeCommandLineAPI: commandLineApi,
      };
      socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params }));
    });
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== 1) return;
      clearTimeout(timer);
      socket.close();
      const thrown = message.result?.exceptionDetails;
      if (message.error || thrown) {
        reject(new Error(message.error?.message ?? thrown.exception?.description ?? 'exception'));
      } else {
        resolve(message.result.result.value);
      }
    });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('DevTools connection failed'));
    });
  });
}
