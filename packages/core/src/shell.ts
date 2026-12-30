/** One word of a POSIX shell command, so that a printed command can be pasted as it is. */
export function shellWord(value: string): string {
  return /^[\w.@:/-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}
