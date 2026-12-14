// Runs in the browser before the app becomes interactive (Next.js instrumentation-client).
// Errors that nothing caught are reported to the Worker's logs (src/lib/client-errors.ts).
import { reportClientError } from "@/lib/client-errors";

window.addEventListener("error", (event) => {
  // A failed <img> or <script> also fires "error", without an Error: those are not code errors.
  if (!event.error && !event.message) return;
  reportClientError("error", event.error ?? event.message, { source: event.filename || undefined, line: event.lineno || undefined });
});

window.addEventListener("unhandledrejection", (event) => {
  reportClientError("unhandledrejection", event.reason);
});
