import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { SecretStorage } from 'vscode';
import { validId, validateEndpoints } from './proxy';
import type { Endpoint } from './proxy';

export type Profile = Endpoint & { readonly id: string };
export class ProfileError extends Error {}

export const passThrough = {
  transientCodes: [], terminalCodes: [], jsonSecondsPath: [],
  trustHeaderOnly429: false, trustJsonSeconds429: false,
};

// VS Code's desktop secrets are application-wide. Keep the non-secret
// revision list in the same User directory across VS Code profiles.
export function profileDirectory(storage: string): string {
  const user = dirname(dirname(storage));
  if (basename(dirname(user)) === 'profiles' && basename(dirname(dirname(user))) === 'User') {
    return join(dirname(dirname(user)), 'globalStorage', basename(storage));
  }
  return storage;
}

const keyFor = (revision: string) => 'rateLimitProxy.profile.' + revision;
const validList = (values: unknown) => Array.isArray(values) &&
  values.every(v => typeof v === 'string' && v.trim());

function checkProfile(profile: Profile, id: string): void {
  if (profile.id !== id || typeof profile.localKey !== 'string' || !Array.isArray(profile.keys)
      || !profile.keys.every(k => typeof k === 'string') || typeof profile.upstream !== 'string') throw new Error();
  const policy = profile.retry;
  if (!validList(policy.transientCodes) || !validList(policy.terminalCodes)
      || !validList(policy.jsonSecondsPath) || policy.jsonSecondsPath.some(v => !/^[\w-]+$/.test(v))
      || typeof policy.trustHeaderOnly429 !== 'boolean' || typeof policy.trustJsonSeconds429 !== 'boolean'
      || (policy.trustJsonSeconds429 && !policy.jsonSecondsPath.length)) throw new Error();
  validateEndpoints([profile]);
}

export class ProfileStore {
  readonly directory: string;
  constructor(storage: string, private readonly secrets: Pick<SecretStorage, 'get' | 'store' | 'delete'>) {
    this.directory = profileDirectory(storage);
  }

  private async locked<T>(task: () => Promise<T>): Promise<T> {
    const lock = join(this.directory, 'profiles.lock');
    await mkdir(this.directory, { recursive: true });
    try {
      await mkdir(lock);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new ProfileError('Endpoint storage is busy. Retry shortly. For a stale profiles.lock see the README.');
      }
      throw e;
    }
    try {
      return await task();
    } finally {
      await rmdir(lock);
    }
  }

  // A single atomic index replacement publishes membership. Never update a
  // secret in place: another renderer may still cache its previous contents.
  private get file() { return join(this.directory, 'profiles.json'); }

  async list(): Promise<Map<string, string>> {
    let raw: string;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
      throw error;
    }
    try {
      const rows = JSON.parse(raw);
      if (!Array.isArray(rows) || rows.length > 8) throw new Error();
      const entries = new Map<string, string>();
      for (const row of rows) {
        if (!Array.isArray(row) || row.length !== 2) throw new Error();
        const [id, revision] = row;
        if (typeof id !== 'string' || !validId(id) || entries.has(id) ||
            typeof revision !== 'string' || !/^[0-9a-f-]{36}$/.test(revision)) throw new Error();
        entries.set(id, revision);
      }
      return entries;
    } catch {
      throw new ProfileError('Damaged profiles.json. Restore the endpoint index from backup. See the README.');
    }
  }

  async read(id: string, revision: string): Promise<Profile> {
    try {
      const profile = JSON.parse(await this.secrets.get(keyFor(revision)) ?? '');
      checkProfile(profile, id);
      return profile;
    } catch {
      throw new ProfileError(`Cannot load endpoint ${id}. Reload the window, or remove and recreate it in Manage Endpoints.`);
    }
  }

  snapshot(): Promise<Profile[]> {
    return this.withSnapshot(async profiles => profiles);
  }

  async withSnapshot<T>(task: (profiles: Profile[]) => Promise<T>): Promise<T> {
    return this.locked(async () => {
      const entries = await this.list();
      const profiles = await Promise.all([...entries].map(([id, revision]) => this.read(id, revision)));
      return task(profiles);
    });
  }

  async commit(id: string, expected: string | undefined, next?: Profile, readDefault?: () => Promise<Endpoint | undefined>): Promise<boolean> {
    return this.locked(async () => {
      const entries = await this.list();
      if (!validId(id) || entries.get(id) !== expected || (!next && !expected)) {
        throw new ProfileError('Endpoint changed in another window. Reopen Manage Endpoints.');
      }
      const revision = randomUUID();
      if (next) {
        checkProfile(next, id);
        entries.delete(id);
        if (entries.size >= 8) throw new ProfileError('Remove an endpoint first. Up to eight named endpoints are supported.');
        const legacy = await readDefault?.();
        const others = await Promise.all([...entries].map(([name, rev]) => this.read(name, rev)));
        try {
          validateEndpoints([...(legacy ? [legacy] : []), ...others, next]);
        } catch {
          throw new ProfileError('Use distinct keys for the same upstream URL. Check the default endpoint too.');
        }
        entries.set(id, revision);
        try {
          await this.secrets.store(keyFor(revision), JSON.stringify(next));
        } catch {
          throw new ProfileError('Unable to save provider keys. Check VS Code SecretStorage and your system keyring, then retry.');
        }
      } else {
        entries.delete(id);
      }
      const temp = this.file + '.' + revision;
      try {
        await writeFile(temp, JSON.stringify([...entries]), { flag: 'wx', mode: 0o600 });
        await rename(temp, this.file);
      } catch {
        await unlink(temp).catch(() => {});
        if (next) {
          try {
            await this.secrets.delete(keyFor(revision));
          } catch {
            throw new ProfileError('Endpoint changes were not published and unused credentials could not be deleted. Check storage permissions and revoke unused provider keys.');
          }
        }
        throw new ProfileError('Cannot publish endpoint changes. Check storage permissions and retry.');
      }
      if (expected) {
        try {
          await this.secrets.delete(keyFor(expected));
        } catch {
          return false;
        }
      }
      return true;
    });
  }
}
