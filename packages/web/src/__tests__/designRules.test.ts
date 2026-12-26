import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walkFiles(dir: string, ext: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, ext));
    } else if (entry.name.endsWith(ext)) {
      out.push(full);
    }
  }
  return out;
}

describe('Vellum Human Viewer CSS & Security Design-Rule Guards', () => {
  const cssFiles = walkFiles(SRC_DIR, '.css');

  it('finds stylesheet files under packages/web/src', () => {
    expect(cssFiles.length).toBeGreaterThanOrEqual(4);
  });

  it('HARD VISUAL RULE: ZERO thick colored left-border accent stripes in any CSS file', () => {
    const violations: string[] = [];

    for (const file of cssFiles) {
      const content = fs.readFileSync(file, 'utf8');
      const stripped = content.replace(/\/\*[\s\S]*?\*\//g, '');
      const rel = path.relative(SRC_DIR, file);

      // Disallow border-left / border-inline-start with >= 2px width or any accent color
      const borderLeftRegex =
        /\b(border-left|border-inline-start)(?:-(width|color))?\s*:\s*([^;{}]+);/gi;
      let match: RegExpExecArray | null;
      while ((match = borderLeftRegex.exec(stripped)) !== null) {
        const prop = match[1].toLowerCase();
        const value = match[3].trim();
        const pxMatch = value.match(/(\d+(?:\.\d+)?)\s*px/i);
        const px = pxMatch ? Number(pxMatch[1]) : 0;
        const isHairlineOnly = px <= 1 && (value.includes('--hair') || value.includes('transparent') || value === '0' || value === 'none');
        if (!isHairlineOnly) {
          violations.push(`${rel}: forbidden ${prop} declaration "${match[0]}"`);
        }
      }

      // Disallow inset left box-shadow stripes (e.g. inset 3px 0 0 ...)
      const insetLeftStripe = /box-shadow\s*:[^;{}]*inset\s+[2-9]\d*px\s+0(?:\s+0)?/gi;
      while ((match = insetLeftStripe.exec(stripped)) !== null) {
        violations.push(`${rel}: forbidden inset left stripe "${match[0]}"`);
      }
    }

    expect(violations).toEqual([]);
  });

  it('includes prefers-reduced-motion: reduce motion suppression', () => {
    const allCss = cssFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    expect(allCss).toMatch(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/);
  });

  it('preserves exact Vellum warm-vellum light and night-study dark tokens', () => {
    const tokensCss = fs.readFileSync(path.join(SRC_DIR, 'styles', 'tokens.css'), 'utf8');
    // Light default tokens
    expect(tokensCss).toContain('--vellum: #f4efe3');
    expect(tokensCss).toContain('--linen: #fbf7ec');
    expect(tokensCss).toContain('--parchment: #ece4d2');
    expect(tokensCss).toContain('--viridian: #2f6b5b');
    expect(tokensCss).toContain('--sprout: #3e9e82');
    expect(tokensCss).toContain('--deep: #1e3557');
    expect(tokensCss).toContain('--slate: #3a6e88');
    expect(tokensCss).toContain('--gold: #c9a35a');
    expect(tokensCss).toContain('--ember: #c8743c');
    expect(tokensCss).toContain('--oxide: #a8432a');
    // Night-study dark theme tokens
    expect(tokensCss).toContain(":root[data-theme='dark']");
    expect(tokensCss).toContain('--vellum: #15242e');
    expect(tokensCss).toContain('--linen: #1e3340');
    expect(tokensCss).toContain('--ink: #ece4d2');
    expect(tokensCss).toContain('--slate: #5e93b4');
    expect(tokensCss).toContain('--sprout: #5bc09c');
  });

  it('contains zero hardcoded raw secrets or JWT/bearer tokens in source files', () => {
    const tsFiles = [...walkFiles(SRC_DIR, '.ts'), ...walkFiles(SRC_DIR, '.tsx')].filter(
      (f) => !f.includes('__tests__'),
    );
    const forbidden = [
      /Bearer\s+[A-Za-z0-9._-]{16,}/,
      /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
      /vellum_tok_[A-Za-z0-9]{12,}/,
      /sk-[A-Za-z0-9]{20,}/,
    ];
    const hits: string[] = [];
    for (const file of tsFiles) {
      const text = fs.readFileSync(file, 'utf8');
      for (const re of forbidden) {
        if (re.test(text)) {
          hits.push(`${path.relative(SRC_DIR, file)} matched ${re}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it('enforces confidence-bar block rendering, palette focus-visible rings, accessible ember contrast, and proper pluralization', () => {
    const componentsCss = fs.readFileSync(path.join(SRC_DIR, 'styles', 'components.css'), 'utf8');
    const viewsCss = fs.readFileSync(path.join(SRC_DIR, 'styles', 'views.css'), 'utf8');
    const tokensCss = fs.readFileSync(path.join(SRC_DIR, 'styles', 'tokens.css'), 'utf8');

    expect(componentsCss).toMatch(/\.confidence-meter__fill[\s\S]*?display:\s*block;/);
    expect(viewsCss).toMatch(/\.palette-input:focus-visible\s*\{[\s\S]*?outline:\s*2px solid/);
    expect(tokensCss).toContain('--ember-fill: #96491b');
    expect(tokensCss).toContain('--ember-ink: #863f14');

    // Ensure "Entitys" typo does not exist in SearchView or CommandPalette
    const searchView = fs.readFileSync(path.join(SRC_DIR, 'views', 'SearchView.tsx'), 'utf8');
    const palette = fs.readFileSync(path.join(SRC_DIR, 'components', 'CommandPalette.tsx'), 'utf8');
    expect(searchView).toContain("'Entities'");
    expect(palette).toContain("'Entities'");
    expect(searchView).toContain('.toFixed(1)}ms');
    expect(palette).toContain('.toFixed(1)}ms');
  });
});
