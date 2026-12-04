import { describe, expect, it } from "vite-plus/test";
import { harnessAuthReturnUrl } from "./harnessAuthReturnUrl.ts";

describe("provider auth return destinations", () => {
  it.each(["xcodeapp", "xcodeapp-dev"])(
    "returns to %s Welcome and the selected settings instance",
    (scheme) => {
      expect(harnessAuthReturnUrl(`${scheme}://app/welcome?code=secret#agents:machine-id`)).toBe(
        `${scheme}://app/welcome#agents:machine-id`,
      );
      expect(
        harnessAuthReturnUrl(`${scheme}://app/settings/harnesses?instanceId=work&code=secret`),
      ).toBe(`${scheme}://app/settings/harnesses?instanceId=work`);
    },
  );
  it.each([
    "xcodeapp://attacker/welcome",
    "xcodeapp://app/welcome/../evil",
    "https://attacker.example/welcome",
    "https://app.xcode.codes/welcome",
  ])("rejects %s", (url) => expect(harnessAuthReturnUrl(url)).toBeUndefined());
});
