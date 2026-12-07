// The "current request" of a test: only its Cookie header matters to the server code. Each
// `inRequest` call is a request of its own, so two personas acting at the same moment
// (`Promise.all`) each send their own cookie.
import { AsyncLocalStorage } from "node:async_hooks";

const requestCookie = new AsyncLocalStorage<string | null>();

/** Runs `fn` as a request that sends this Cookie header (`null`: none). */
export function inRequest<T>(cookie: string | null, fn: () => Promise<T>): Promise<T> {
  return requestCookie.run(cookie, fn);
}

export function requestHeaders(): Headers {
  const cookie = requestCookie.getStore();
  return new Headers(cookie ? { cookie } : {});
}
