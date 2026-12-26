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

// Inspect declarations even when the final semicolon is omitted. Restrict left
// detailing to hairlines. Chromium also checks computed values and pseudo styles.
function accentStripes(css: string): string[] {
  const found: string[] = [];
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const [, selector, block] of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const declarations = block.split(';').map((line) => {
      const colon = line.indexOf(':');
      return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()];
    });
    for (const [prop, value] of declarations) {
      if (/^border-(left|inline-start)(-width|-color)?$/.test(prop)) {
        const hairline = /^(?:0|none|1px(?:\s+solid\s+(?:var\(--hair(?:-strong)?\)|transparent))?)$/i;
        if (!hairline.test(value)) found.push(`${selector.trim()} ${prop}: ${value}`);
      }
      if (prop === 'border-width') {
        const [top, right, bottom, left = right] = value.split(/\s+/);
        if (parseFloat(left) >= 2 && [top, right, bottom ?? top].some((v) => v !== left)) {
          found.push(`${selector.trim()} border-width: ${value}`);
        }
      }
      if (prop === 'box-shadow' || prop.startsWith('--')) {
        for (const shadow of value.split(/,(?![^()]*\))/)) {
          if (!/\binset\b/i.test(shadow)) continue;
          const [x, y, blur = 0] = shadow.trim().split(/\s+/)
            .filter((part) => /^-?(?:[\d.]+px|0)$/.test(part))
            .map(parseFloat);
          if (x >= 2 && y === 0 && blur === 0) found.push(`${selector.trim()} inset: ${shadow}`);
        }
      }
    }

    if (!/::?(before|after)\b/i.test(selector)) continue;
    const styles = Object.fromEntries(declarations);
    const width = styles.width ?? styles['inline-size'];
    const left = styles.left ?? styles['inset-inline-start'] ?? styles['inset-inline'] ?? styles.inset;
    const painted = styles.background || styles['background-color'] || styles['background-image'];
    if (left && painted && width && !/^(?:0|1px|100%|auto)$/.test(width)) {
      found.push(`${selector.trim()} left pseudo-bar: ${width}`);
    }
  }
  return found;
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
      const rel = path.relative(SRC_DIR, file);
      violations.push(...accentStripes(content).map((issue) => `${rel}: ${issue}`));
    }

    expect(violations).toEqual([]);
  });

  it.each([
    '.nav { border-left: 2px solid red }',
    '.row { border-inline-start: 10px solid var(--gold); }',
    '.row { border-inline-start-width: 3px }',
    '.nav { BORDER-LEFT: 2px solid red }',
    '.card { border-width: 0 0 0 2px }',
    '.card { border-width: 1px 1px 1px 3px; }',
    '.panel { box-shadow: inset 12px 0 0 var(--gold) }',
    '.panel { box-shadow: inset 2px 0 0 var(--ink) }',
    ':root { --rail: inset 3px 0 0 var(--gold) }',
    '.item::before { left: 0; width: 4px; background-image: linear-gradient(red,blue) }',
    '.item::before { content: ""; left: 0; width: 2px; height: 100%; background: red }',
    '.item::after { inset-inline-start: 0; inline-size: 4px; background-color: blue; }',
  ])('detects forbidden stripe in %s', (css) => {
    expect(accentStripes(css)).not.toEqual([]);
  });

  it('ignores comments, hairlines, uniform borders and vertical shadows', () => {
    expect(accentStripes(`
      /* .old { border-left: 5px solid red } */
      .row { border-inline-start: 1px solid var(--hair); border-width: 2px; box-shadow: inset 0 3px 0 red }
    `)).toEqual([]);
  });

  it('includes prefers-reduced-motion: reduce motion suppression', () => {
    const allCss = cssFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    expect(allCss).toMatch(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/);
  });

  it('sets animation and transition to none for reduced motion', () => {
    const css = fs.readFileSync(path.join(SRC_DIR, 'styles', 'tokens.css'), 'utf8');
    const reduced = css.split('@media (prefers-reduced-motion: reduce)')[1];
    expect(reduced).toContain('animation: none !important');
    expect(reduced).toContain('transition: none !important');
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
