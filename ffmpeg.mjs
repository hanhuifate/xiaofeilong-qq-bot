import fs from 'node:fs';
import path from 'node:path';


export function bundledFfmpeg() {
  const dirs = ['D:/tools/Python 3.11.9/Lib/site-packages/imageio_ffmpeg/binaries'];
  const found = [];
  for (const dir of dirs) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (/^ffmpeg.*\.exe$/i.test(name)) found.push(path.join(dir, name));
      }
    } catch {                          }
  }
  return found;
}


export function pathFfmpeg() {
  return (process.env.PATH || '').split(path.delimiter)
    .map(dir => dir && path.join(dir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'))
    .filter(Boolean);
}


export async function probeFfmpeg({ candidates = [], exec, probeFile, timeoutMs = 8000 } = {}) {
  if (!probeFile) throw Error('FFMPEG_PROBE_NO_PATH');
  const list = [...new Set(candidates.filter(Boolean))];
  if (!list.length) throw Error('FFMPEG_UNAVAILABLE');
  fs.mkdirSync(path.dirname(probeFile), { recursive: true });
  for (const candidate of list) {
    try {
      if (!fs.existsSync(candidate)) continue;
      fs.rmSync(probeFile, { force: true });
      await exec(candidate, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
        '-i', 'color=c=black:s=64x64:d=0.1', '-frames:v', '1', '-y', probeFile],
      { timeout: timeoutMs, windowsHide: true });
      if (fs.existsSync(probeFile) && fs.statSync(probeFile).size > 0) {
        fs.rmSync(probeFile, { force: true });
        return candidate;
      }
    } catch {                              }
  }
  throw Error('FFMPEG_UNAVAILABLE');
}
