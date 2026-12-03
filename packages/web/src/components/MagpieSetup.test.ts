// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import type { MagpieProbeResult, ModelSettings, ModelSettingsStatus } from '../desktop-provider';
import MagpieSetup from './MagpieSetup.vue';
import { magpiePreset } from '../model-provider-presets';

const empty: ModelSettingsStatus = { configured: false, source: 'unconfigured', settings: null };
function client(result: MagpieProbeResult, initial = empty) {
  return {
    load: vi.fn(async () => initial), test: vi.fn(), probeMagpie: vi.fn(async () => result),
    save: vi.fn(async (input: ModelSettings): Promise<ModelSettingsStatus> => ({
      configured: true, source: 'settings', settings: { ...input, revision: input.revision + 1,
        services: input.services.map(({ api_key: _key, ...item }) => ({ ...item, api_key_configured: true })) },
    })),
  };
}

it('enables one verified route from its ID alone and reuses its saved service and model', async () => {
  const api = client({ status: 'ready', models: [{ id: 'codex/gpt-6.2-sol' }] });
  const ui = mount(MagpieSetup, { props: { client: api } });
  await flushPromises();
  const enable = ui.get('[data-testid=magpie-enable]');
  expect(enable.text()).toContain('codex/gpt-6.2-sol');
  expect(api.save).not.toHaveBeenCalled();
  expect(api.test).not.toHaveBeenCalled();
  await enable.trigger('click'); await flushPromises();
  const first = api.save.mock.calls[0][0];
  expect(first.services[0]).toMatchObject({ base_url: magpiePreset.address, api_key: 'magpie', auth: 'bearer' });
  expect(first.models[0]).toMatchObject({ api_protocol: magpiePreset.protocol, mode: 'native', capabilities: { native_tools: true, images: true } });
  expect(first.models[0].output_token_limit).toBeNull();
  expect(first.bindings.default_model).toBe(first.models[0].id);
  await enable.trigger('click'); await flushPromises();
  const second = api.save.mock.calls[1][0];
  expect(second.services.map(item => item.id)).toEqual([first.services[0].id]);
  expect(second.models.map(item => item.id)).toEqual([first.models[0].id]);
  expect(second.bindings.agent).toBe(first.models[0].id);
  expect(second.services[0].api_key).toBe('');
  expect(second.revision).toBe(1);
});

it('requires an explicit route and unknown tools, then retains both choices on save failure', async () => {
  const api = client({ status: 'ready', models: [
    { id: 'subscription/group', context_window_tokens: 8_192, output_token_limit: 65_536 },
    { id: 'metered/route', native_tools: false, images: true },
  ] });
  api.save.mockRejectedValueOnce(new Error('read-only settings'));
  const ui = mount(MagpieSetup, { props: { client: api } });
  await flushPromises();
  expect(ui.find('[data-testid=magpie-enable]').exists()).toBe(false);
  await ui.get('input[value="metered/route"]').setValue();
  expect(ui.get('[data-testid=magpie-enable]').attributes('disabled')).toBeDefined();
  await ui.get('input[value="subscription/group"]').setValue();
  expect(ui.get('[data-testid=magpie-enable]').attributes('disabled')).toBeDefined();
  await ui.get('input[type=checkbox]').setValue(true);
  await ui.get('[data-testid=magpie-enable]').trigger('click'); await flushPromises();
  expect(ui.get('[role=alert]').text()).toContain('read-only settings');
  expect((ui.get('input[value="subscription/group"]').element as HTMLInputElement).checked).toBe(true);
  expect(ui.get('[data-testid=magpie-enable]').attributes('disabled')).toBeUndefined();
  await ui.get('[data-testid=magpie-enable]').trigger('click'); await flushPromises();
  expect(api.save.mock.calls[1][0].models[0]).toMatchObject({ model_id: 'subscription/group', output_token_limit: 2048, capabilities: { native_tools: true } });
  expect(ui.emitted('saved')).toHaveLength(1);
});

