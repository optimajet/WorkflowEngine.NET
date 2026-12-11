// Publish verified npm assets through the existing public OIDC host contract.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

export const npmPackageNames = [
  '@optimajet/workflow-designer', '@optimajet/workflow-designer-react',
  '@optimajet/workflow-designer-angular', '@optimajet/workflow-forms-manager',
  '@optimajet/workflow-forms-viewer',
] as const;
export interface NpmAsset { name: string; version: string; file: string; sha256: string; integrity: string }
export interface PublicNpmManifest { schemaVersion: 1; version: string; npmTag: string; packages: NpmAsset[] }
const hash = (data: Uint8Array, algorithm = 'sha256') => createHash(algorithm).update(data).digest(algorithm === 'sha512' ? 'base64' : 'hex');

/** Validate the public npm asset inventory against expectedVersion before publication. */
export function validateNpmManifest(value: unknown, expectedVersion: string): PublicNpmManifest {
  const manifest = value as PublicNpmManifest;
  if (!manifest || manifest.schemaVersion !== 1 || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(expectedVersion) || manifest.version !== expectedVersion || !/^[a-z][a-z0-9-]*$/.test(manifest.npmTag)) throw new Error('Invalid public npm manifest identity');
  if (!Array.isArray(manifest.packages) || manifest.packages.length !== npmPackageNames.length) throw new Error('Exactly five npm packages are required');
  const seen = new Set<string>();
  for (const item of manifest.packages) {
    if (!npmPackageNames.some(name => name === item.name) || seen.has(item.name) || item.version !== manifest.version || item.file !== `${item.name.slice(1).replace('/', '-')}-${item.version}.tgz` || !/^[a-f0-9]{64}$/.test(item.sha256) || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(item.integrity)) throw new Error('Invalid or duplicate public npm package');
    seen.add(item.name);
  }
  return manifest;
}

