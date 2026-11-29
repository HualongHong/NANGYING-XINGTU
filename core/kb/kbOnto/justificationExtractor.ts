/**
 * 最小冲突公理集提取（SPEC §4.8 不一致防线）：
 * 不相交冲突 / taxonomy 环 / 角色环 → justification（来源公理 id 集，确定性排序）。
 * 定位修复，不全局爆炸——产出直接进 icViolations 与复核队列。
 * EL⊥ 中不可满足唯一来源是不相交公理：⊥ 事实的推导链必含 ax-dis-*，回溯即得最小集。
 */
import { BOTTOM } from './elNormalizer.js';
import { explainFact, sKey, xKey, type Derivation } from './elCompletion.js';

type Parents = Map<string, Derivation>;

/** 不相交冲突：回溯 ⊥ 事实推导链（CR2 直接前提两条归类链 + ax-dis；经 CR1 传播则含传播链） */
export function extractDisjointJustification(parents: Parents, conceptId: string): string[] {
  return explainFact(parents, sKey(conceptId, BOTTOM));
}

/** taxonomy 环：A⇄B 双向归类链公理并集 */
export function extractTaxonomyCycleJustification(parents: Parents, a: string, b: string): string[] {
  const out = new Set<string>();
  for (const x of explainFact(parents, sKey(a, b))) out.add(x);
  for (const x of explainFact(parents, sKey(b, a))) out.add(x);
  return [...out].sort();
}

/** 角色环：X(A)∋(r,A) 的存在限制推导公理 */
export function extractRoleCycleJustification(parents: Parents, conceptId: string, role: string): string[] {
  return explainFact(parents, xKey(conceptId, role, conceptId));
}
