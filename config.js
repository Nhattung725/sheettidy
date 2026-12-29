/**
 * SheetTidy runtime configuration.
 * When deploying frontend on GitHub Pages (https://), set API_BASE to your
 * HTTPS Oracle Cloud backend URL (e.g. "https://api.sheettidy.duckdns.org").
 * Leave empty ("") for pure offline / local-only mode.
 *
 * IMPORTANT: Never put an http:// URL here when GitHub Pages runs on https://
 * (browsers block Mixed Content requests). See /exp_b0/server/DEPLOY_ORACLE_HTTPS.md.
 */
window.SHEETTIDY_CONFIG = {
  API_BASE: "https://sheettidy-api.nhattung725.workers.dev",
};
