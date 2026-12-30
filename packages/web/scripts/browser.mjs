import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WEB_DIR = path.resolve(SCRIPT_DIR, '..');

function findFallbackChromiumExecutable() {
  const cacheDir = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  if (!fs.existsSync(cacheDir)) return undefined;
  const candidates = fs
    .readdirSync(cacheDir)
    .filter((d) => d.startsWith('chromium-'))
    .sort()
    .reverse();
  for (const dir of candidates) {
    const possible = [
      path.join(cacheDir, dir, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      path.join(cacheDir, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      path.join(cacheDir, dir, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    ];
    for (const p of possible) {
      if (fs.existsSync(p)) return p;
    }
  }
  return undefined;
}

export async function launchChromium() {
  // Headless and silent: browser checks must never open a window or make a sound.
  const options = { headless: true, args: ['--mute-audio', '--disable-audio-output'] };
  if (process.env.VELLUM_CHROMIUM_PATH) {
    return chromium.launch({ ...options, executablePath: process.env.VELLUM_CHROMIUM_PATH });
  }
  try {
    return await chromium.launch(options);
  } catch (error) {
    const executablePath = findFallbackChromiumExecutable();
    if (!executablePath) throw error;
    return chromium.launch({ ...options, executablePath });
  }
}

// Only the freshly seeded, loopback in-memory server is used for writes.
export async function withLocalServer(run) {
  if (!fs.existsSync(path.join(WEB_DIR, 'dist/index.html'))) {
    throw new Error('Build @vellum/web before running the live browser checks.');
  }
  const server = spawn(process.execPath, ['infra/local-dev.mjs'], {
    cwd: path.resolve(WEB_DIR, '../..'),
    env: { ...process.env, VELLUM_LOCAL_DEV: '1', HOST: '127.0.0.1', PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = new Promise((resolve) => server.once('close', resolve));
  let timer;
  try {
    const url = await new Promise((resolve, reject) => {
      let output = '';
      timer = setTimeout(() => reject(new Error('Live server startup timed out')), 15000);
      server.once('error', reject);
      server.once('exit', (code) => reject(new Error(`Live server exited (${code}). Build core and mcp-server first.`)));
      server.stdout.on('data', (chunk) => {
        output += chunk;
        const match = output.match(/Vellum local server listening at (http:\/\/127\.0\.0\.1:\d+)\s/);
        if (match) resolve(match[1]);
      });
    });
    clearTimeout(timer);
    console.log('Live in-memory server', url);
    return await run(url);
  } finally {
    clearTimeout(timer);
    server.kill('SIGTERM');
    await closed;
  }
}

// Both the screenshot walk and the interactive suite enforce the same rendered rules.
export async function assertViewerLayout(page, label, reduced = false) {
  const issues = await page.evaluate(async (checkMotion) => {
    await document.fonts.ready;
    // Measure the settled layout, without waiting for decorative infinite loops.
    await Promise.allSettled(document.getAnimations()
      .filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime))
      .map((animation) => animation.finished));
    const found = [];
    const px = parseFloat;
    for (const el of document.querySelectorAll('*')) {
      const name = el.id || el.getAttribute('class') || el.tagName;
      if (el instanceof HTMLElement && el.clientWidth && el.scrollWidth > el.clientWidth + 1 &&
          !el.matches('input, textarea')) {
        found.push(`${name} overflows by ${el.scrollWidth - el.clientWidth}px`);
      }
      for (const pseudo of [null, '::before', '::after']) {
        const s = getComputedStyle(el, pseudo);
        if (pseudo && (s.content === 'none' || s.content === 'normal')) continue;
        const target = name + (pseudo || '');
        if (checkMotion && (s.animationName !== 'none' || s.transitionDuration !== '0s')) {
          found.push(`${target} still moves: ${s.animationName}, ${s.transitionDuration}`);
        }
        const uniform = ['Top', 'Right', 'Bottom'].every((side) =>
          s['border' + side] === s.borderLeft);
        if (px(s.borderLeftWidth) >= 2 && !uniform && s.borderLeftColor !== 'rgba(0, 0, 0, 0)') {
          found.push(`${target} left border: ${s.borderLeft}`);
        }
        if (pseudo && s.display !== 'none' && px(s.left) <= 1 && px(s.width) >= 2 &&
            px(s.width) < el.clientWidth / 2 && px(s.height) > px(s.width) * 2 &&
            (s.backgroundColor !== 'rgba(0, 0, 0, 0)' || s.backgroundImage !== 'none')) {
          found.push(`${target} left pseudo-bar: ${s.width} × ${s.height}`);
        }
        for (const shadow of s.boxShadow.split(/,(?![^()]*\))/)) {
          if (!shadow.includes('inset')) continue;
          const [x, y, blur] = (shadow.match(/-?[\d.]+px/g) || []).map(px);
          if (x >= 2 && !y && !blur) found.push(`${target} left inset: ${shadow}`);
        }
      }
    }
    if (document.documentElement.scrollWidth > innerWidth) found.push('page overflow');
    const legend = document.querySelector('.graph-legend')?.getBoundingClientRect();
    const controls = document.querySelector('.graph-controls')?.getBoundingClientRect();
    if (legend && controls && legend.right > controls.left && legend.bottom > controls.top) {
      found.push('graph legend overlaps controls');
    }
    return found;
  }, reduced);
  if (issues.length) throw new Error(`${label}: ${issues.join(', ')}`);
}

export async function withPreviewServer(run) {
  const { preview } = await import('vite');
  const server = await preview({
    root: WEB_DIR,
    preview: { host: '127.0.0.1', port: Number(process.env.VELLUM_PREVIEW_PORT || 4178), strictPort: true },
  });
  try {
    return await run(server.resolvedUrls.local[0].replace(/\/$/, ''));
  } finally {
    await server.close();
  }
}

function fixture(name, mimeType) {
  return { name, mimeType, buffer: fs.readFileSync(path.join(WEB_DIR, 'src/data/files', name)) };
}

export const scan = fixture('berth-wiring-scan.png', 'image/png');
export const spec = fixture('glass-pier-berth-spec.pdf', 'application/pdf');

export async function dropFile(page, file, checkDrag = false) {
  const dataTransfer = await page.evaluateHandle(({ name, mimeType, bytes }) => {
    const transfer = new DataTransfer();
    const content = Uint8Array.from(atob(bytes), (char) => char.charCodeAt(0));
    transfer.items.add(new File([content], name, { type: mimeType }));
    return transfer;
  }, { name: file.name, mimeType: file.mimeType, bytes: file.buffer.toString('base64') });
  try {
    const zone = page.locator('.file-drop');
    await zone.dispatchEvent('dragover', { dataTransfer });
    await page.locator('.file-drop.is-dragging').waitFor();
    if (checkDrag) await assertViewerLayout(page, 'highlighted dropzone');
    await zone.dispatchEvent('drop', { dataTransfer });
    await page.locator('.selected-file').getByText(file.name, { exact: true }).waitFor();
  } finally {
    await dataTransfer.dispose();
  }
}
