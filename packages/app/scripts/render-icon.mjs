/**
 * Render resources/icon.svg to resources/icon.png (1024 px, transparent corners) with the app's
 * own Electron, so no image tool is needed: `npx electron scripts/render-icon.mjs` in
 * packages/app. electron-builder makes the macOS .icns and the Windows .ico from the PNG.
 */
import console from 'node:console';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { URL, fileURLToPath } from 'node:url';
import { BrowserWindow, app } from 'electron';

const resources = fileURLToPath(new URL('../resources', import.meta.url));

app.dock?.hide();
// A hidden window never paints; an offscreen one hands each frame to `paint`.
app.disableHardwareAcceleration();
void app.whenReady().then(() => {
  const svg = fs.readFileSync(path.join(resources, 'icon.svg'), 'utf8');
  const window = new BrowserWindow({
    width: 1024,
    height: 1024,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    useContentSize: true,
    webPreferences: { offscreen: true },
  });
  const timer = setTimeout(() => {
    console.error('render-icon: no frame painted within 20 s');
    app.exit(1);
  }, 20_000);
  let latest;
  window.webContents.on('paint', (_event, _dirty, image) => {
    latest = image;
  });
  window.webContents.on('did-finish-load', () => {
    window.webContents.invalidate();
    // The first frames come before the SVG is drawn: take the latest one a moment later.
    setTimeout(() => {
      if (!latest) return;
      const size = latest.getSize();
      const png = latest.resize({ width: 1024, height: 1024 }).toPNG();
      fs.writeFileSync(path.join(resources, 'icon.png'), png);
      console.log(`icon.png: ${png.length} bytes from a ${size.width}x${size.height} frame`);
      clearTimeout(timer);
      app.quit();
    }, 1000);
  });
  const html = `<html><body style="margin:0;background:transparent">${svg}</body></html>`;
  void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
});
