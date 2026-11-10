/*
 * No exports. Execute agent `wb` launcher tests with the build command's isolated toolchain environment.
 */
import { launcherSidecar } from "./build-launcher.mjs";
import { readGoOption, runSidecarGo } from "./native-sidecar-build.mjs";

await runSidecarGo(launcherSidecar, ["test", "-mod=readonly", "-count=1", "./..."], readGoOption());
