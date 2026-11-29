/** The explorer page of a transaction: the site's base URL plus the hash. */
export function explorerTxUrl(base: string, hash: string): string {
  return `${base}${hash}`;
}
