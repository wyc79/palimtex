/**
 * The environment a window's extension host starts with. Files on a drive that does not answer
 * each hold one of the threads that read and write, of which there are four unless it is said.
 */
export const hostEnvironment = (shellEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...shellEnv,
  UV_THREADPOOL_SIZE: '16',
});
