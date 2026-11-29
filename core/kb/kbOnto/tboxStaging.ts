/**
 * TBox staging 工作流（SPEC §4.8 铁律 1：脏数据永不直达公理）：
 *   propose  确定性预校验（标签/上位/不相交/角色/重复）→ staging 队列
 *   suggest  沙箱 completion（committed ∪ {本项}）→ 建议上位 + 冲突预警（非公理）
 *   confirm  人工确认 → committed，重算闭包与 IC
 *   reject   拒绝 → 移出队列
 * 纯函数零 IO：每次返回新的 KbOntology（staging 队列持久化在 artifact 内）。
 */
import { normalizeLabel } from '../../graph/diffKnowledgeGraphs.js';
import type { KbOntology, TboxConcept, TboxProvenance, TboxRole, TboxStagingEntry } from '../kbTypes.js';
import { TBOX_LIMITS } from '../kbSchema.js';
import { stableHash } from './elNormalizer.js';
import { runTboxPipeline } from './icValidator.js';

export interface TboxProposalInput {
  label: string;
  aliases?: string[];
  parents?: string[];
  disjointWith?: string[];
  existential?: Array<{ role: string; filler: string }>;
  provenance?: TboxProvenance;
}

export type StagingResult = { ok: true; entry: TboxStagingEntry; ontology: KbOntology } | { ok: false; error: string };

function committedLabels(onto: KbOntology): Map<string, string> {
  const map = new Map<string, string>();
  for (const c of onto.concepts) {
    for (const n of [c.label, ...c.aliases].map((s) => normalizeLabel(s)).filter((s) => s.length >= 2)) {
      if (!map.has(n)) map.set(n, c.id);
    }
  }
  return map;
}

/** 确定性预校验（不跑推理；沙箱建议归 suggest） */
function precheck(onto: KbOntology, p: TboxProposalInput): string | null {
  if (typeof p.label !== 'string' || normalizeLabel(p.label).length < 2) return '标签为空或过短（归一化后 <2 字符）';
  if (onto.concepts.length >= TBOX_LIMITS.maxConcepts) return `committed 概念超上限 ${TBOX_LIMITS.maxConcepts}`;
  if (onto.staging.length >= TBOX_LIMITS.maxStaging) return `staging 队列超上限 ${TBOX_LIMITS.maxStaging}`;
  const names = [p.label, ...(p.aliases ?? [])].map((s) => normalizeLabel(s)).filter((s) => s.length >= 2);
  if (new Set(names).size !== names.length) return '标签与别名归一化后内部重复';
  const existing = committedLabels(onto);
  const stagingNames = new Set(onto.staging.flatMap((s) => [s.label, ...s.aliases].map((x) => normalizeLabel(x))));
  for (const n of names) {
    if (existing.has(n)) return `与 committed 概念 ${existing.get(n)} 标签/别名碰撞`;
    if (stagingNames.has(n)) return '与 staging 队列中已有提案碰撞';
  }
  const committedIds = new Set(onto.concepts.map((c) => c.id));
  for (const par of p.parents ?? []) {
    if (!committedIds.has(par)) return `上位 ${par} 不在 committed 概念中（staging 概念不能作上位）`;
  }
  for (const d of p.disjointWith ?? []) {
    if (!committedIds.has(d)) return `不相交对象 ${d} 不在 committed 概念中`;
  }
  const roleNames = new Set(onto.roles.map((r) => r.name));
  for (const ex of p.existential ?? []) {
    if (!roleNames.has(ex.role)) return `角色 ${ex.role} 未声明`;
    if (!committedIds.has(ex.filler)) return `存在限制填充 ${ex.filler} 不在 committed 概念中`;
  }
  const parentSet = new Set(p.parents ?? []);
  for (const d of p.disjointWith ?? []) {
    if (parentSet.has(d)) return `不相交对象 ${d} 同时声明为上位（直接矛盾）`;
  }
  return null;
}

/** propose：幂等先行（同内容同 id 直接返回），再走预校验 */
export function proposeStaging(onto: KbOntology, p: TboxProposalInput): StagingResult {
  const norm = normalizeLabel(p.label ?? '');
  const id = `tcon-stg-${stableHash(`${norm}|${(p.parents ?? []).sort().join(',')}`)}`;
  const existing = onto.staging.find((s) => s.id === id);
  if (existing) return { ok: true, entry: existing, ontology: onto };
  const error = precheck(onto, p);
  if (error) return { ok: false, error };
  const entry: TboxStagingEntry = {
    id,
    label: p.label.trim(),
    aliases: (p.aliases ?? []).filter((a) => typeof a === 'string' && a.trim() !== ''),
    parents: [...(p.parents ?? [])].sort(),
    disjointWith: p.disjointWith ? [...p.disjointWith].sort() : undefined,
    existential: p.existential ? p.existential.map((e) => ({ ...e })) : undefined,
    status: 'staging',
    provenance: p.provenance ?? 'llm',
  };
  return { ok: true, entry, ontology: { ...onto, staging: [...onto.staging, entry].sort((a, b) => a.id.localeCompare(b.id)) } };
}

