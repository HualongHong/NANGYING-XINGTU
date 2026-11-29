/**
 * TBox 公理规范化（SPEC §4.8 EL-TBox，EL++ 片段）。
 * 把声明式概念/角色输入 flatten 为 completion 标准形事实（NF1–NF4 + 角色链），
 * 每条公理分配确定性 id（justificationExtractor 回溯用）。
 * 纯 TS 零 IO；同输入同输出（全部排序去重）。
 */
import type { TboxConcept, TboxRole } from '../kbTypes.js';

export const BOTTOM = '⊥';

/** 规范化后的事实集（completion 输入） */
export interface RawTboxAxioms {
  /** A ⊑ B（is-a；含角色层级 r⊑s 不在此列） */
  subPairs: Array<[string, string]>;
  /** A ⊓ B ⊑ ⊥（不相交；EL⊥ 片段） */
  disjointPairs: Array<[string, string]>;
  /** A ⊑ ∃r.F */
  existentials: Array<[string, string, string]>;
  /** 角色链 r1∘…∘rn ⊑ s（含传递角色 r∘r⊑r、角色层级 r⊑s 的 n=1 形） */
  roleChains: Array<{ sub: string[]; sup: string }>;
  /** 全部 committed 概念 id（确定性排序） */
  conceptIds: string[];
  /** 已声明角色名 */
  roleNames: Set<string>;
  /** fact key → 来源公理 id（S:A|B / X:A|r|F / DIS:A|B / CHAIN:json） */
  axiomIds: Map<string, string>;
  /** CW lint：悬空引用等（进 icValidator 的 danglingRef/roleChainUnknown） */
  lintErrors: Array<{ kind: 'danglingRef' | 'roleChainUnknown' | 'selfParent'; subject: string; detail: string }>;
}

/** 确定性字符串哈希（与 build 模块同算法，保证跨模块一致） */
export function stableHash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

function pushUnique<T>(arr: T[], item: T, key: (x: T) => string): void {
  const k = key(item);
  if (!arr.some((x) => key(x) === k)) arr.push(item);
}

/**
 * 规范化：committed 概念才产生公理（staging 永不进推理面，SPEC §4.8 铁律）。
 * 排序口径：所有事实按内容字典序排——completion 的 fixpoint 结果与输入顺序无关。
 */
export function normalizeTbox(concepts: readonly TboxConcept[], roles: readonly TboxRole[]): RawTboxAxioms {
  const committed = concepts.filter((c) => c.status === 'committed');
  const conceptIds = committed.map((c) => c.id).sort();
  const conceptSet = new Set(conceptIds);
  const roleNames = new Set(roles.map((r) => r.name));
  const out: RawTboxAxioms = {
    subPairs: [],
    disjointPairs: [],
    existentials: [],
    roleChains: [],
    conceptIds,
    roleNames,
    axiomIds: new Map(),
    lintErrors: [],
  };

  for (const c of [...committed].sort((a, b) => a.id.localeCompare(b.id))) {
    for (const p of [...(c.parents ?? [])].sort()) {
      if (p === c.id) {
        out.lintErrors.push({ kind: 'selfParent', subject: c.id, detail: `自指上位 ${p}（A⊑A 无信息，忽略）` });
        continue;
      }
      if (!conceptSet.has(p)) {
        out.lintErrors.push({ kind: 'danglingRef', subject: c.id, detail: `上位 ${p} 不在 committed 概念中` });
        continue;
      }
      pushUnique(out.subPairs, [c.id, p], (x) => `${x[0]}|${x[1]}`);
      out.axiomIds.set(`S:${c.id}|${p}`, `ax-sub-${c.id}-${p}`);
    }
    for (const d of [...(c.disjointWith ?? [])].sort()) {
      if (!conceptSet.has(d)) {
        out.lintErrors.push({ kind: 'danglingRef', subject: c.id, detail: `不相交对象 ${d} 不在 committed 概念中` });
        continue;
      }
      const pair: [string, string] = c.id < d ? [c.id, d] : [d, c.id];
      pushUnique(out.disjointPairs, pair, (x) => `${x[0]}|${x[1]}`);
      out.axiomIds.set(`DIS:${pair[0]}|${pair[1]}`, `ax-dis-${pair[0]}-${pair[1]}`);
    }
    for (const ex of [...(c.existential ?? [])].sort((a, b) => a.role.localeCompare(b.role) || a.filler.localeCompare(b.filler))) {
      if (!roleNames.has(ex.role)) {
        out.lintErrors.push({ kind: 'danglingRef', subject: c.id, detail: `存在限制角色 ${ex.role} 未声明` });
        continue;
      }
      if (!conceptSet.has(ex.filler)) {
        out.lintErrors.push({ kind: 'danglingRef', subject: c.id, detail: `存在限制填充 ${ex.filler} 不在 committed 概念中` });
        continue;
      }
      pushUnique(out.existentials, [c.id, ex.role, ex.filler], (x) => `${x[0]}|${x[1]}|${x[2]}`);
      out.axiomIds.set(`X:${c.id}|${ex.role}|${ex.filler}`, `ax-ex-${c.id}-${ex.role}-${ex.filler}`);
    }
  }

  for (const r of [...roles].sort((a, b) => a.name.localeCompare(b.name))) {
    if (r.transitive) {
      pushUnique(out.roleChains, { sub: [r.name, r.name], sup: r.name }, (x) => `${x.sub.join('∘')}⊑${x.sup}`);
      out.axiomIds.set(`CHAIN:${JSON.stringify([r.name, r.name])}->${r.name}`, `ax-trans-${r.name}`);
    }
    if (r.chain) {
      const subs = [...r.chain.sub].sort();
      for (const s of subs) {
        if (!roleNames.has(s)) {
          out.lintErrors.push({ kind: 'roleChainUnknown', subject: r.name, detail: `角色链引用未声明角色 ${s}` });
        }
      }
      if (!roleNames.has(r.chain.super)) {
        out.lintErrors.push({ kind: 'roleChainUnknown', subject: r.name, detail: `角色链上上位 ${r.chain.super} 未声明` });
        continue;
      }
      if (subs.some((s) => !roleNames.has(s))) continue;
      if (subs.length < 1 || subs.length > 3) {
        out.lintErrors.push({ kind: 'roleChainUnknown', subject: r.name, detail: `角色链长度 ${subs.length} 超界（1..3）` });
        continue;
      }
      pushUnique(out.roleChains, { sub: subs, sup: r.chain.super }, (x) => `${x.sub.join('∘')}⊑${x.sup}`);
      out.axiomIds.set(`CHAIN:${JSON.stringify(subs)}->${r.chain.super}`, `ax-chain-${subs.join('.')}-${r.chain.super}`);
    }
  }

  out.subPairs.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  out.disjointPairs.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  out.existentials.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]) || a[2].localeCompare(b[2]));
  out.roleChains.sort((a, b) => a.sub.join(',').localeCompare(b.sub.join(',')) || a.sup.localeCompare(b.sup));
  return out;
}

/** 公理内容哈希：输入未变则闭包不重演（SPEC §4.8 增量纪律） */
export function axiomHashOf(axioms: RawTboxAxioms): string {
  const keys = [...axioms.axiomIds.keys()].sort();
  return stableHash(keys.join(';'));
}
