/**
 * R25c EL-TBox 本体推理层测试（SPEC §4.8/§7 金标准）：
 * 单元（normalizer/completion/IC/justification/staging）+ 构建集成 + retrieve/reason 消费回归。
 * 覆盖：CR1–CR5、确定性、不相交/环检测与最小公理集、staging 工作流、别名扩展、
 * isAExpand、FIND 双向粒度对齐（实测 reason 0 命中根因回归）。
 */
import { describe, expect, it } from 'vitest';
import { normalizeTbox, axiomHashOf, stableHash } from '../core/kb/kbOnto/elNormalizer.js';
import { completeTbox, explainFact, sKey, xKey } from '../core/kb/kbOnto/elCompletion.js';
import { validateTboxConstraints, runTboxPipeline } from '../core/kb/kbOnto/icValidator.js';
import { proposeStaging, suggestStaging, confirmStaging, rejectStaging } from '../core/kb/kbOnto/tboxStaging.js';
import { buildTeachingKnowledgeBase, validateTeachingKnowledgeBase, type KbTboxBuildInput } from '../core/kb/buildTeachingKnowledgeBase.js';
import { kbRetrieve } from '../core/kb/kbRetrieve.js';
import { executeLogicalForm } from '../core/kb/kbReason/lfExecutor.js';
import type { TboxConcept, TboxRole, TeachingKnowledgeBase } from '../core/kb/kbTypes.js';
import type { CourseKnowledgeGraph } from '../core/graph/extractKnowledgeGraph.js';
import type { ParseCourseMaterialOutput } from '../core/nlp/parseCourseMaterial.js';

const ROLES: TboxRole[] = [
  { name: 'prerequisite-of', transitive: true },
  { name: 'part-of', transitive: true },
  { name: 'located-in' },
  { name: 'related-to' },
  { name: 'located-in', chain: { sub: ['located-in', 'part-of'], super: 'located-in' } },
];

function tcon(id: string, label: string, extra: Partial<TboxConcept> = {}): TboxConcept {
  return { id, label, aliases: [], parents: [], status: 'committed', provenance: 'human', ...extra };
}

describe('elNormalizer：公理规范化', () => {
  it('提取三类公理并分配确定性 axiom id（排序去重）', () => {
    const axioms = normalizeTbox(
      [
        tcon('t-b', 'B', { parents: ['t-a'] }),
        tcon('t-a', 'A'),
        tcon('t-x', 'X', { parents: ['t-b'], disjointWith: ['t-y'], existential: [{ role: 'part-of', filler: 't-a' }] }),
        tcon('t-y', 'Y'),
      ],
      ROLES,
    );
    expect(axioms.subPairs).toEqual([['t-b', 't-a'], ['t-x', 't-b']]);
    expect(axioms.disjointPairs).toEqual([['t-x', 't-y']]);
    expect(axioms.existentials).toEqual([['t-x', 'part-of', 't-a']]);
    expect(axioms.axiomIds.get('S:t-x|t-b')).toBe('ax-sub-t-x-t-b');
    expect(axioms.axiomIds.get('DIS:t-x|t-y')).toBe('ax-dis-t-x-t-y');
    expect(axioms.axiomIds.get('X:t-x|part-of|t-a')).toBe('ax-ex-t-x-part-of-t-a');
    // 传递角色自动补链 r∘r⊑r
    expect(axioms.roleChains).toContainEqual({ sub: ['part-of', 'part-of'], sup: 'part-of' });
    expect(axioms.lintErrors).toEqual([]);
  });

  it('lint：悬空上位 / 自指 / 未知角色（进 IC 的 danglingRef）', () => {
    const axioms = normalizeTbox(
      [tcon('t-a', 'A', { parents: ['t-a', 't-missing'], existential: [{ role: 'nope', filler: 't-a' }] })],
      [],
    );
    expect(axioms.subPairs).toEqual([]);
    expect(axioms.lintErrors.map((e) => e.kind)).toEqual(['selfParent', 'danglingRef', 'danglingRef']);
  });

  it('axiomHash：同公理集同哈希（增量重演承袭判据）', () => {
    const cs = [tcon('t-a', 'A'), tcon('t-b', 'B', { parents: ['t-a'] })];
    expect(axiomHashOf(normalizeTbox(cs, ROLES))).toBe(axiomHashOf(normalizeTbox([...cs].reverse(), [...ROLES].reverse())));
  });
});

