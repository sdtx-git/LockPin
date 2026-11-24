export interface Rev {
  t: number;
  c: number;
  n: string;
}

export const ZERO_REV: Rev = { t: 0, c: 0, n: '' };

export function compareRev(a: Rev | undefined, b: Rev | undefined): number {
  const x = a ?? ZERO_REV;
  const y = b ?? ZERO_REV;
  if (x.t !== y.t) return x.t < y.t ? -1 : 1;
  if (x.c !== y.c) return x.c < y.c ? -1 : 1;
  if (x.n === y.n) return 0;
  return x.n < y.n ? -1 : 1;
}

export function maxRev(a: Rev | undefined, b: Rev | undefined): Rev {
  return compareRev(a, b) >= 0 ? (a ?? ZERO_REV) : (b ?? ZERO_REV);
}

export class HybridClock {
  private last: Rev;

  constructor(private readonly node: string, seen: Rev = ZERO_REV, private readonly now: () => number = Date.now) {
    this.last = { t: seen.t, c: seen.c, n: node };
  }

  tick(): Rev {
    const wall = this.now();
    this.last = wall > this.last.t
      ? { t: wall, c: 0, n: this.node }
      : { t: this.last.t, c: this.last.c + 1, n: this.node };
    return { ...this.last };
  }

  observe(remote: Rev): void {
    if (remote.t > this.last.t || (remote.t === this.last.t && remote.c > this.last.c)) {
      this.last = { t: remote.t, c: remote.c, n: this.node };
    }
  }
}
