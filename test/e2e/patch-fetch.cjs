// Preloaded with --require next to patch-telegram.cjs for runs with DRY_RUN off: Pinata uploads go to the local fake
// (FAKE_PINATA_URL), and every other request that would leave this machine is refused. A live-mode run can then only
// reach the forked chain and the fakes, never a real service.
const realFetch = globalThis.fetch;

globalThis.fetch = function (input, init) {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const url = new URL(href);
  if (url.hostname === "uploads.pinata.cloud") return realFetch(process.env.FAKE_PINATA_URL, init);
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return realFetch(input, init);
  return Promise.reject(new Error(`e2e: refused a request to ${url.hostname}`));
};