describe('elCompletion：CR1–CR5 饱和', () => {
  it('CR1：is-a 传递闭包', () => {
    const { completion } = runTboxPipeline(
      [tcon('t-a', 'A'), tcon('t-b', 'B', { parents: ['t-a'] }), tcon('t-c', 'C', { parents: ['t-b'] })],
      [],
    );
    expect(completion.result.ancestors['t-c']).toEqual(['t-a', 't-b']);
    expect(completion.result.ancestors['t-a']).toBeUndefined();
  });

  it('确定性：公理乱序输入 → 同闭包（深等）', () => {
    const cs = () => [
      tcon('t-a', 'A'),
      tcon('t-b', 'B', { parents: ['t-a'] }),
      tcon('t-c', 'C', { parents: ['t-b'] }),
      tcon('t-d', 'D', { parents: ['t-c'], existential: [{ role: 'part-of', filler: 't-a' }] }),
    ];
    const r1 = runTboxPipeline(cs(), ROLES);
    const r2 = runTboxPipeline([...cs()].reverse(), [...ROLES].reverse());
    expect(r2.completion.result).toEqual(r1.completion.result);
  });

  it('CR3：角色填充随 is-a 扩展（A⊑∃r.B, B⊑C → A⊑∃r.C）', () => {
    const { completion } = runTboxPipeline(
      [
        tcon('t-a', 'A', { existential: [{ role: 'part-of', filler: 't-b' }] }),
        tcon('t-b', 'B', { parents: ['t-c'] }),
        tcon('t-c', 'C'),
      ],
      ROLES,
    );
    expect(completion.result.existential['t-a']).toContainEqual({ role: 'part-of', filler: 't-c' });
  });

  it('CR5：角色链（类囊体 located-in 叶绿体 part-of 细胞 → located-in 细胞）', () => {
    const { completion } = runTboxPipeline(
      [
        tcon('t-gr', '类囊体', { existential: [{ role: 'located-in', filler: 't-ch' }] }),
        tcon('t-ch', '叶绿体', { existential: [{ role: 'part-of', filler: 't-cell' }] }),
        tcon('t-cell', '细胞'),
      ],
      ROLES,
    );
    expect(completion.result.existential['t-gr']).toContainEqual({ role: 'located-in', filler: 't-cell' });
  });

  it('CR5：传递角色 r∘r⊑r 两段传播', () => {
    const { completion } = runTboxPipeline(
      [
        tcon('t-o', '器官', { existential: [{ role: 'part-of', filler: 't-sys' }] }),
        tcon('t-t', '组织', { existential: [{ role: 'part-of', filler: 't-o' }] }),
        tcon('t-sys', '系统'),
      ],
      ROLES,
    );
    expect(completion.result.existential['t-t']).toContainEqual({ role: 'part-of', filler: 't-sys' });
  });
});

