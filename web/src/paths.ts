// Paths under the home directory are shown as ~/…: shorter, and they don't spell out the account name.

let home: string | null = null;

export function setHome(dir: string | null) {
  home = dir ? dir.replace(/\/+$/, "") : null;
}

export function tildify(p: string): string {
  if (home && home !== "/" && (p === home || p.startsWith(home + "/"))) return "~" + p.slice(home.length);
  return p;
}
