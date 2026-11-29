/**
 * EL completion（SPEC §4.8，ELK 风格饱和规则集，OWL 2 EL/EL++ 片段）：
 *   CR1  A⊑B, B⊑C        → A⊑C        （is-a 传递）
 *   CR2  A⊑B1, A⊑B2, B1⊓B2⊑⊥ → A⊑⊥     （不相交冲突；⊥ 作为普通值参与 CR1 向上传播）
 *   CR3  A⊑∃r.B, B⊑C     → A⊑∃r.C      （角色填充扩展）
 *   CR5  A⊑∃r.B, B⊑∃s.C, r∘s⊑t → A⊑∃t.C（角色链；含传递角色 r∘r⊑r 与层级 r⊑s 的 n=1 形）
 * 事实空间有穷（S⊆C×(C+⊥)，X⊆C×R×C）、规则单调 → fixpoint 必达且唯一（与处理序无关）。
 * 纯函数零 IO：同公理集必得同闭包（SPEC §7 completion 确定性判据）。
 */
import { BOTTOM, type RawTboxAxioms } from './elNormalizer.js';

export interface Derivation {
  rule: 'INIT' | 'CR1' | 'CR2' | 'CR3' | 'CR5';
  /** 前提 fact key（INIT 为空） */
  premises: string[];
  /** 本步直接引用的公理 id（CR2=不相交公理；其余=INIT 公理） */
  axiom?: string;
}

/** 可序列化闭包结果（落盘） */
export interface ElCompletionResult {
  /** is-a 祖先（不含自身与 ⊥；确定性排序） */
  ancestors: Record<string, string[]>;
  /** 存在限制闭包（角色填充经 CR3/CR5 扩展；确定性排序） */
  existential: Record<string, Array<{ role: string; filler: string }>>;
  /** 不可满足概念（⊥∈S(A)） */
  unsatisfiable: string[];
  factCount: number;
}

export interface ElCompletionOutput {
  result: ElCompletionResult;
  /** fact key → 推导记录（构建期内存用，不落盘；justificationExtractor 消费） */
  parents: Map<string, Derivation>;
}

export function sKey(a: string, b: string): string {
  return `S:${a}|${b}`;
}
export function xKey(a: string, role: string, filler: string): string {
  return `X:${a}|${role}|${filler}`;
}
export function parseSKey(key: string): [string, string] {
  const body = key.slice(2);
  const i = body.lastIndexOf('|');
  return [body.slice(0, i), body.slice(i + 1)];
}
export function parseXKey(key: string): [string, string, string] {
  const parts = key.slice(2).split('|');
  return [parts[0], parts[1], parts.slice(2).join('|')];
}