describe('IC + justification：不一致定位（不全局爆炸）', () => {
  it('CR2 不相交冲突：⊥∈S，justification 含 ax-dis 与两条归类链', () => {
    const concepts = [
      tcon('t-anim', '动物', { disjointWith: ['t-plant'] }),
      tcon('t-plant', '植物'),
      tcon('t-x', 'X', { parents: ['t-anim', 't-plant'] }),
    ];
    const { completion, violations } = runTboxPipeline(concepts, ROLES);
    expect(completion.result.unsatisfiable).toEqual(['t-x']);
    const v = violations.find((x) => x.kind === 'disjointConflict');
    expect(v).toBeDefined();
    expect(v!.justification).toContain('ax-dis-t-anim-t-plant');
    expect(v!.justification).toContain('ax-sub-t-x-t-anim');
    expect(v!.justification).toContain('ax-sub-t-x-t-plant');
  });

  it('⊥ 经 CR1 向上传播（子概念连带不可满足，推导链含传播公理）', () => {
    const concepts = [
      tcon('t-anim', '动物'),
      tcon('t-plant', '植物', { disjointWith: ['t-anim'] }),
      tcon('t-x', 'X', { parents: ['t-anim', 't-plant'] }),
      tcon('t-y', 'Y', { parents: ['t-x'] }),
    ];
    const { completion, violations } = runTboxPipeline(concepts, ROLES);
    expect(completion.result.unsatisfiable.sort()).toEqual(['t-x', 't-y']);
    const vy = violations.find((x) => x.kind === 'disjointConflict' && x.subject === 't-y');
    expect(vy!.justification).toContain('ax-sub-t-y-t-x');
    expect(vy!.justification).toContain('ax-dis-t-anim-t-plant');
  });

  it('taxonomy 环：A⇄B 双向归类检测 + 环路径公理', () => {
    const concepts = [tcon('tM', 'M', { parents: ['tN'] }), tcon('tN', 'N', { parents: ['tM'] })];
    const { violations } = runTboxPipeline(concepts, ROLES);
    const v = violations.find((x) => x.kind === 'taxonomyCycle');
    expect(v).toBeDefined();
    expect(v!.subject).toBe('tM|tN');
    expect(v!.justification).toContain('ax-sub-tM-tN');
    expect(v!.justification).toContain('ax-sub-tN-tM');
  });

  it('角色环：A⊑∃part-of.B 且 B⊑∃part-of.A → X(A)∋(part-of,A)', () => {
    const concepts = [
      tcon('tP', 'P', { existential: [{ role: 'part-of', filler: 'tQ' }] }),
      tcon('tQ', 'Q', { existential: [{ role: 'part-of', filler: 'tP' }] }),
    ];
    const { completion, violations } = runTboxPipeline(concepts, ROLES);
    expect(completion.result.existential['tP']).toContainEqual({ role: 'part-of', filler: 'tP' });
    const v = violations.find((x) => x.kind === 'roleCycle' && x.subject === 'tP');
    expect(v).toBeDefined();
    expect(v!.justification).toContain('ax-ex-tP-part-of-tQ');
    expect(v!.justification).toContain('ax-ex-tQ-part-of-tP');
  });

  it('重复标签：归一化碰撞报概念归并候选', () => {
    const cs = [tcon('t-a1', '生态', { aliases: ['生态学'] }), tcon('t-a2', 'Ecology', { aliases: ['生态 学'] })];
    const { violations } = runTboxPipeline(cs, ROLES);
    const v = violations.find((x) => x.kind === 'duplicateLabel');
    expect(v).toBeDefined();
    expect(v!.subject).toBe('t-a1|t-a2');
  });

  it('干净 TBox 零违反', () => {
    const { violations } = runTboxPipeline(
      [tcon('t-a', 'A'), tcon('t-b', 'B', { parents: ['t-a'] }), tcon('t-c', 'C', { parents: ['t-b'] })],
      ROLES,
    );
    expect(violations).toEqual([]);
  });
});

describe('tboxStaging：propose→suggest→confirm/reject', () => {
  const base = (): import('../core/kb/kbTypes.js').KbOntology => ({
    schemaVersion: '1.0',
    roles: ROLES,
    concepts: [tcon('t-photo', '光合作用')],
    staging: [],
    closure: null,
    icViolations: [],
    conceptMap: {},
    stats: { committed: 1, staging: 0, axioms: 0 },
  });

  it('propose：入队成功 + 重复 propose 幂等（同 id 同队列）', () => {
    let onto = base();
    const r1 = proposeStaging(onto, { label: '光反应', parents: ['t-photo'], provenance: 'llm' });
    if (!r1.ok) throw new Error(r1.error);
    onto = r1.ontology;
    expect(onto.staging).toHaveLength(1);
    expect(onto.staging[0].provenance).toBe('llm');
    const r2 = proposeStaging(onto, { label: '光反应', parents: ['t-photo'] });
    if (!r2.ok) throw new Error(r2.error);
    expect(r2.ontology.staging).toHaveLength(1);
    expect(r2.entry.id).toBe(onto.staging[0].id);
  });

  it('propose 拒绝：与 committed 标签碰撞 / 未知上位', () => {
    const onto = base();
    expect(proposeStaging(onto, { label: '光合作用' }).ok).toBe(false);
    const bad = proposeStaging(onto, { label: '待定概念', parents: ['t-nope'] });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('不在 committed');
  });

  it('suggest：沙箱建议上位 + 不相交冲突预警（不写公理）', () => {
    let onto = {
      ...base(),
      concepts: [...base().concepts, tcon('t-anim', '动物'), tcon('t-plant', '植物', { disjointWith: ['t-anim'] })],
    };
    const ok1 = proposeStaging(onto, { label: '光反应', parents: ['t-photo'] });
    if (!ok1.ok) throw new Error(ok1.error);
    onto = ok1.ontology;
    const sid = onto.staging[0].id;
    const sg = suggestStaging(onto, sid);
    if (!sg.ok) throw new Error(sg.error);
    expect(sg.suggestions.ancestors).toContain('t-photo');
    expect(sg.suggestions.predictedParents).toContain('t-photo');
    expect(sg.suggestions.conflicts).toEqual([]);
    expect(onto.concepts.find((c) => c.id === sid)).toBeUndefined(); // 沙箱非公理
    // 冲突提案：同时归类到不相交分支
    const ok2 = proposeStaging(onto, { label: '怪物', parents: ['t-anim', 't-plant'] });
    if (!ok2.ok) throw new Error(ok2.error);
    onto = ok2.ontology;
    const sid2 = onto.staging[onto.staging.length - 1].id;
    const sg2 = suggestStaging(onto, sid2);
    if (!sg2.ok) throw new Error(sg2.error);
    expect(sg2.suggestions.conflicts.length).toBeGreaterThan(0);
  });

  it('confirm 转正（重算闭包）/ reject 移出', () => {
    let onto = base();
    const r = proposeStaging(onto, { label: '光反应', parents: ['t-photo'] });
    if (!r.ok) throw new Error(r.error);
    onto = r.ontology;
    const sid = onto.staging[0].id;
    const c = confirmStaging(onto, sid, { committedAt: '2026-11-29T00:00:00.000Z' });
    if (!c.ok) throw new Error(c.error);
    expect(c.ontology.staging).toHaveLength(0);
    expect(c.ontology.concepts.find((x) => x.id === sid)?.status).toBe('committed');
    expect(c.ontology.concepts.find((x) => x.id === sid)?.provenance).toBe('human');
    expect(c.ontology.closure?.ancestors[sid]).toContain('t-photo');
    const d = rejectStaging(onto, sid);
    if (!d.ok) throw new Error(d.error);
    expect(d.ontology.staging).toHaveLength(0);
  });
});

