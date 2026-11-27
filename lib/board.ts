/**
 * pi-design — browser documents.
 *
 * Composes the two browser assets that ship with the package:
 *   lib/board.html    the board shell (parent frame)
 *   lib/overlay.js    the annotation overlay (variant frames)
 *
 * The overlay receives the source of `selectorFor` from the core, so the DOM
 * path written into a mark is the exact function the tests cover. Everything
 * is read once and cached: these are static assets, not per-request templates.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { selectorFor, type Variant } from "./core.ts";

const assetUrl = (name: string): URL => new URL(`./${name}`, import.meta.url);

function assetText(name: string): string {
  return readFileSync(fileURLToPath(assetUrl(name)), "utf8");
}

/** JSON that is safe to drop inside a <script> block. */
export function safeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

/** The overlay with the shared selector implementation baked in. */
export function overlayScript(): string {
  const source = assetText("overlay.js");
  const marker = "/*__PI_DESIGN_SELECTOR__*/ null";
  if (!source.includes(marker)) {
    throw new Error("pi-design: overlay is missing the selector injection marker");
  }
  return source.replace(marker, `(${selectorFor.toString()})`);
}

export interface VariantDocument {
  id: string;
  title: string;
  /** Absolute or root-relative URL the iframe loads. */
  src: string;
}

export interface BoardDocument {
  title: string;
  session: string;
  key: string;
  round: number;
  variants: VariantDocument[];
}

/** Board shell. `src` values are server routes, never filesystem paths. */
export function renderBoardHtml(board: BoardDocument): string {
  const template = assetText("board.html");
  const variants = board.variants.map((variant) => ({
    id: variant.id,
    title: variant.title,
    src: variant.src,
  }));
  return template
    .replaceAll("{{TITLE}}", escapeHtml(board.title))
    .replaceAll("{{SESSION}}", board.session)
    .replaceAll("{{KEY}}", board.key)
    .replaceAll("{{ROUND}}", String(board.round))
    .replaceAll("{{VARIANTS}}", safeJson(variants));
}

/**
 * Rewrites relative asset URLs through the server's asset route, so a variant
 * that references `./logo.svg` or `img/x.png` still loads from its own folder
 * without exposing the filesystem. Absolute URLs (`/public/x.png`) are left
 * alone: those belong to the project, not to the board.
 */
export function injectBase(html: string, baseHref: string): string {
  if (/<base\s/i.test(html)) return html;
  const tag = `<base href="${baseHref}">`;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head([^>]*)>/i, `<head$1>${tag}`);
  return `${tag}${html}`;
}

/**
 * Injects the overlay into a variant document. The board is served from the
 * same origin, so the overlay only needs postMessage to reach its parent; the
 * artifact's own scripts keep working untouched.
 */
export function injectOverlay(html: string, overlay = overlayScript()): string {
  const tag = `<script data-pi-design-overlay>${overlay}</script>`;
  if (/<\/body\s*>/i.test(html)) return html.replace(/<\/body\s*>/i, `${tag}\n</body>`);
  return `${html}\n${tag}`;
}

/** Public URLs the board iframes use. */
export function variantRoutes(variants: Variant[], key: string): VariantDocument[] {
  return variants.map((variant) => ({
    id: variant.id,
    title: variant.title,
    src: `/v/${variant.id}?k=${encodeURIComponent(key)}`,
  }));
}
