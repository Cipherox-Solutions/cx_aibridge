// Fails when a declared package is missing from the npm registry, deprecated at the locked version, or first
// published under 30 days ago: AI tools invent package names and attackers register them.
// Run: node .cli/deps-verify.ts (CI runs it on every push).
import { readFileSync } from 'node:fs';

const MINIMUM_PACKAGE_AGE_DAYS = 30;

interface Manifest {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
}

interface Lockfile {
  readonly packages: Readonly<Record<string, { readonly version?: string }>>;
}

interface RegistryPackage {
  readonly time: Readonly<Record<string, string>>;
  readonly versions: Readonly<Record<string, { readonly deprecated?: string }>>;
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')) as T;

async function problemsOf(name: string, version: string | undefined): Promise<string[]> {
  if (!version) return [`${name}: declared but not in package-lock.json`];
  const response = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2F')}`);
  if (response.status === 404) return [`${name}: not on the npm registry`];
  if (!response.ok) throw new Error(`The registry answered HTTP ${response.status} for ${name}`);
  const published = (await response.json()) as RegistryPackage;
  const created = published.time['created'];
  if (!created) throw new Error(`The registry gives no creation date for ${name}`);
  const ageDays = (Date.now() - Date.parse(created)) / 86_400_000;
  const locked = published.versions[version];
  return [
    ...(ageDays < MINIMUM_PACKAGE_AGE_DAYS ? [`${name}: first published ${Math.floor(ageDays)} days ago (minimum ${MINIMUM_PACKAGE_AGE_DAYS})`] : []),
    ...(locked ? [] : [`${name}@${version}: that version is not on the registry`]),
    ...(locked?.deprecated ? [`${name}@${version}: deprecated: ${locked.deprecated}`] : []),
  ];
}

const manifest = readJson<Manifest>('package.json');
const lockfile = readJson<Lockfile>('package-lock.json');
const declared = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
if (!declared.length) throw new Error('package.json declares no dependencies: is this the right file?');

const problems = (await Promise.all(declared.map(name => problemsOf(name, lockfile.packages[`node_modules/${name}`]?.version)))).flat();
for (const problem of problems) console.error(problem);
console.log(`${declared.length} declared packages checked, ${problems.length} problems`);
process.exitCode = problems.length ? 1 : 0;
