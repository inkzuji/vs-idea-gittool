/** Display names only. Keep the full root for identity and Git commands. */
export function repositoryName(root: string): string {
  return root.split(/[\\/]/).filter(Boolean).pop() ?? '';
}

export function repositoryLabel(repo: { name: string }, repos: readonly { name: string }[]): string {
  const matches = repos.filter(r => r.name === repo.name);
  return matches.length > 1 ? `${repo.name} (${matches.indexOf(repo) + 1})` : repo.name;
}