// ---------- 集成：build / retrieve / reason 消费 ----------

function photoGraph(): CourseKnowledgeGraph {
  return {
    schemaVersion: '1.2',
    entities: [
      { id: 'con-a', kind: 'concept', label: '光合作用', level: 0, order: 0, confidence: 0.9, source: { sectionOrder: [0], paragraphIndexes: [0] } },
      { id: 'con-b', kind: 'concept', label: '光反应', level: 0, order: 1, confidence: 0.8, source: { sectionOrder: [0], paragraphIndexes: [1] } },
      { id: 'con-c', kind: 'concept', label: '碳反应', level: 0, order: 2, confidence: 0.7, source: { sectionOrder: [0], paragraphIndexes: [2] } },
      { id: 'con-eco', kind: 'concept', label: '生态', level: 0, order: 3, confidence: 0.6, source: { sectionOrder: [0], paragraphIndexes: [3] } },
    ],
    relations: [
      { id: 'r1', from: 'con-a', to: 'con-b', type: 'related', weight: 1 },
      { id: 'r2', from: 'con-a', to: 'con-c', type: 'related', weight: 1 },
    ],
    hierarchy: [],
    prerequisiteGraph: { nodes: [], edges: [], topoOrder: [] },
  };
}

function photoParse(): ParseCourseMaterialOutput {
  const texts = ['光合作用总述：光能转化为化学能。', '光反应在类囊体膜上进行。', '碳反应即卡尔文循环固定二氧化碳。', '生态因子与环境的关系。'];
  return {
    structuredSections: [{ title: '第一章', level: 1, order: 0 }],
    paragraphs: texts.map((text, index) => ({ index, text, sectionOrder: 0 })),
    tables: [],
    knowledgePointCandidates: [],
    llmFilterReport: { enabled: false } as never,
  };
}

function photoTbox() {
  const photoId = `tcon-stg-${stableHash('光合作用|')}`;
  return {
    photoId,
    input: {
      concepts: [
        { label: '光合作用', aliases: ['同化途径'] },
        { label: '光反应', parents: [photoId] },
        { label: '碳反应', parents: [photoId] },
      ],
      closureComputedAt: '2026-11-29T00:00:00.000Z',
    },
  };
}

function buildPhotoKb(extraTbox?: Partial<KbTboxBuildInput>): TeachingKnowledgeBase {
  const { input } = photoTbox();
  return buildTeachingKnowledgeBase({
    materials: [{ materialId: 'm1', parse: photoParse() }],
    graph: photoGraph(),
    tbox: { ...input, ...(extraTbox ?? {}) },
    options: { builtAt: '2026-11-29T00:00:00.000Z' },
  }).data!;
}

