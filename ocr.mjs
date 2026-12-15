import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';


export const OCR_TIMEOUT_MS = 20000;
export const OCR_MAX_CHARS = 4000;


const CJK = '\\u2e80-\\u9fff\\u3000-\\u303f\\uff00-\\uffef';
const CJK_GAP = new RegExp(`(?<=[${CJK}])[ \\t]+(?=[${CJK}])`, 'g');
const SPACE_RUN = /[ \t]{2,}/g;


export function tidyOcrText(text = '') {


  if (typeof text !== 'string') return '';
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(CJK_GAP, '').replace(SPACE_RUN, ' ').trim())
    .filter(Boolean)
    .join('\n');
}


export const OCR_SCRIPT = `param([string]$In,[string]$Out,[string]$Lang='zh-Hans')
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name.StartsWith('IAsyncOperation') })[0]
function Await($op,$type){
  $task = $asTask.MakeGenericMethod($type).Invoke($null,@($op))
  $task.Wait(-1) | Out-Null
  $task.Result
}
[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.IRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime] | Out-Null
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new($Lang))
if(-not $engine){ $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if(-not $engine){ Write-Error 'OCR_NO_ENGINE'; exit 3 }
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($In)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$lines = @($result.Lines | ForEach-Object { (@($_.Words) | ForEach-Object { $_.Text }) -join ' ' })
$text = $lines -join [string][char]10
[System.IO.File]::WriteAllText($Out, $text, (New-Object System.Text.UTF8Encoding $false))
`;

const defaultExec = (script, args, {timeoutMs = OCR_TIMEOUT_MS} = {}) => new Promise((resolve, reject) => {
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
    {timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20}, (error, stdout, stderr) => {
      if (error) {
        error.stderr = String(stderr || '');
        reject(error);
        return;
      }
      resolve({stdout: String(stdout || ''), stderr: String(stderr || '')});
    });
});

export class Ocr {
  constructor({root = '', settings = {}} = {}) {
    this.root = root;
    this.settings = settings || {};
    this.enabled = this.settings.enabled !== false;
    this.timeoutMs = Math.max(2000, Number(this.settings.timeoutMs) || OCR_TIMEOUT_MS);
    this.maxChars = Math.max(200, Number(this.settings.maxChars) || OCR_MAX_CHARS);
    this.platform = this.settings.platform || process.platform;
    this.exec = this.settings.exec || defaultExec;
    this.scriptPath = '';
    this.probed = null;
  }

  get dir() {
    return this.root ? path.join(this.root, 'data', 'ocr') : '';
  }

  #ensureScript() {
    if (this.scriptPath && fs.existsSync(this.scriptPath)) return this.scriptPath;
    const file = path.join(this.dir, 'win-ocr.ps1');
    fs.mkdirSync(this.dir, {recursive: true});
    fs.writeFileSync(file, OCR_SCRIPT, 'utf8');
    this.scriptPath = file;
    return file;
  }

  #cacheFile(file, language) {
    const digest = createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 24);
    return path.join(this.dir, 'cache', `${digest}-${language}.txt`);
  }


  async recognize({file = '', language = 'zh-Hans', maxChars = 0, cache = true} = {}) {
    const started = Date.now();
    if (!this.enabled) return {ok: false, code: 'OCR_DISABLED'};
    if (this.platform !== 'win32') return {ok: false, code: 'OCR_NO_ENGINE'};
    const source = String(file || '');
    if (!source || !fs.existsSync(source)) return {ok: false, code: 'OCR_FILE_MISSING'};
    const limit = Math.max(200, Number(maxChars) || this.maxChars);
    try {
      if (cache) {
        const cached = this.#cacheFile(source, language);
        if (fs.existsSync(cached)) {
          const text = tidyOcrText(fs.readFileSync(cached, 'utf8')).slice(0, limit);
          if (!text) return {ok: false, code: 'OCR_EMPTY', ms: Date.now() - started, backend: 'windows'};
          return {ok: true, text, chars: text.length, cached: true, ms: Date.now() - started, backend: 'windows'};
        }
      }
      const script = this.#ensureScript();
      const out = path.join(this.dir, 'cache', `out-${process.pid}-${Date.now()}.txt`);
      fs.mkdirSync(path.dirname(out), {recursive: true});
      let raw = '';
      try {
        await this.exec(script, ['-In', path.resolve(source), '-Out', out, '-Lang', language], {timeoutMs: this.timeoutMs});
        raw = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '';
      } finally {
        try { fs.rmSync(out, {force: true}); } catch {                    }
      }
      const text = tidyOcrText(raw).slice(0, limit);
      if (!text) return {ok: false, code: 'OCR_EMPTY', ms: Date.now() - started, backend: 'windows'};
      if (cache) {
        try { fs.writeFileSync(this.#cacheFile(source, language), text, 'utf8'); } catch {                }
      }
      return {ok: true, text, chars: text.length, cached: false, ms: Date.now() - started, backend: 'windows'};
    } catch (error) {
      const stderr = String(error?.stderr || error?.message || '');
      const ms = Date.now() - started;
      if (error?.killed || error?.signal || /ETIMEDOUT|timed? ?out/i.test(stderr)) return {ok: false, code: 'OCR_TIMEOUT', ms};
      if (/OCR_NO_ENGINE|TryCreateFromLanguage/.test(stderr)) return {ok: false, code: 'OCR_NO_ENGINE', ms};
      return {ok: false, code: 'OCR_FAILED', ms, detail: stderr.split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300)};
    }
  }


  async recognizeAll(files = [], opts = {}) {
    const results = [];
    for (const file of files) results.push({file, ...(await this.recognize({...opts, file}))});
    const ok = results.filter(x => x.ok);
    return {ok: ok.length > 0, count: results.length, read: ok.length, results,
      text: ok.map(x => x.text).join('\n')};
  }
}
