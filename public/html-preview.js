// Only the embedding app can supply a document. The sandboxed child has
// an opaque origin, even when its scripts run.
window.addEventListener("message", (event) => {
  if (event.source !== window.parent || event.origin !== location.origin || typeof event.data !== "string") return;
  document.querySelector("iframe").srcdoc = event.data;
});
