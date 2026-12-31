import { deletionGuard } from './protection';
import { repositoryLabel } from '../../shared/repositoryLabel';
import * as vscode from 'vscode';
import { translate } from '../../shared/l10n';
import { Ctx } from '../../context';
import { Repository } from '../../git/repository';
import { withProgress } from '../../host/ui';
import { BranchesRepo, BranchesState, BranchRef, BranchTarget, RefAddress } from '../../shared/branchesProtocol';
import { displayUpstream } from '../../shared/branchesTree';
import { Ref } from '../../shared/types';
import { topActionModel } from './branchActions';
import { newBranchCommand, recentBranches, refActionsFor, runRefAction, syncControl } from './branches';
import { fetchPrune, settings } from './common';
import { fetch } from './engine';

const MAC = process.platform === 'darwin';

function toBranchRef(r: Ref, deleteDisabled: boolean): BranchRef {
  return {
    deleteDisabled,
    name: r.name,
    fullName: r.fullName,
    type: r.type as BranchRef['type'],
    current: r.current,
    favorite: r.favorite,
    ahead: r.ahead,
    behind: r.behind,
    upstream: displayUpstream(r),
    remote: r.remote,
  };
}

/**
 * The Branches tab of the Commit tool window: IntelliJ's Git branches popup (GitBranchesTreePopup) as a tab.
 * The webview side is src/webview/commit/branchesTab.tsx.
 */
