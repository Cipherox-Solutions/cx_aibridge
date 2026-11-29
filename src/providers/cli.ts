// Runs one CLI call in a fresh, empty temp folder and collects its output.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProviderError } from './types.ts';

export interface CliOutput {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export interface CliCall {
  bin: string;
  args: string[];
  stdin: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal: AbortSignal;
}

interface NpmPackageJson {
  bin?: string | Record<string, string>;
}

// The global npm folder holds a .cmd shim on Windows that spawn cannot start without a shell,
// so the adapters run the package's own script (or executable) instead. Never a shell.
export function npmGlobalBin(packageName: string, binName: string, env = process.env, platform = process.platform): string | null {
  const root = platform === 'win32' ? (env.APPDATA ? path.join(env.APPDATA, 'npm', 'node_modules') : null) : null;
  if (!root) return null;
  const manifest = path.join(root, packageName, 'package.json');
  if (!existsSync(manifest)) return null;
  const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as NpmPackageJson;
  const relative = typeof parsed.bin === 'string' ? parsed.bin : parsed.bin?.[binName];
  if (!relative) throw new Error(`${manifest} declares no "${binName}" bin`);
  return path.join(root, packageName, relative);
}

const isScript = (bin: string): boolean => /\.(c|m)?js$/i.test(bin);

export function commandLine(bin: string, args: string[]): { file: string; args: string[] } {
  return isScript(bin) ? { file: process.execPath, args: [bin, ...args] } : { file: bin, args };
}

export async function withTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aibridge-'));
  try {
    return await work(dir);
  } finally {
    // A just-killed CLI can hold the folder for a moment on Windows.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
  }
}

// The npm wrappers (codex.js, gemini.js) start the real CLI as a child process, so a timeout or
// hang-up ends the whole tree: taskkill /T on Windows, the process group elsewhere.
export function killTreeCommand(pid: number): { file: string; args: string[] } {
  return { file: 'taskkill', args: ['/pid', String(pid), '/T', '/F'] };
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    const { file, args } = killTreeCommand(child.pid);
    spawn(file, args, { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    child.kill();
  }
}

export function runCli(call: CliCall): Promise<CliOutput> {
  const { file, args } = commandLine(call.bin, call.args);
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: call.cwd, env: call.env ?? process.env, windowsHide: true, detached: process.platform !== 'win32' });
    let stdout = '';
    let stderr = '';
    const onAbort = (): void => {
      killTree(child);
      reject(new ProviderError('cancelled', false, 499));
    };
    call.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      killTree(child);
      reject(new ProviderError(`${path.basename(call.bin)} timed out after ${call.timeoutMs}ms`, true, 504));
    }, call.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', (error) => {
      clearTimeout(timer);
      call.signal.removeEventListener('abort', onAbort);
      reject(new ProviderError(`cannot start ${call.bin}: ${error.message}`, false, 503));
    });
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      call.signal.removeEventListener('abort', onAbort);
      resolve({ stdout, stderr, exitCode });
    });
    child.stdin.end(call.stdin, 'utf8');
  });
}

// "Not signed in" is the operator's to fix, so a retry would not help.
export const looksSignedOut = (message: string): boolean => /not logged in|log ?in|sign ?in|auth(entication)? method|unauthori[sz]ed|\b401\b/i.test(message);

export const snippet = (text: string): string => text.trim().slice(0, 500);
