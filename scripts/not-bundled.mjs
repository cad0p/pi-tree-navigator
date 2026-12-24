// Stands in the archive's bundle for packages its code never reaches: every
// provider's SDK (@earendil-works/pi-ai/compat, only pi's own compaction calls
// it), pi's HTTP client (undici) and its Windows shell (cross-spawn).
export default function notBundled() {
  throw new Error("pi-tree-navigator's archive does not carry this package");
}
export {
  notBundled as Client,
  notBundled as completeSimple,
  notBundled as EnvHttpProxyAgent,
  notBundled as install,
  notBundled as Pool,
  notBundled as setGlobalDispatcher,
};