describe('build 集成：ontology 段', () => {
  it('human 直供 → committed + 闭包 + conceptMap（别名命中 kb 概念）', () => {
    const kb = buildPhotoKb();
    const onto = kb.ontology!;
    expect(onto.concepts).toHaveLength(3);
    expect(onto.closure).not.toBeNull();
    expect(onto.stats.committed).toBe(3);
    expect(onto.stats.axioms).toBeGreaterThanOrEqual(4); // 3 is-a + 默认角色链
    const { photoId } = photoTbox();
    expect(onto.closure!.ancestors[photoId]).toBeUndefined(); // 顶级无祖先
    const light = onto.concepts.find((c) => c.label === '光反应')!;
    expect(onto.closure!.ancestors[light.id]).toEqual([photoId]);
    expect(onto.conceptMap[photoId]).toContain('con-a');
    expect(validateTeachingKnowledgeBase(kb)).toEqual([]);
  });

  it('seedFromGraph → 高频概念进 staging（heuristic），committed 空则闭包空转', () => {
    const kb = buildTeachingKnowledgeBase({
      materials: [{ materialId: 'm1', parse: photoParse() }],
      graph: photoGraph(),
      tbox: { seedFromGraph: 3 },
      options: { builtAt: '2026-11-29T00:00:00.000Z' },
    }).data!;
    const onto = kb.ontology!;
    expect(onto.staging.length).toBeGreaterThan(0);
    expect(onto.staging.length).toBeLessThanOrEqual(3);
    expect(onto.staging.every((s) => s.provenance === 'heuristic')).toBe(true);
    expect(onto.closure).toBeNull();
    expect(onto.stats.committed).toBe(0);
    expect((kb as unknown as { reviewQueue: Array<{ kind: string }> }).reviewQueue.some((r) => r.kind === 'tbox')).toBe(true);
  });

  it('merge 承袭：公理未变 → closure 原样（computedAt/axiomHash 不重演）', () => {
    const kb1 = buildPhotoKb();
    const kb2 = buildTeachingKnowledgeBase({
      materials: [{ materialId: 'm1', parse: photoParse() }],
      graph: photoGraph(),
      base: kb1,
      options: { builtAt: '2026-11-29T01:00:00.000Z' },
    }).data!;
    expect(kb2.ontology!.closure).toEqual(kb1.ontology!.closure);
    expect(kb2.ontology!.closure!.computedAt).toBe('2026-11-29T00:00:00.000Z');
    expect(kb2.ontology!.conceptMap).toEqual(kb1.ontology!.conceptMap);
  });

  it('无 tbox 且无 base.ontology → ontology 段不出现（向后兼容）', () => {
    const kb = buildTeachingKnowledgeBase({
      materials: [{ materialId: 'm1', parse: photoParse() }],
      graph: photoGraph(),
      options: { builtAt: '2026-11-29T00:00:00.000Z' },
    }).data!;
    expect(kb.ontology).toBeUndefined();
  });

  it('validate：闭包含非 committed 概念 → 违规上报', () => {
    const kb = buildPhotoKb();
    kb.ontology!.closure!.ancestors['t-ghost'] = ['t-ghost2'];
    kb.ontology!.concepts.push(tcon('t-ghost', '幽灵'));
    const violations = validateTeachingKnowledgeBase(kb);
    expect(violations.some((v) => v.includes('t-ghost2'))).toBe(true);
  });
});