it('uses only the chosen connection at the full endpoint and preserves credentials and other bindings', async () => {
  const services = [
    ['first', magpiePreset.address], ['second', magpiePreset.address + '/'], ['other', magpiePreset.address + '/different'],
  ].map(([id, base_url]) => ({ id, base_url, name: id, api_key_configured: true,
    auth: 'bearer' as const, deployment: { kind: 'direct' as const }, headers: {} }));
  const models = services.map(item => ({ id: item.id, name: item.id, service_id: item.id,
    model_id: 'same', api_protocol: magpiePreset.protocol, mode: 'native', capabilities: { native_tools: true, images: false },
    output_token_limit: 1400, generation: {} }));
  const bindings = { default_model: 'other', agent: 'first', teaching: 'other', background: 'first' };
  const api = client({ status: 'ready', models: [{ id: 'same', native_tools: true, images: true }] },
    { configured: true, source: 'settings', settings: { revision: 5, services, models, bindings } });
  const ui = mount(MagpieSetup, { props: { client: api } }); await flushPromises();
  expect(api.probeMagpie).not.toHaveBeenCalled();
  expect(ui.find('option[value=other]').exists()).toBe(false);
  await ui.get('select').setValue('second'); await flushPromises();
  expect(api.probeMagpie).toHaveBeenCalledWith({ service_id: 'second', api_key: undefined });
  await ui.get('[data-testid=magpie-enable]').trigger('click'); await flushPromises();
  const input = api.save.mock.calls[0][0];
  expect(input.services.map(item => item.api_key)).toEqual(['', '', '']);
  expect(input.bindings).toEqual({ ...bindings, agent: 'second' });
  expect(input.models).toHaveLength(3);
  expect(input.models[1]).toMatchObject({ id: 'second', output_token_limit: 1400, capabilities: { images: false } });
});

it.each([['empty','尚无可选型号'], ['denied','拒绝了访问'], ['unreachable','未能连通'], ['invalid','检查此地址']] as const)(
  'offers recovery for %s with no writes', async (status, message) => {
    const api = client({ status, models: [] });
    const ui = mount(MagpieSetup, { props: { client: api } }); await flushPromises();
    expect(ui.text()).toContain(message);
    if (status === 'denied') {
      await ui.get('input[type=password]').setValue('replacement');
      await ui.get('form').trigger('submit'); await flushPromises();
      expect(api.probeMagpie).toHaveBeenLastCalledWith({ api_key: 'replacement', service_id: undefined });
    }
    expect(api.save).not.toHaveBeenCalled();
  },
);

it('probes the selected connection after it is first saved in the full editor', async () => {
  const api = client({ status: 'ready', models: [{ id: 'codex/gpt-6.2-sol' }] });
  const ui = mount(MagpieSetup, { props: { client: api, currentStatus: empty, preferredServiceId: 'manual' } });
  await flushPromises();
  await ui.setProps({ currentStatus: { configured: true, source: 'settings', settings: {
    revision: 1, bindings: { default_model: 'manual-model' },
    services: [{ id: 'manual', name: 'Manual', base_url: magpiePreset.address, auth: 'bearer', api_key_configured: true, deployment: { kind: 'direct' }, headers: {} }],
    models: [{ id: 'manual-model', name: 'Manual model', service_id: 'manual', model_id: 'codex/gpt-6.2-sol',
      api_protocol: magpiePreset.protocol, mode: 'native', capabilities: { native_tools: true }, generation: {} }],
  } } }); await flushPromises();
  expect(api.probeMagpie).toHaveBeenLastCalledWith({ service_id: 'manual', api_key: undefined });
  await ui.get('[data-testid=magpie-enable]').trigger('click'); await flushPromises();
  expect(api.save.mock.calls[0][0].services).toHaveLength(1);
  expect(api.save.mock.calls[0][0].bindings.agent).toBe('manual-model');
});
