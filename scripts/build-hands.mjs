// Build the standalone Windows helper, without depending on the Roamies checkout.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

if (process.platform === "win32") {
  const cwd = fileURLToPath(new URL("../native/roamies-hands/", import.meta.url));
  const result = spawnSync("cargo", ["build", "--locked", "--release", "--target-dir", "target"], {
    cwd, stdio: "inherit", windowsHide: true,
  });
  if (result.error?.code === "ENOENT" && process.argv.includes("--optional")) {
    if (!existsSync(new URL("../native/roamies-hands/target/release/roamies-hands.exe", import.meta.url))) {
      console.warn("Rust is unavailable. MYRAA will use its original desktop tools. Install Rust and run npm run build:hands to enable Roamies Hands.");
    }
  } else {
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
}