/** Check downloaded bytes against the asset's expected size and digest. */
export function verifyNpmAsset(bytes: Uint8Array, asset: NpmAsset): void {
  if (hash(bytes) !== asset.sha256 || `sha512-${hash(bytes, 'sha512')}` !== asset.integrity) throw new Error(`npm artifact integrity mismatch: ${asset.name}`);
  const tar = gunzipSync(bytes, { maxOutputLength: 1024 * 1024 * 1024 });
  let metadata: { name?: string; version?: string } | undefined;
  for (let position = 0; position + 512 <= tar.length;) {
    const header = tar.subarray(position, position + 512);
    if (header.every(byte => byte === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '').replace(/^\.\//, '');
    const size = Number.parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim(), 8);
    if (!Number.isSafeInteger(size) || size < 0 || position + 512 + size > tar.length) throw new Error('Invalid npm tar archive');
    if (name === 'package/package.json') {
      if (metadata) throw new Error('Duplicate npm package.json');
      metadata = JSON.parse(tar.subarray(position + 512, position + 512 + size).toString('utf8')) as typeof metadata;
    }
    position += 512 + Math.ceil(size / 512) * 512;
  }
  if (metadata?.name !== asset.name || metadata?.version !== asset.version) throw new Error(`npm package identity mismatch: ${asset.name}`);
}

export interface NpmPublishDependencies {
  request: typeof fetch;
  run: (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>;
}
async function command(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((accept, reject) => {
    const process = spawn(command, args, { env, cwd: env.WFE_NPM_WORKDIR, shell: false, stdio: ['ignore', 'pipe', 'pipe'], timeout: 600_000 });
    let output = '';
    process.stdout.on('data', data => { if (output.length < 1024 * 1024) output += String(data); });
    process.stderr.on('data', () => { /* npm output may contain credential-bearing URLs. */ });
    process.on('error', reject);
    process.on('exit', code => code === 0 ? accept(output.trim()) : reject(new Error(`${command} failed (${code})`)));
  });
}
const defaults: NpmPublishDependencies = { request: fetch, run: command };

type RegistryTransport = Pick<NpmPublishDependencies, 'request'>;
async function bytes(url: string, label: string, headers: Record<string, string>, dependencies: RegistryTransport): Promise<Uint8Array> {
  const response = await dependencies.request(url, { headers, signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Cannot download ${label}: HTTP ${response.status}`);
  const result = new Uint8Array(await response.arrayBuffer());
  if (result.length > 256 * 1024 * 1024) throw new Error('npm asset exceeds size limit');
  return result;
}
async function tagVersion(asset: NpmAsset, tag: string, dependencies: RegistryTransport): Promise<unknown> {
  const tagsResponse = await dependencies.request(`https://registry.npmjs.org/-/package/${encodeURIComponent(asset.name)}/dist-tags`, { signal: AbortSignal.timeout(30_000) });
  if (tagsResponse.status === 404) return undefined;
  if (!tagsResponse.ok) throw new Error(`npm dist-tags failed with HTTP ${tagsResponse.status}`);
  const tags = await tagsResponse.json() as Record<string, unknown>;
  if (tag === 'latest' && typeof tags.latest === 'string' && /^\d+\.\d+\.\d+$/.test(tags.latest)) {
    const current = tags.latest.split('.').map(BigInt), expected = asset.version.split('.').map(BigInt);
    const difference = current.map((value, index) => value - expected[index]).find(value => value !== 0n);
    if (difference !== undefined && difference > 0n) throw new Error(`Refusing to move latest backwards: ${asset.name}`);
  }
  return tags[tag];
}
/** Compare a published package and tag with the candidate asset using the supplied transport. */
export async function registryMatches(asset: NpmAsset, tag: string, dependencies: RegistryTransport = defaults): Promise<'absent' | 'matching' | 'tag-mismatch'> {
  const url = `https://registry.npmjs.org/${encodeURIComponent(asset.name)}/${asset.version}`;
  const response = await dependencies.request(url, { signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) return 'absent';
  if (!response.ok) throw new Error(`npm registry failed with HTTP ${response.status}`);
  const metadata = await response.json() as { name?: string; version?: string; dist?: { integrity?: string; tarball?: string } };
  if (metadata.name !== asset.name || metadata.version !== asset.version || metadata.dist?.integrity !== asset.integrity || !metadata.dist?.tarball?.startsWith('https://registry.npmjs.org/')) throw new Error(`Published npm version conflicts with candidate: ${asset.name}`);
  const tarball = await dependencies.request(metadata.dist.tarball, { signal: AbortSignal.timeout(60_000) });
  if (tarball.status === 404) return 'absent';
  if (!tarball.ok) throw new Error(`Cannot download ${asset.name}@${asset.version}: HTTP ${tarball.status}`);
  const content = new Uint8Array(await tarball.arrayBuffer());
  if (content.length > 256 * 1024 * 1024) throw new Error('npm asset exceeds size limit');
  verifyNpmAsset(content, asset);
  return await tagVersion(asset, tag, dependencies) === asset.version ? 'matching' : 'tag-mismatch';
}

/** Publish manifest-selected assets using the authorized GitHub OIDC environment and record which versions the registry accepted. */
export async function publishNpmPackages(env: NodeJS.ProcessEnv, dependencies: NpmPublishDependencies = defaults): Promise<unknown> {
  if (env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted' || !env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) throw new Error('npm publication requires a GitHub-hosted OIDC runner');
  if (env.NODE_AUTH_TOKEN || env.NPM_TOKEN) throw new Error('npm token fallback is forbidden');
  if (env.GITHUB_REPOSITORY?.toLowerCase() !== 'optimajet/workflowengine.net' || !env.GH_TOKEN) throw new Error('Unexpected npm publisher repository or missing GitHub authentication');
  const required = (name: string) => { const value = env[name]; if (!value) throw new Error(`Missing ${name}`); return value; };
  const version = required('RELEASE_VERSION'), expectedDigest = required('PUBLIC_MANIFEST_SHA256');
  if (!/^[a-f0-9]{64}$/.test(expectedDigest) || !/^[a-f0-9]{64}$/.test(required('MANIFEST_SHA256')) || !/^[a-zA-Z0-9._-]+$/.test(required('CANDIDATE_ID')) || !/^[a-f0-9-]{16,64}$/.test(required('CORRELATION_ID'))) throw new Error('Invalid npm dispatch identity');
  const headers = { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' };
  const releaseId = required('RELEASE_ID');
  if (!/^[1-9]\d*$/.test(releaseId) || !Number.isSafeInteger(Number(releaseId))) throw new Error('Invalid GitHub release ID');
  const releasesUrl = `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/releases`;
  const release = JSON.parse(Buffer.from(await bytes(`${releasesUrl}/${releaseId}`, `GitHub release ${releaseId} for ${version}`, headers, dependencies)).toString('utf8')) as {
    id: number; tag_name: string; assets: { name: string; url: string }[];
  };
  if (release.id !== Number(releaseId) || release.tag_name !== version) throw new Error(`GitHub release ${releaseId} does not match version ${version}`);
  const asset = (name: string) => {
    const matches = release.assets.filter(item => item.name === name);
    if (matches.length !== 1 || !matches[0].url.startsWith(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/releases/assets/`)) throw new Error(`Missing or duplicate release asset: ${name}`);
    return matches[0];
  };
  const downloadAsset = (name: string) => bytes(asset(name).url, `${name} from GitHub release ${releaseId}`, { ...headers, Accept: 'application/octet-stream' }, dependencies);
  const manifestBytes = await downloadAsset('npm-public-manifest.json');
  if (hash(manifestBytes) !== expectedDigest) throw new Error('Public npm manifest digest mismatch');
  const manifest = validateNpmManifest(JSON.parse(Buffer.from(manifestBytes).toString('utf8')), version);
  if (manifest.npmTag !== required('NPM_TAG')) throw new Error('npm tag differs from the approved manifest');
  const directory = await mkdtemp(join(tmpdir(), 'wfe-npm-publish-'));
  try {
    const npmrc = join(directory, '.npmrc'), globalNpmrc = join(directory, 'global.npmrc');
    await writeFile(npmrc, 'registry=https://registry.npmjs.org/\n');
    await writeFile(globalNpmrc, '');
    const npmEnv = { ...env, WFE_NPM_WORKDIR: directory, NPM_CONFIG_USERCONFIG: npmrc, npm_config_userconfig: npmrc, NPM_CONFIG_GLOBALCONFIG: globalNpmrc, npm_config_globalconfig: globalNpmrc, NPM_CONFIG_REGISTRY: 'https://registry.npmjs.org/', npm_config_registry: 'https://registry.npmjs.org/' };
    if (await dependencies.run('npm', ['--version'], npmEnv) !== '11.21.0') throw new Error('The hosted publisher requires npm 11.21.0');
    for (const item of manifest.packages) {
      const content = await downloadAsset(item.file);
      verifyNpmAsset(content, item);
      await writeFile(join(directory, item.file), content, { flag: 'wx' });
    }
    const receipts: { name: string; integrity: string; action: string }[] = [];
    const report = { schemaVersion: 1, candidateId: env.CANDIDATE_ID, manifestSha256: env.MANIFEST_SHA256, publicManifestSha256: expectedDigest, correlationId: env.CORRELATION_ID, runId: env.GITHUB_RUN_ID, receipts };
    for (const item of manifest.packages) {
      // Check the tag before writing so an older release cannot move latest backwards.
      const currentTag = await tagVersion(item, manifest.npmTag, dependencies);
      let action = 'already-tagged';
      if (currentTag !== item.version) {
        const recovering = Number(env.GITHUB_RUN_ATTEMPT ?? '1') > 1;
        const state = recovering ? await registryMatches(item, manifest.npmTag, dependencies) : 'absent';
        if (state === 'tag-mismatch') {
          await dependencies.run('npm', ['dist-tag', 'add', `${item.name}@${item.version}`, manifest.npmTag], npmEnv);
          action = 'tag-updated';
        } else if (state === 'absent') {
          await dependencies.run('npm', ['publish', join(directory, item.file), '--access', 'public', '--tag', manifest.npmTag, '--ignore-scripts'], npmEnv);
          action = 'submitted';
        }
      }
      receipts.push({ name: item.name, integrity: item.integrity, action });
      await writeFile(env.NPM_RECEIPT_FILE ?? 'npm-receipt.json', `${JSON.stringify(report, null, 2)}\n`);
    }
    return report;
  } finally { await rm(directory, { recursive: true, force: true }); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  publishNpmPackages(process.env).then(result => process.stdout.write(JSON.stringify(result) + '\n')).catch(error => { process.stderr.write(`npm-publish: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