export class BranchesTab implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private timer: NodeJS.Timeout | undefined;
  private fetching = false;

  constructor(private readonly ctx: Ctx) {
    ctx.commitView?.addHandlers({
      'branches.ready': () => this.state(),
      'branches.refActions': (p: RefAddress) => this.refActions(p),
      'branches.runRef': (p: RefAddress & { action: string }) => this.runRef(p),
      'branches.runTop': (p: { action: string; targets?: BranchTarget[] }) => this.runTop(p.action, p.targets),
      'branches.toggleFavorite': (p: RefAddress) => this.toggleFavorite(p),
      'branches.fetch': () => this.fetchAll(),
      'branches.setSetting': (p: { key: string; value: boolean }) => this.setSetting(p.key, p.value),
    });
    ctx.repos.onDidChangeRepository(e => e.refs && this.schedulePush(), null, this.disposables);
    ctx.repos.onDidChangeRepositories(() => this.schedulePush(), null, this.disposables);
    vscode.workspace.onDidChangeConfiguration(e => (e.affectsConfiguration('ideagittool.branches') || e.affectsConfiguration('ideagittool.protectedBranches')) && this.schedulePush(), null, this.disposables);
    // `ideagittool.operation` enables Abort / Continue / Skip in the command palette and menus.
    const updateContext = () => {
      const busy = ctx.repos.repositories.find(r => r.detectOperation() !== 'none');
      void vscode.commands.executeCommand('setContext', 'ideagittool.operation', busy?.detectOperation() ?? 'none');
    };
    ctx.repos.onDidChangeRepository(updateContext, null, this.disposables);
    ctx.repos.onDidChangeRepositories(updateContext, null, this.disposables);
    updateContext();
  }

  private schedulePush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      this.timer = undefined;
      this.ctx.commitView?.post('branches', await this.state());
    }, 100);
  }

  async state(): Promise<BranchesState> {
    await this.ctx.repos.ready();
    const repos = this.ctx.repos.repositories;
    const cfg = settings();
    const sync = syncControl(this.ctx);
    const out: BranchesRepo[] = await Promise.all(
      repos.map(async r => {
        const blocked = deletionGuard(r);
        return {
          root: r.root,
          name: repositoryLabel(r, repos),
          branch: r.info.branch,
          headHash: r.info.headHash,
          operation: r.detectOperation(),
          recent: await recentBranches(r),
          refs: r.refs.filter(x => x.type !== 'HEAD' && x.type !== 'stash').map(ref => toBranchRef(ref, blocked(ref))),
        };
      }),
    );
    let common: BranchRef[] = [];
    if (sync && repos.length > 1) {
      const others = out.slice(1).map(repo => new Map(repo.refs.map(r => [r.fullName, r])));
      for (const ref of out[0].refs) {
        const matches = others.map(index => index.get(ref.fullName)).filter((r): r is BranchRef => !!r);
        if (matches.length !== others.length) continue;
        common.push({
          ...ref,
          upstream: displayUpstream(ref, matches),
          deleteDisabled: ref.deleteDisabled || matches.some(r => r.deleteDisabled),
          current: ref.type === 'local' && out.every(repo => repo.branch === ref.name),
          favorite: !!ref.favorite && matches.every(r => r.favorite),
          ahead: undefined,
          behind: undefined,
        });
      }
    }
    return {
      mac: MAC,
      repos: out,
      sync,
      common,
      top: topActionModel(
        out.map(r => r.operation),
        MAC,
      ),
      settings: {
        groupByDirectory: cfg.get<boolean>('branches.groupByDirectory', true),
        groupByRepository: cfg.get<boolean>('branches.groupByRepository', true),
        showRecent: cfg.get<boolean>('branches.showRecent', true),
        showTags: cfg.get<boolean>('branches.showTags', true),
        searchActions: cfg.get<boolean>('branches.searchActions', true),
        syncControl: cfg.get<boolean>('branches.syncControl', true),
      },
      fetching: this.fetching,
    };
  }

  private commonRoots(targets?: BranchTarget[]) {
    const repos = this.ctx.repos.repositories;
    if (!syncControl(this.ctx) || !targets || targets.length !== repos.length || repos.some((repo, i) => {
      const target = targets[i];
      return target?.root !== repo.root || target.branch !== repo.info.branch || target.headHash !== repo.info.headHash;
    })) throw new Error(translate('Branch changed. Refresh and retry.'));
    return repos.map(r => r.root);
  }

  /** Common rows must still exist in exactly the displayed repositories. */
  private resolve(p: RefAddress): { repo: Repository; ref: Ref; roots?: string[] } {
    const repos = this.ctx.repos.repositories;
    const roots = p.root === undefined ? this.commonRoots(p.targets) : undefined;
    const repo = roots ? repos[0] : p.root && this.ctx.repos.get(p.root);
    if (!repo) throw new Error(translate('The repository is not available any more'));
    const ref = repo.refs.find(r => r.name === p.name && r.type === p.type);
    if (!ref || (roots && repos.some(r => !r.refs.some(x => x.fullName === ref.fullName)))) throw new Error(p.type === 'tag' ? translate('Tag {0} not found', p.name) : translate('Branch {0} not found', p.name));
    return { repo, ref, roots };
  }

  private async refActions(p: RefAddress) {
    const { repo, ref, roots } = this.resolve(p);
    const repos = roots ? this.ctx.repos.repositories : undefined;
    const actions = await refActionsFor(repo, ref, { repos, mac: MAC });
    const remove = actions.find(a => a.action === 'ideagittool.branch.delete');
    if (remove) remove.disabled = (repos ?? [repo]).some(r => {
      const target = r.refs.find(item => item.fullName === ref.fullName);
      return !target || deletionGuard(r)(target);
    });
    return actions;
  }

  private async runRef(p: RefAddress & { action: string }) {
    const { repo, ref, roots } = this.resolve(p);
    await runRefAction(this.ctx, repo, ref, p.action, roots);
  }

  private async runTop(action: string, targets?: BranchTarget[]) {
    switch (action) {
      case 'ideagittool.createBranch':
        return newBranchCommand(this.ctx, targets ? { roots: this.commonRoots(targets) } : undefined);
      case 'ideagittool.checkoutTagOrRevision':
        return vscode.commands.executeCommand(action);
      case 'ideagittool.abortOperation':
      case 'ideagittool.continueOperation':
      case 'ideagittool.skipCommit': {
        // The repository with the operation in progress.
        const busy = this.ctx.repos.repositories.find(r => r.detectOperation() !== 'none');
        return vscode.commands.executeCommand(action, busy ? { root: busy.root } : undefined);
      }
      default:
        return vscode.commands.executeCommand(action);
    }
  }

  private async toggleFavorite(p: RefAddress) {
    const repos = p.root ? [this.ctx.repos.get(p.root)].filter((r): r is Repository => !!r) : this.ctx.repos.repositories;
    const fullName = this.resolve(p).ref.fullName;
    // In the common section, all repositories follow the first one.
    const target = !repos[0]?.getFavoriteBranches().includes(fullName);
    for (const repo of repos) {
      if (repo.getFavoriteBranches().includes(fullName) !== target) await this.ctx.repos.toggleFavorite(repo, fullName);
    }
    this.schedulePush();
  }

  private async fetchAll() {
    if (this.fetching) return;
    this.fetching = true;
    this.schedulePush();
    try {
      await withProgress(
        translate('Fetching…'),
        async (progress, token) => {
          const prune = fetchPrune();
          for (const r of this.ctx.repos.repositories) await fetch(r, 'all', { progress, token, prune });
        },
        { location: 'window' },
      );
      await Promise.all(this.ctx.repos.repositories.map(r => r.refresh()));
    } finally {
      this.fetching = false;
      this.schedulePush();
    }
  }

  private async setSetting(key: string, value: boolean) {
    const allowed = ['groupByDirectory', 'groupByRepository', 'showRecent', 'showTags', 'searchActions', 'syncControl'];
    if (!allowed.includes(key)) throw new Error(`Unknown setting ${key}`);
    await settings().update(`branches.${key}`, value, vscode.ConfigurationTarget.Global);
    this.schedulePush();
  }

  dispose() {
    this.disposables.forEach(d => d.dispose());
    if (this.timer) clearTimeout(this.timer);
  }
}

