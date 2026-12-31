import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { LogStream } from '../../git/logStream';
import type { Repository } from '../../git/repository';
import type { Commit } from '../../shared/types';

const PAGE_SIZE = 500;

interface IndexPage {
  revision: string;
  offset: number;
  commits: Commit[];
  done: boolean;
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Pages are shared by tabs, but a reader never mixes pages from different ref snapshots. */
export class IndexedLog {
  private readonly directory: string;
  private readonly revision: string;
  private readonly pending: Commit[] = [];
  private source?: LogStream;
  private offset = 0;
  private finished = false;
  private disposed = false;

  constructor(storage: string, private readonly repo: Repository, private readonly args: string[]) {
    this.directory = path.join(storage, 'log-index-v1', digest([repo.root, args]));
    this.revision = digest([repo.info.headHash, repo.info.branch, repo.info.shallow, repo.refs.map(r => [r.fullName, r.hash])]);
  }

  private async page(): Promise<IndexPage> {
    const file = path.join(this.directory, this.offset + '.json');
    if (!this.source) {
      try {
        const page: IndexPage = JSON.parse(await fs.readFile(file, 'utf8'));
        if (page.revision === this.revision && page.offset === this.offset && typeof page.done === 'boolean' &&
            (page.done || page.commits.length === PAGE_SIZE) && page.commits.every(c => c.root === this.repo.root && Array.isArray(c.parents) && Array.isArray(c.refs))) return page;
      } catch {
        // Missing or interrupted cache writes fall back to the Git stream at the first uncached row.
      }
      if (this.disposed) return { revision: this.revision, offset: this.offset, commits: [], done: true };
      this.source = new LogStream(this.repo.root, ['--skip=' + this.offset, ...this.args]);
    }
    const result = await this.source.next(PAGE_SIZE);
    const page = { ...result, offset: this.offset, revision: this.revision };
    if (!this.disposed) {
      try {
        await fs.mkdir(this.directory, { recursive: true });
        const temporary = file + '.' + randomUUID();
        await fs.writeFile(temporary, JSON.stringify(page), { mode: 0o600 });
        await fs.rename(temporary, file);
      } catch {
        // The log remains readable in a read-only workspace or when storage is full.
      }
    }
    return page;
  }

  async next(count: number) {
    while (!this.disposed && !this.finished && this.pending.length < count) {
      const page = await this.page();
      if (this.disposed) break;
      this.pending.push(...page.commits);
      this.offset += page.commits.length;
      this.finished = page.done;
    }
    return { commits: this.pending.splice(0, count), done: this.disposed || (this.finished && !this.pending.length) };
  }

  dispose() {
    this.disposed = true;
    this.pending.length = 0;
    this.source?.dispose();
  }
}
