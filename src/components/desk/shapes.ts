/** Path helpers shared by the desk's drawings, all on a 24 or a 56 grid. */
const n = (v: number) => String(Math.round(v * 100) / 100);

/** A rectangle, its corners rounded by `r`. */
export function rect(x: number, y: number, w: number, h: number, r = 0): string {
  if (!r) return `M${n(x)} ${n(y)}h${n(w)}v${n(h)}h${n(-w)}z`;
  const a = `a${n(r)} ${n(r)} 0 0 1`;
  return `M${n(x + r)} ${n(y)}h${n(w - 2 * r)}${a} ${n(r)} ${n(r)}v${n(h - 2 * r)}${a} ${n(-r)} ${n(r)}h${n(2 * r - w)}${a} ${n(-r)} ${n(-r)}v${n(2 * r - h)}${a} ${n(r)} ${n(-r)}z`;
}

export function circle(cx: number, cy: number, r: number): string {
  return `M${n(cx - r)} ${n(cy)}a${n(r)} ${n(r)} 0 1 0 ${n(2 * r)} 0a${n(r)} ${n(r)} 0 1 0 ${n(-2 * r)} 0z`;
}

/** A regular polygon, its first corner at `turn` degrees (−90 is up). */
export function polygon(cx: number, cy: number, r: number, sides: number, turn = -90): string {
  const points = Array.from({ length: sides }, (_, i) => {
    const a = ((turn + (360 / sides) * i) * Math.PI) / 180;
    return `${n(cx + r * Math.cos(a))} ${n(cy + r * Math.sin(a))}`;
  });
  return `M${points.join("L")}z`;
}

/** A gear: `teeth` square teeth between the two radii. */
export function gear(cx: number, cy: number, outer: number, inner: number, teeth: number): string {
  const step = (2 * Math.PI) / teeth;
  const at = (r: number, a: number) => `${n(cx + r * Math.cos(a))} ${n(cy + r * Math.sin(a))}`;
  const points: string[] = [];
  for (let i = 0; i < teeth; i += 1) {
    const mid = i * step - Math.PI / 2;
    points.push(at(inner, mid - step * 0.3), at(outer, mid - step * 0.19), at(outer, mid + step * 0.19), at(inner, mid + step * 0.3));
  }
  return `M${points.join("L")}z`;
}
