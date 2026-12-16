import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildBrowserLaunchCommand } from "../src/cli.ts";

describe("cli browser launch security", () => {
  it("builds argument arrays without shell invocation for each platform", () => {
    const url = "https://auth.akeyless.io/oidc/provider/acc-1/oauth2/auth?client_id=c-1&state=abc";

    const mac = buildBrowserLaunchCommand(url, "darwin");
    assert.equal(mac.command, "open");
    assert.deepEqual(mac.args, [url]);

    const linux = buildBrowserLaunchCommand(url, "linux");
    assert.equal(linux.command, "xdg-open");
    assert.deepEqual(linux.args, [url]);

    const win = buildBrowserLaunchCommand(url, "win32");
    assert.equal(win.command, "rundll32.exe");
    assert.deepEqual(win.args, ["url.dll,FileProtocolHandler", url]);
  });

  it("rejects non-HTTPS schemes and embedded credentials before launching", () => {
    for (const bad of [
      "http://auth.akeyless.io/oauth2/auth",
      "file:///Applications/Calculator.app",
      "javascript:alert(1)",
      "https://user:pass@auth.akeyless.io/oauth2/auth",
      "not a url",
    ]) {
      assert.throws(() => buildBrowserLaunchCommand(bad, "darwin"));
    }
  });

  it("keeps shell metacharacters inert as a single argv element", () => {
    const malicious = "https://auth.akeyless.io/$(touch%20/tmp/pwned)?a=1";
    const launch = buildBrowserLaunchCommand(malicious, "darwin");
    assert.equal(launch.command, "open");
    assert.equal(launch.args.length, 1);
    assert.equal(launch.args[0], malicious);
  });
});
