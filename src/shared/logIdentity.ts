/** Keep raw hashes at the Git boundary. NUL cannot occur in a file-system path. */
export function logKey(hash: string, root?: string): string {
  return root ? `${hash}\0${root}` : hash;
}

export function logHash(key: string): string {
  const end = key.indexOf('\0');
  return end < 0 ? key : key.slice(0, end);
}

export function logRoot(key: string): string | undefined {
  const end = key.indexOf('\0');
  return end < 0 ? undefined : key.slice(end + 1);
}