/** suggest：沙箱 completion——committed ∪ {本项}，产出建议上位与冲突预警（不写公理） */
export function suggestStaging(
  onto: KbOntology,
  stagingId: string,
): { ok: true; suggestions: NonNullable<TboxStagingEntry['suggestions']> } | { ok: false; error: string } {
  const entry = onto.staging.find((s) => s.id === stagingId);
  if (!entry) return { ok: false, error: `staging 项不存在：${stagingId}` };
  const sandbox: TboxConcept = { ...entry, status: 'committed' };
  const { axioms, completion, violations } = runTboxPipeline([...onto.concepts, sandbox], onto.roles);
  const ancestors = axioms.conceptIds.includes(stagingId) ? (completion.result.ancestors[stagingId] ?? []) : [];
  const committedSet = new Set(onto.concepts.map((c) => c.id));
  // 建议上位：committed 祖先中"最近"者（无其他 committed 祖先介于其间）
  const committedAncestors = ancestors.filter((a) => committedSet.has(a));
  const predictedParents = committedAncestors.filter(
    (a) => !committedAncestors.some((m) => m !== a && (completion.result.ancestors[a] ?? []).includes(m)),
  );
  const conflicts = violations
    .filter((v) => v.subject.includes(stagingId) || v.subject.split('|').includes(stagingId))
    .map((v) => v.id);
  return { ok: true, suggestions: { ancestors, predictedParents: [...new Set(predictedParents)].sort(), conflicts: [...new Set(conflicts)].sort() } };
}

/** confirm：人工确认转正（可修正上位），重算闭包与 IC；转正后 staging 项移除 */
export function confirmStaging(
  onto: KbOntology,
  stagingId: string,
  opts?: { parents?: string[]; committedAt?: string },
): { ok: true; ontology: KbOntology } | { ok: false; error: string } {
  const entry = onto.staging.find((s) => s.id === stagingId);
  if (!entry) return { ok: false, error: `staging 项不存在：${stagingId}` };
  const committed: TboxConcept = {
    ...entry,
    parents: opts?.parents ? [...opts.parents].sort() : entry.parents,
    status: 'committed',
    provenance: 'human',
    committedAt: opts?.committedAt ?? new Date().toISOString(),
  };
  const concepts = [...onto.concepts.filter((c) => c.id !== committed.id), committed].sort((a, b) => a.id.localeCompare(b.id));
  const { axioms, completion, violations } = runTboxPipeline(concepts, onto.roles);
  const closure = {
    ancestors: completion.result.ancestors,
    existential: completion.result.existential,
    computedAt: opts?.committedAt ?? new Date().toISOString(),
    axiomHash: stableHash([...axioms.axiomIds.keys()].sort().join(';')),
  };
  return {
    ok: true,
    ontology: {
      ...onto,
      concepts,
      staging: onto.staging.filter((s) => s.id !== stagingId),
      closure,
      icViolations: violations,
      stats: { committed: concepts.length, staging: onto.staging.length - 1, axioms: axioms.axiomIds.size },
    },
  };
}

/** reject：拒绝并移出队列（记录 reviewedAt 后丢弃——队列只保留待办） */
export function rejectStaging(onto: KbOntology, stagingId: string): { ok: true; ontology: KbOntology } | { ok: false; error: string } {
  const entry = onto.staging.find((s) => s.id === stagingId);
  if (!entry) return { ok: false, error: `staging 项不存在：${stagingId}` };
  return {
    ok: true,
    ontology: { ...onto, staging: onto.staging.filter((s) => s.id !== stagingId), stats: { ...onto.stats, staging: onto.stats.staging - 1 } },
  };
}

/** 角色合并（去重：同名同链视为同一声明） */
export function mergeRoles(base: readonly TboxRole[], extra: readonly TboxRole[]): TboxRole[] {
  const seen = new Set<string>();
  const out: TboxRole[] = [];
  for (const r of [...base, ...extra]) {
    const key = `${r.name}|${JSON.stringify(r.chain ?? null)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...r });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