describe('retrieve/reason 消费（实测痛点回归）', () => {
  it('别名扩展：查别名"同化途径"命中规范词证据（无本体时零命中）', () => {
    const kbPlain = buildTeachingKnowledgeBase({
      materials: [{ materialId: 'm1', parse: photoParse() }],
      graph: photoGraph(),
      options: { builtAt: '2026-11-29T00:00:00.000Z' },
    }).data!;
    expect(kbRetrieve(kbPlain, '同化途径').items).toHaveLength(0);

    const kb = buildPhotoKb();
    const pack = kbRetrieve(kb, '同化途径');
    expect(pack.items.length).toBeGreaterThan(0);
    expect(pack.items[0].evidenceId).toBe('ev-m1-p0');
  });

  it('isAExpand：上位查询带出下位概念证据（isAExpand=false 关闭）', () => {
    // 专用夹具：无图谱关系，下位证据文本不含上位词面
    const texts = ['狮子捕食羚羊，食物链的一环。', '指数增长与逻辑斯蒂增长模型推导。'];
    const parse: ParseCourseMaterialOutput = {
      structuredSections: [{ title: '章', level: 1, order: 0 }],
      paragraphs: texts.map((text, index) => ({ index, text, sectionOrder: 0 })),
      tables: [],
      knowledgePointCandidates: [],
      llmFilterReport: { enabled: false } as never,
    };
    const graph: CourseKnowledgeGraph = {
      schemaVersion: '1.2',
      entities: [
        { id: 'con-pred', kind: 'concept', label: '捕食', level: 0, order: 0, confidence: 0.8, source: { sectionOrder: [0], paragraphIndexes: [0] } },
        { id: 'con-pop', kind: 'concept', label: '种群增长', level: 0, order: 1, confidence: 0.8, source: { sectionOrder: [0], paragraphIndexes: [1] } },
      ],
      relations: [],
      hierarchy: [],
      prerequisiteGraph: { nodes: [], edges: [], topoOrder: [] },
    };
    const bioId = `tcon-stg-${stableHash('生物因子|')}`;
    const kb = buildTeachingKnowledgeBase({
      materials: [{ materialId: 'm1', parse }],
      graph,
      tbox: { concepts: [{ label: '生物因子' }, { label: '捕食', parents: [bioId] }, { label: '种群增长', parents: [bioId] }], closureComputedAt: '2026-11-29T00:00:00.000Z' },
      options: { builtAt: '2026-11-29T00:00:00.000Z' },
    }).data!;
    const on = kbRetrieve(kb, '生物因子');
    const evIds = on.items.map((i) => i.evidenceId).sort();
    expect(evIds).toContain('ev-m1-p0');
    expect(evIds).toContain('ev-m1-p1');
    expect(on.items.every((i) => i.via === 'graph')).toBe(true);
    const off = kbRetrieve(kb, '生物因子', { isAExpand: false });
    expect(off.items).toHaveLength(0);
  });

  it('FIND 双向粒度对齐：labelContains"生态学"命中 kb 概念"生态"（实测 reason 0 命中根因）', () => {    const ecoId = `tcon-stg-${stableHash('生态|生态学')}`;
    const kb = buildTeachingKnowledgeBase({
      materials: [{ materialId: 'm1', parse: photoParse() }],
      graph: photoGraph(),
      tbox: { concepts: [{ label: '生态', aliases: ['生态学'] }], closureComputedAt: '2026-11-29T00:00:00.000Z' },
      options: { builtAt: '2026-11-29T00:00:00.000Z' },
    }).data!;
    void ecoId;
    const r = executeLogicalForm(kb, { op: 'FIND', args: { entity: 'concept', where: { labelContains: '生态学' } } });
    expect(r.value.type).toBe('concepts');
    if (r.value.type === 'concepts') expect(r.value.ids).toContain('con-eco');
  });

  it('retrieve 短查询双向匹配：查"第1章"命中长标签 TBox 概念，扩展词面带出成员证据', () => {
    // 生产实测抓出的缺陷：原单向匹配（query 含标签）使短查询永远匹配不上章根类长标签
    const kb = buildTeachingKnowledgeBase({
      materials: [{ materialId: 'm1', parse: photoParse() }],
      graph: photoGraph(),
      tbox: { concepts: [{ label: '第1章 光合作用' }], closureComputedAt: '2026-11-29T00:00:00.000Z' },
      options: { builtAt: '2026-11-29T00:00:00.000Z' },
    }).data!;
    const pack = kbRetrieve(kb, '第1章');
    // 扩展词面含"光合作用"→ 证据 p0 被带出（p0 文本不含"第1章"）
    expect(pack.items.some((i) => i.evidenceId === 'ev-m1-p0')).toBe(true);
  });

  it('explainFact：CR1 链回溯 INIT 公理（审计用）', () => {
    const axioms = normalizeTbox(
      [tcon('t-a', 'A'), tcon('t-b', 'B', { parents: ['t-a'] }), tcon('t-c', 'C', { parents: ['t-b'] })],
      [],
    );
    const { parents } = completeTbox(axioms);
    expect(explainFact(parents, sKey('t-c', 't-a'))).toEqual(['ax-sub-t-b-t-a', 'ax-sub-t-c-t-b']);
    expect(explainFact(parents, xKey('t-c', 'r', 'x'))).toEqual([]);
  });
});
