/**
 * 完整性约束层 IC（SPEC §4.8 双世界分层之 CW 面）：
 * 是确定性校验不是推理——与 OWA 不矛盾；违反即报并附 justification 最小公理集。
 * 检查项：不相交冲突 / taxonomy 环 / 角色环 / 悬空引用 / 重复标签 / 角色链未知。
 * 纯函数零 IO；输出确定性排序。
 */
import { normalizeLabel } from '../../graph/diffKnowledgeGraphs.js';
import type { TboxConcept, TboxIcViolation, TboxRole } from '../kbTypes.js';
import { normalizeTbox, type RawTboxAxioms } from './elNormalizer.js';
import { completeTbox, type ElCompletionOutput } from './elCompletion.js';
import {
  extractDisjointJustification,
  extractRoleCycleJustification,
  extractTaxonomyCycleJustification,
} from './justificationExtractor.js';

export interface TboxIcInput {
  axioms: RawTboxAxioms;
  completion: ElCompletionOutput;
  concepts: readonly TboxConcept[];
}

export function validateTboxConstraints(input: TboxIcInput): TboxIcViolation[] {
  const violations: TboxIcViolation[] = [];
  const { axioms, completion, concepts } = input;
  const { result, parents } = completion;
  const committed = concepts.filter((c) => c.status === 'committed');
  const committedIds = new Set(committed.map((c) => c.id));

  // ① 不相交冲突（不可满足概念）：⊥ 推导链必含 ax-dis-*
  for (const id of result.unsatisfiable) {
    violations.push({
      id: `ic-disjointConflict-${id}`,
      kind: 'disjointConflict',
      subject: id,
      detail: `概念 ${id} 同时归类到不相交分支（⊥∈S）`,
      justification: extractDisjointJustification(parents, id),
    });
  }

  // ② taxonomy 环（A⇄B 双向归类；a<b 去重）
  for (const a of axioms.conceptIds) {
    for (const b of result.ancestors[a] ?? []) {
      if (a >= b) continue;
      if (!(result.ancestors[b] ?? []).includes(a)) continue;
      violations.push({
        id: `ic-taxonomyCycle-${a}-${b}`,
        kind: 'taxonomyCycle',
        subject: `${a}|${b}`,
        detail: `is-a 环：${a}⊑…⊑${b} 且 ${b}⊑…⊑${a}（两概念应合并或断开一条公理）`,
        justification: extractTaxonomyCycleJustification(parents, a, b),
      });
    }
  }

  // ③ 角色环：X(A)∋(r,A) 且 r 为自环链角色（传递角色 r∘r⊑r）
  const cyclicRoles = new Set(axioms.roleChains.filter((c) => c.sub.length >= 2 && c.sub[0] === c.sup).map((c) => c.sup));
  for (const [id, facts] of Object.entries(result.existential)) {
    for (const f of facts) {
      if (f.filler !== id || !cyclicRoles.has(f.role)) continue;
      violations.push({
        id: `ic-roleCycle-${id}-${f.role}`,
        kind: 'roleCycle',
        subject: id,
        detail: `角色环：${id}⊑∃${f.role}.${id}（${f.role} 为传递角色，结构矛盾）`,
        justification: extractRoleCycleJustification(parents, id, f.role),
      });
    }
  }

  // ④ 悬空引用 / 自指上位 / ⑤ 角色链未知（normalizer lint 承袭，id 带序去重）
  axioms.lintErrors.forEach((e, idx) => {
    if (e.kind === 'roleChainUnknown') {
      violations.push({
        id: `ic-roleChainUnknown-${e.subject}-${idx}`,
        kind: 'roleChainUnknown',
        subject: e.subject,
        detail: e.detail,
        justification: [],
      });
      return;
    }
    violations.push({
      id: `ic-danglingRef-${e.subject}-${idx}`,
      kind: 'danglingRef',
      subject: e.subject,
      detail: e.detail,
      justification: [],
    });
  });

  // ⑥ 重复标签/别名（committed 内归一化碰撞；|owner|id| 去重）
  const labelOwner = new Map<string, string>();
  const dupSeen = new Set<string>();
  for (const c of [...committed].sort((a, b) => a.id.localeCompare(b.id))) {
    const names = [c.label, ...(c.aliases ?? [])].map((s) => normalizeLabel(s)).filter((s) => s.length >= 2);
    for (const n of names) {
      const owner = labelOwner.get(n);
      if (!owner) {
        labelOwner.set(n, c.id);
        continue;
      }
      if (owner === c.id || dupSeen.has(`${owner}|${c.id}`)) continue;
      dupSeen.add(`${owner}|${c.id}`);
      violations.push({
        id: `ic-duplicateLabel-${owner}-${c.id}`,
        kind: 'duplicateLabel',
        subject: `${owner}|${c.id}`,
        detail: `归一化标签/别名碰撞："${n}"（${owner} 与 ${c.id}）——概念归并候选`,
        justification: [],
      });
    }
  }

  // ⑦ 闭包与 committed 一致性（防序列化漂移）
  for (const [id, ups] of Object.entries(result.ancestors)) {
    if (!committedIds.has(id)) {
      violations.push({ id: `ic-danglingRef-closure-${id}`, kind: 'danglingRef', subject: id, detail: `闭包含非 committed 概念 ${id}`, justification: [] });
      continue;
    }
    for (const u of ups) {
      if (!committedIds.has(u)) {
        violations.push({ id: `ic-danglingRef-closure-${id}-${u}`, kind: 'danglingRef', subject: id, detail: `闭包祖先 ${u} 非 committed`, justification: [] });
      }
    }
  }

  return violations.sort((a, b) => a.id.localeCompare(b.id));
}

/** 便捷入口：规范化 → completion → IC 三步（构建期与 staging 沙箱共用同一路径） */
export function runTboxPipeline(
  concepts: readonly TboxConcept[],
  roles: readonly TboxRole[],
): {
  axioms: RawTboxAxioms;
  completion: ElCompletionOutput;
  violations: TboxIcViolation[];
} {
  const axioms = normalizeTbox(concepts, roles);
  const completion = completeTbox(axioms);
  const violations = validateTboxConstraints({ axioms, completion, concepts });
  return { axioms, completion, violations };
}
