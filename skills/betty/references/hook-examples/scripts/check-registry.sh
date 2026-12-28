# Paste below `set -eu` in an npm, pnpm or Rush install script to stop within
# about ten seconds when the npm registry does not answer, for example because of
# a proxy or a firewall. It asks with npm, so it uses the same .npmrc and proxy
# settings as npm. Rush keeps its registry in common/config/rush/.npmrc: set
# PROBE_REGISTRY to that address. The time limit of npm does not cover connecting,
# which can take minutes when a firewall drops the packets, so Node.js, which npm
# needs anyway, stops npm after PROBE_SECONDS.
PROBE_REGISTRY=
PROBE_PACKAGE=npm # any package that the registry has
PROBE_SECONDS=10
if ! node -e '
  const [seconds, ...args] = process.argv.slice(1);
  const { error, status } = require("child_process").spawnSync("npm", args, {
    stdio: ["ignore", "ignore", "inherit"], timeout: seconds * 1000, killSignal: "SIGKILL"
  });
  if (error) console.error(error.code === "ETIMEDOUT" ? "npm did not finish within " + seconds + " seconds." : error.message);
  process.exitCode = status === 0 ? 0 : 1;
' -- "$PROBE_SECONDS" view "$PROBE_PACKAGE" version --fetch-retries=0 --fetch-timeout=5000 ${PROBE_REGISTRY:+--registry "$PROBE_REGISTRY"}; then
  echo "The npm registry did not answer; check the network, the proxy and .npmrc, then retry this Hook." >&2
  exit 1
fi
