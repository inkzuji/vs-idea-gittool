import { openConfigDocument } from '../../host/configDocument';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Repository } from '../../git/repository';
import { translate } from '../../shared/l10n';

const run = promisify(execFile);

/** Collect primary fingerprints only. A signing subkey is selected by GnuPG. */
export function signingKeys(output: string) {
  const keys: { label: string; description: string }[] = [];
  let primary = false;
  for (const line of output.split('\n')) {
    const fields = line.split(':');
    if (fields[0] === 'sec') primary = !['e', 'r', 'd'].includes(fields[1]) && fields[11]?.includes('S');
    if (fields[0] === 'ssb') primary = false;
    if (primary && fields[0] === 'fpr') {
      keys.push({ label: fields[9], description: '' });
      primary = false;
    } else if (fields[0] === 'uid' && keys.length && !keys[keys.length - 1].description) {
      keys[keys.length - 1].description = fields[9];
    }
  }
  return keys;
}

export async function configureSigning(repo: Repository) {
  const agent = translate('Open GPG Agent Configuration');
  const choose = translate('Configure GPG Key…');
  const inherit = translate('Use Git Signing Configuration');
  const action = await vscode.window.showQuickPick([choose, inherit, agent], {
    title: repo.name + ' · ' + choose, placeHolder: await repo.getConfig('user.signingkey'),
  });
  if (!action) return;
  if (action === agent) {
    const { stdout } = await run('gpgconf', ['--list-dirs', 'homedir']);
    const file = vscode.Uri.file(path.join(decodeURIComponent(stdout.trim()), 'gpg-agent.conf'));
    await openConfigDocument(file);
    return;
  }
  const config = vscode.workspace.getConfiguration('ideagittool.commit', vscode.Uri.file(repo.root));
  if (action === inherit) {
    await config.update('signingKey', undefined, vscode.ConfigurationTarget.WorkspaceFolder);
    return;
  }
  const { stdout } = await run('gpg', ['--batch', '--with-colons', '--fingerprint', '--list-secret-keys']);
  const keys = signingKeys(stdout);
  if (!keys.length) throw new Error(translate('No GPG signing key found'));
  const key = await vscode.window.showQuickPick(keys, { title: choose });
  if (key) await config.update('signingKey', key.label, vscode.ConfigurationTarget.WorkspaceFolder);
}
