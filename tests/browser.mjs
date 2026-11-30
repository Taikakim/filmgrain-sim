// Which browser engine an e2e file runs on: E2E_BROWSER=firefox|webkit
// (default chromium). Test code only.
import { chromium, firefox, webkit } from "@playwright/test";

export const BROWSER_NAME = process.env.E2E_BROWSER ?? "chromium";
export const launchBrowser = () => ({ chromium, firefox, webkit })[BROWSER_NAME].launch();
