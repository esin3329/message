import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Playwright's own browser download is not required: any Chromium-family browser already on the
// machine works. Order: E2E_BROWSER_PATH, the Chrome for Testing that the workspace's puppeteer
// (Lighthouse) already downloaded, then a system Chrome/Edge.
function puppeteerChrome(): string[] {
  const cache =
    process.env.PUPPETEER_CACHE_DIR ?? join(homedir(), ".cache", "puppeteer");
  const chromeRoot = join(cache, "chrome");
  if (!existsSync(chromeRoot)) return [];
  const executable =
    process.platform === "win32"
      ? ["chrome-win64", "chrome.exe"]
      : process.platform === "darwin"
        ? [
            "chrome-mac-x64",
            "Google Chrome for Testing.app",
            "Contents",
            "MacOS",
            "Google Chrome for Testing",
          ]
        : ["chrome-linux64", "chrome"];
  return readdirSync(chromeRoot)
    .sort()
    .reverse()
    .map((version) => join(chromeRoot, version, ...executable));
}

function systemBrowsers(): string[] {
  if (process.platform === "win32") {
    const roots = [
      process.env["ProgramFiles"],
      process.env["ProgramFiles(x86)"],
      process.env.LOCALAPPDATA,
    ].filter((root): root is string => Boolean(root));
    return roots.flatMap((root) => [
      join(root, "Google", "Chrome", "Application", "chrome.exe"),
      join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
    ]);
  }
  if (process.platform === "darwin")
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
  ];
}

export function resolveBrowserPath(): string {
  const configured = process.env.E2E_BROWSER_PATH;
  if (configured) {
    if (!existsSync(configured))
      throw new Error(`E2E_BROWSER_PATH does not exist: ${configured}`);
    return configured;
  }
  const found = [...puppeteerChrome(), ...systemBrowsers()].find((candidate) =>
    existsSync(candidate),
  );
  if (!found)
    throw new Error(
      "No Chromium-based browser found for the E2E run. Set E2E_BROWSER_PATH to a Chrome/Chromium/Edge executable " +
        "(for example the Chrome for Testing that puppeteer downloads to ~/.cache/puppeteer).",
    );
  return found;
}
