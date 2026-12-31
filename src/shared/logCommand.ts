import { translate } from './l10n';

/** Keep output framing under the control of LogStream. No shell, format or file-output flags. */
export function parseLogCommand(input: string): string[] {
  const parts: string[] = [];
  let token = '';
  let quote = '';
  for (const c of input.trim().replace(/^git\s+log(?:\s+|$)/, '')) {
    if (quote) {
      if (quote === c) quote = '';
      else token += c;
    } else if (c === '"' || c === "'") quote = c;
    else if (/\s/.test(c)) {
      if (token) parts.push(token);
      token = '';
    } else token += c;
  }
  if (quote) throw new Error(translate('Unclosed quote in Git log command'));
  if (token) parts.push(token);
  const allowed = /^--(all|branches|tags|remotes|first-parent|no-merges|merges|reverse|topo-order|date-order|author-date-order|ancestry-path|full-history|simplify-merges|cherry-pick|regexp-ignore-case|fixed-strings|extended-regexp|all-match|invert-grep|follow|no-walk|not)$/;
  const value = /^--(author|committer|since|until|after|before|grep|max-count|skip|branches|remotes|tags|min-parents|max-parents|exclude)=.+$/;
  for (const arg of parts) {
    if (arg === '--') break;
    if (arg.startsWith('-') && !allowed.test(arg) && !value.test(arg) && !/^-(?:\d+|n\d*|i|E|F)$/.test(arg)) {
      throw new Error(translate('Unsupported Git log option: {0}', arg));
    }
  }
  return parts;
}

/** An explicit revision/range or pathspec in a command owns that filter. --all can be narrowed. */
export function commandScope(input: string) {
  const args = parseLogCommand(input);
  const separator = args.indexOf('--');
  const revisions = separator < 0 ? args : args.slice(0, separator);
  const paths = separator < 0 ? [] : args.slice(separator + 1);
  const fixedBranches = revisions.some((arg, i) =>
    /^--(?:not|exclude|branches|tags|remotes)(?:=|$)/.test(arg) || (!arg.startsWith('-') && revisions[i - 1] !== '-n'));
  return { revisions, paths, fixedBranches, fixedPaths: !!paths.length || revisions.includes('--follow') };
}
