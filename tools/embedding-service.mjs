import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { embeddingToken } from '../embedding-client.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pidFile = path.join(root, 'data', 'embedding-service.json');
const logDir = path.join(root, 'logs');
const port = Number(process.env.DFL_EMBEDDING_PORT) || 9882;

export function embeddingPaths() {
  const configured = process.env.DFL_EMBEDDING_PYTHON || "./runtime/optional/DafeilongVoice/venvs/qwen/Scripts/python.exe";


  const windowless = path.join(path.dirname(configured), 'pythonw.exe');
  const python = fs.existsSync(windowless) ? windowless : configured;
  return {
    python,
    model: process.env.DFL_EMBEDDING_MODEL || "./runtime/optional/DafeilongVoice/models/Qwen3-Embedding-0.6B",
    tokenFile: path.join(root, 'data', 'embedding-token.txt'),
    pidFile, logDir, port
  };
}
export function embeddingListening(timeout = 1500) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => { socket.destroy(); resolve(true); });
    socket.on('error', () => resolve(false));
    socket.setTimeout(timeout, () => { socket.destroy(); resolve(false); });
  });
}
export function embeddingRunning() {
  try {
    const info = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    process.kill(Number(info.pid), 0);
    return info;
  } catch { return null; }
}

export async function startEmbeddingService({ quiet = false } = {}) {
  if (await embeddingListening()) return { started: false, listening: true, pid: embeddingRunning()?.pid || null };
  const { python, model, tokenFile } = embeddingPaths();
  if (!fs.existsSync(python)) throw new Error('Embedding Python is missing: ' + python);
  if (!fs.existsSync(path.join(model, 'model.safetensors'))) throw new Error('Embedding model is not installed.');
  embeddingToken(tokenFile);
  fs.mkdirSync(logDir, { recursive: true });
  const out = fs.openSync(path.join(logDir, 'embedding-service.log'), 'a');
  const err = fs.openSync(path.join(logDir, 'embedding-service-error.log'), 'a');
  const child = spawn(python, [path.join(root, 'embedding-worker.py'), '--model', model,
    '--token-file', tokenFile, '--port', String(port), '--device', 'auto'], {
    cwd: root, detached: true, windowsHide: true, stdio: ['ignore', out, err],
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', HF_HUB_OFFLINE: '1',


      FOR_DISABLE_CONSOLE_CTRL_HANDLER: '1',
      HF_HOME: process.env.HF_HOME || "./runtime/optional/DafeilongVoice/hf-cache" }
  });
  child.unref();
  fs.writeFileSync(pidFile, JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString(), port }, null, 2));
  if (!quiet) console.log('Embedding worker started. PID: ' + child.pid);
  return { started: true, listening: false, pid: child.pid };
}
export async function stopEmbeddingService({ quiet = false } = {}) {
  const info = embeddingRunning();
  if (!info) { fs.rmSync(pidFile, { force: true }); return { stopped: false }; }
  try { process.kill(Number(info.pid)); } catch {                    }
  fs.rmSync(pidFile, { force: true });
  if (!quiet) console.log('Embedding worker stopped.');
  return { stopped: true, pid: info.pid };
}
export async function embeddingStatus() {
  const info = embeddingRunning();
  return { running: !!info, listening: await embeddingListening(), pid: info?.pid || null, port };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const action = process.argv[2] || 'start';
  try {
    if (action === 'stop') await stopEmbeddingService();
    else if (action === 'status') console.log(JSON.stringify(await embeddingStatus(), null, 1));
    else await startEmbeddingService();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
