// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import UnderstandingMap from './UnderstandingMap.vue';
import { api } from '../api';
import type { KnowledgeNodeView, KnowledgeTreeView } from '../knowledge-tree';

vi.mock('../reader-context', async importOriginal => ({
  ...await importOriginal<typeof import('../reader-context')>(),
  bindSceneApi: (value: unknown) => value,
  readerKey: () => 'test-reader',
}));

const makeNode = (id: string, label: string, patch: Partial<KnowledgeNodeView> = {}): KnowledgeNodeView => ({
  id,
  label,
  parent_id: 'root',
  kind: 'claim',
  summary: '',
  reference: { source_id: 'book', source_revision: 'v1', publication_id: null, artifact: 'pass1', entry_id: id },
  sources: [{ kind: 'text', lid: '1.1' }],
  relations: [],
  child_count: 0,
  fruit_count: 0,
  understanding: [],
  ...patch,
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('UnderstandingMap', () => {
  it('shows live organizing status instead of empty message while coach job runs, then refreshes fast', async () => {
    vi.useFakeTimers();
    const root = makeNode('root', '最优化方法 I', { parent_id: null, kind: 'material', child_count: 1 });
    const record = {
      focus_ref: 'opt',
      source_id: 'book',
      source_revision: 'v1',
      workspace_id: null,
      label: '区分最优解与最优值',
      capability: 'explanation',
      target: { learning_focus: '区分最优解与最优值', expected_performance: '说明点与值', capability: 'explanation', source_bindings: [], object_refs: [] },
      demonstrated: ['把最优化理解为求函数最小或最大'],
      difficulties: ['把最优解与最优值合称'],
      unconfirmed: [],
      evidence_ref: 'ev-1',
      evidence_refs: ['ev-1'],
      note_refs: [],
      next_step: '用一句话区分点与值。',
      occurred_at: '1796273293731',
      source_session_id: 'chat-1',
      source_turn_id: 'turn-1',
      assistance: '本次未记录提示或先前讲解',
      nature: 'hypothesis' as const,
      learner_quote: '取得最小或最大的时候叫最优解和最优值',
      correction: null,
      learner_summary: { headline: '最优化框架复述正确，待分出最优解与最优值', explanation: '已说出目标函数与两类约束。', next_step: '用一句话区分点与值。' },
      knowledge_links: [],
    };
    const leafPending = makeNode('d-1', '区分作为可行点的最优解与作为目标函数取值的最优值');
    const leafReady = makeNode('d-1', '区分作为可行点的最优解与作为目标函数取值的最优值', { understanding: [record], fruit_count: 1 });
    const pendingView: KnowledgeTreeView = {
      node: root,
      children: [leafPending],
      map_groups: [{ topic: makeNode('ch1', '第 1 章 最优化简介', { kind: 'chapter', child_count: 1 }), nodes: [leafPending] }],
      breadcrumbs: [{ id: 'root', label: '最优化方法 I' }],
      next: null,
      total: 1,
      fruits: [],
      current_ids: [],
      modality: 'text',
      updates: [{ job_ref: 'coach-job-1', status: 'running' }],
    };
    const readyView: KnowledgeTreeView = {
      ...pendingView,
      node: { ...root, understanding: [record], fruit_count: 1 },
      map_groups: [{ topic: makeNode('ch1', '第 1 章 最优化简介', { kind: 'chapter', child_count: 1, understanding: [record], fruit_count: 1 }), nodes: [leafReady] }],
      fruits: [record],
      updates: [],
    };

    const spy = vi.spyOn(api, 'knowledgeTree').mockResolvedValueOnce(pendingView).mockResolvedValueOnce(readyView);
    const wrapper = mount(UnderstandingMap, { props: { sourceId: 'book' }, global: { stubs: { UnderstandingSpace: true } } });
    await flushPromises();

    expect(wrapper.text()).toContain('正在整理你刚才的表达，稍候自动更新…');
    expect(wrapper.text()).not.toContain('从一个问题开始');

    await vi.advanceTimersByTimeAsync(2600);
    await flushPromises();

    expect(spy).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain('最优化框架复述正确，待分出最优解与最优值');
    expect(wrapper.get('.question-node').text()).toContain('已有进展 · 有卡点');
    wrapper.unmount();
  });

  it('offers one-click retry when a background understanding job failed', async () => {
    const root = makeNode('root', '最优化方法 I', { parent_id: null, kind: 'material', child_count: 0 });
    const failedView: KnowledgeTreeView = {
      node: root,
      children: [],
      map_groups: [],
      breadcrumbs: [{ id: 'root', label: '最优化方法 I' }],
      next: null,
      total: 0,
      fruits: [],
      current_ids: [],
      modality: 'text',
      updates: [{ job_ref: 'coach-failed-1', status: 'failed' }],
    };
    vi.spyOn(api, 'knowledgeTree').mockResolvedValue(failedView);
    const retry = vi.spyOn(api, 'knowledgeRetry').mockResolvedValue({ status: 'pending' });
    const wrapper = mount(UnderstandingMap, { props: { sourceId: 'book' }, global: { stubs: { UnderstandingSpace: true } } });
    await flushPromises();

    expect(wrapper.text()).toContain('有表达尚未完成整理');
    await wrapper.get('.retry-update').trigger('click');
    await flushPromises();
    expect(retry).toHaveBeenCalledWith('coach-failed-1');
    wrapper.unmount();
  });
});