export function completeTbox(axioms: RawTboxAxioms): ElCompletionOutput {
  const S = new Map<string, Set<string>>();
  const X = new Map<string, Set<string>>(); // key `${role}|${filler}`（subject → 事实集）
  const fillerIndex = new Map<string, Array<[string, string]>>(); // filler → [(subject, role)]（CR5 反查前驱段）
  const revS = new Map<string, Set<string>>(); // subsumer → {subject}（CR1 反向：免全表扫描）
  const parents = new Map<string, Derivation>();
  const queue: string[] = [];

  const sOf = (a: string): Set<string> => {
    let s = S.get(a);
    if (!s) S.set(a, (s = new Set()));
    return s;
  };
  const xOf = (a: string): Set<string> => {
    let s = X.get(a);
    if (!s) X.set(a, (s = new Set()));
    return s;
  };

  const addS = (a: string, b: string, deriv: Derivation): boolean => {
    const s = sOf(a);
    if (s.has(b)) return false;
    s.add(b);
    let rev = revS.get(b);
    if (!rev) revS.set(b, (rev = new Set()));
    rev.add(a);
    const k = sKey(a, b);
    parents.set(k, deriv);
    queue.push(k);
    return true;
  };
  const addX = (a: string, role: string, filler: string, deriv: Derivation): boolean => {
    const s = xOf(a);
    const rf = `${role}|${filler}`;
    if (s.has(rf)) return false;
    s.add(rf);
    const k = xKey(a, role, filler);
    parents.set(k, deriv);
    (fillerIndex.get(filler) ?? fillerIndex.set(filler, []).get(filler)!).push([a, role]);
    queue.push(k);
    return true;
  };

  // INIT：自含非公理（不进 queue、无推导记录）；声明事实全部入队
  for (const id of axioms.conceptIds) sOf(id).add(id);
  for (const [a, b] of axioms.subPairs) addS(a, b, { rule: 'INIT', premises: [], axiom: axioms.axiomIds.get(sKey(a, b)) });
  for (const [a, role, f] of axioms.existentials) addX(a, role, f, { rule: 'INIT', premises: [], axiom: axioms.axiomIds.get(xKey(a, role, f)) });

  const disjointOf = new Map<string, Set<string>>();
  for (const [b1, b2] of axioms.disjointPairs) {
    if (!disjointOf.has(b1)) disjointOf.set(b1, new Set());
    if (!disjointOf.has(b2)) disjointOf.set(b2, new Set());
    disjointOf.get(b1)!.add(b2);
    disjointOf.get(b2)!.add(b1);
  }
  const disAxiom = (b1: string, b2: string): string | undefined =>
    axioms.axiomIds.get(`DIS:${b1 < b2 ? `${b1}|${b2}` : `${b2}|${b1}`}`);

  const chains = axioms.roleChains.map((c) => ({ roles: c.sub, sup: c.sup }));

  const checkCr2 = (a: string, newly: string): void => {
    for (const other of disjointOf.get(newly) ?? []) {
      if (other === newly || !sOf(a).has(other)) continue;
      const [b1, b2] = newly < other ? [newly, other] : [other, newly];
      addS(a, BOTTOM, { rule: 'CR2', premises: [sKey(a, b1), sKey(a, b2)], axiom: disAxiom(b1, b2) });
    }
  };

  /** 新事实 X:A|r|B 作为链的每一段参与 CR5（向两端/中段扩展） */
  const applyChain = (a: string, r: string, b: string): void => {
    for (const chain of chains) {
      const n = chain.roles.length;
      for (let pos = 0; pos < n; pos++) {
        if (chain.roles[pos] !== r) continue;
        if (n === 1) {
          addX(a, chain.sup, b, { rule: 'CR5', premises: [xKey(a, r, b)] });
          continue;
        }
        if (pos === 0) {
          // A—r0→B，需 B—r1→?
          for (const rf of xOf(b)) {
            const [r1, fB] = [rf.split('|')[0], rf.split('|').slice(1).join('|')];
            if (r1 !== chain.roles[1]) continue;
            if (n === 2) {
              addX(a, chain.sup, fB, { rule: 'CR5', premises: [xKey(a, r, b), xKey(b, r1, fB)] });
            } else {
              for (const rfC of xOf(fB)) {
                const [r2, fC] = [rfC.split('|')[0], rfC.split('|').slice(1).join('|')];
                if (r2 !== chain.roles[2]) continue;
                addX(a, chain.sup, fC, { rule: 'CR5', premises: [xKey(a, r, b), xKey(b, r1, fB), xKey(fB, r2, fC)] });
              }
            }
          }
        } else {
          // 需前驱段 X:P|r_{pos-1}|A（fillerIndex 反查），本事实为后段
          for (const [p, rPrev] of fillerIndex.get(a) ?? []) {
            if (rPrev !== chain.roles[pos - 1]) continue;
            if (pos === n - 1) {
              addX(p, chain.sup, b, { rule: 'CR5', premises: [xKey(p, rPrev, a), xKey(a, r, b)] });
            } else {
              // pos=1, n=3：还需 B—r2→?
              for (const rf of xOf(b)) {
                const [r2, fC] = [rf.split('|')[0], rf.split('|').slice(1).join('|')];
                if (r2 !== chain.roles[2]) continue;
                addX(p, chain.sup, fC, { rule: 'CR5', premises: [xKey(p, rPrev, a), xKey(a, r, b), xKey(b, r2, fC)] });
              }
            }
          }
        }
      }
    }
  };

  while (queue.length > 0) {
    const key = queue.shift()!;
    if (key.startsWith('S:')) {
      const [a, b] = parseSKey(key);
      // CR1 正向：S:A|B（新）× S:B|C（旧）
      for (const c of sOf(b)) addS(a, c, { rule: 'CR1', premises: [key, sKey(b, c)] });
      // CR1 反向：S:X|A（旧）× S:A|B（新）——revS 索引免全表扫描
      for (const x of revS.get(a) ?? []) {
        addS(x, b, { rule: 'CR1', premises: [sKey(x, a), key] });
      }
      if (b !== BOTTOM) checkCr2(a, b);
      // CR3 反向：X:Q|r|A（旧，filler=A）× S:A|B（新）→ X:Q|r|B
      for (const [q, r] of fillerIndex.get(a) ?? []) {
        addX(q, r, b, { rule: 'CR3', premises: [xKey(q, r, a), key] });
      }
    } else {
      const [a, r, b] = parseXKey(key);
      // CR3 正向：X:A|r|B（新）× S:B|C（旧）
      for (const c of sOf(b)) addX(a, r, c, { rule: 'CR3', premises: [key, sKey(b, c)] });
      // CR5：作为每一段参与角色链
      applyChain(a, r, b);
    }
  }

  // 序列化输出（确定性排序）
  const ancestors: Record<string, string[]> = {};
  for (const id of axioms.conceptIds) {
    const subs = [...(S.get(id) ?? [])].filter((x) => x !== id && x !== BOTTOM).sort();
    if (subs.length > 0) ancestors[id] = subs;
  }
  const existential: Record<string, Array<{ role: string; filler: string }>> = {};
  for (const id of axioms.conceptIds) {
    const facts = [...(X.get(id) ?? [])]
      .map((rf) => {
        const [role, filler] = [rf.split('|')[0], rf.split('|').slice(1).join('|')];
        return { role, filler };
      })
      .sort((x, y) => x.role.localeCompare(y.role) || x.filler.localeCompare(y.filler));
    if (facts.length > 0) existential[id] = facts;
  }
  const unsatisfiable = axioms.conceptIds.filter((id) => sOf(id).has(BOTTOM));
  const result: ElCompletionResult = {
    ancestors: Object.fromEntries(Object.entries(ancestors).sort(([a], [b]) => a.localeCompare(b))),
    existential: Object.fromEntries(Object.entries(existential).sort(([a], [b]) => a.localeCompare(b))),
    unsatisfiable,
    factCount: parents.size,
  };
  return { result, parents };
}

/**
 * 推导回溯：fact key → 来源公理集（递归展开 premises 至 INIT；记忆化）。
 * 得到的是该 fact 的一个确定性推导的全部 INIT 公理（推导树共享子推导自动去重）。
 */
export function explainFact(parents: Map<string, Derivation>, factKey: string, limit = 10000): string[] {
  const out = new Set<string>();
  const memo = new Map<string, string[]>();
  const visit = (k: string, budget: { left: number }): string[] => {
    const hit = memo.get(k);
    if (hit) {
      for (const a of hit) out.add(a);
      return hit;
    }
    if (budget.left-- <= 0) return [];
    const deriv = parents.get(k);
    if (!deriv) return [];
    const acc = new Set<string>();
    if (deriv.axiom) acc.add(deriv.axiom);
    for (const p of deriv.premises) {
      for (const a of visit(p, budget)) acc.add(a);
    }
    const arr = [...acc].sort();
    memo.set(k, arr);
    for (const a of arr) out.add(a);
    return arr;
  };
  visit(factKey, { left: limit });
  return [...out].sort();
}
