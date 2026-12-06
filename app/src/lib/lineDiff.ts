/** 行级 LCS 差异（git 风格）：same/del/add 三类操作。
 *  公共前后缀先剥离再 DP，O(n·m) 格数超限时退化为整块替换（只影响展示，不影响数据）。 */

export type DiffOp = { type: "same" | "del" | "add"; line: string };

export function diffLines(a: string, b: string): DiffOp[] {
  const al = a.split("\n");
  const bl = b.split("\n");
  let pre = 0;
  while (pre < al.length && pre < bl.length && al[pre] === bl[pre]) pre++;
  let suf = 0;
  while (suf < al.length - pre && suf < bl.length - pre && al[al.length - 1 - suf] === bl[bl.length - 1 - suf]) suf++;
  const am = al.slice(pre, al.length - suf);
  const bm = bl.slice(pre, bl.length - suf);
  const ops: DiffOp[] = [];
  for (let i = 0; i < pre; i++) ops.push({ type: "same", line: al[i] });
  const n = am.length;
  const m = bm.length;
  if (n === 0) {
    for (const l of bm) ops.push({ type: "add", line: l });
  } else if (m === 0) {
    for (const l of am) ops.push({ type: "del", line: l });
  } else if (n * m > 2_000_000) {
    for (const l of am) ops.push({ type: "del", line: l });
    for (const l of bm) ops.push({ type: "add", line: l });
  } else {
    const dp = new Uint32Array((n + 1) * (m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * (m + 1) + j] =
          am[i] === bm[j]
            ? dp[(i + 1) * (m + 1) + j + 1] + 1
            : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (am[i] === bm[j]) {
        ops.push({ type: "same", line: am[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + j + 1]) {
        ops.push({ type: "del", line: am[i] });
        i++;
      } else {
        ops.push({ type: "add", line: bm[j] });
        j++;
      }
    }
    while (i < n) ops.push({ type: "del", line: am[i++] });
    while (j < m) ops.push({ type: "add", line: bm[j++] });
  }
  for (let k = al.length - suf; k < al.length; k++) ops.push({ type: "same", line: al[k] });
  return ops;
}
