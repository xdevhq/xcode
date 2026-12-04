import { connectXcode, XcodePluginError } from "@xcode/plugin-sdk/ui";

void connectXcode().then((client) => {
  const output = document.getElementById("output");
  document.getElementById("ping")?.addEventListener("click", async () => {
    try {
      const result = await client.call("ping", { message: "hello" });
      if (output !== null) output.textContent = JSON.stringify(result);
    } catch (error) {
      if (output !== null) {
        output.textContent =
          error instanceof XcodePluginError ? (error.reason ?? error.message) : String(error);
      }
    }
  });
});
