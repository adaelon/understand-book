import { modelSettingsDraft, modelSettingsInput } from './desktop-provider';
import type { MagpieRoute, ModelDefinitionSettings, ModelServiceSettings, ModelSettingsStatus } from './desktop-provider';
import { magpiePreset } from './model-provider-presets';

export function isMagpieConnection(service: ModelServiceSettings) {
  if (service.auth !== 'bearer' || (service.deployment?.kind ?? 'direct') !== 'direct') return false;
  try { return new URL(service.base_url).href.replace(/\/+$/, '') === magpiePreset.address; }
  catch { return false; }
}

export function savedMagpieRoute(status: ModelSettingsStatus | null, serviceId: string, routeId: string, preferredId?: string) {
  const matches = status?.settings?.models.filter(model => model.service_id === serviceId && model.model_id === routeId) ?? [];
  const bindings = status?.settings?.bindings;
  return matches.find(model => model.id === preferredId)
    ?? matches.find(model => model.id === (bindings?.agent || bindings?.default_model))
    ?? matches[0];
}

export function routeCapabilities(route: MagpieRoute, saved?: ModelDefinitionSettings) {
  // ADR-0194 verified image input and native tools on this exact Codex route.
  // The Gemini route made native tool calls in the recorded ADR-0193 reading session.
  const verifiedVision = route.id === 'codex/gpt-6.2-sol' ? true : undefined;
  const verifiedTools = route.id === 'agy-cli/gemini-4-neon' ? true : verifiedVision;
  return {
    tools: saved?.capabilities.native_tools ?? route.native_tools ?? verifiedTools,
    images: saved?.capabilities.images ?? route.images ?? verifiedVision,
  };
}

export function magpieSettingsInput(status: ModelSettingsStatus, route: MagpieRoute, serviceId: string,
  apiKey: string, images: boolean | undefined, preferredModelId?: string) {
  const settings = modelSettingsDraft(status.settings);
  let service = settings.services.find(item => item.id === serviceId && isMagpieConnection(item));
  if (!service) {
    service = { id: crypto.randomUUID(), name: 'Magpie', base_url: magpiePreset.address, auth: magpiePreset.auth,
      deployment: { kind: 'direct' }, headers: {}, api_key: apiKey.trim() || 'magpie' };
    settings.services.push(service);
  } else if (apiKey.trim()) {
    service.api_key = apiKey.trim();
  }
  const saved = savedMagpieRoute(status, service.id, route.id, preferredModelId);
  let model = settings.models.find(item => item.id === saved?.id);
  if (!model) {
    const window = route.context_window_tokens;
    // The runtime reserves up to 1/16 of the window for safety. Keep room for reader input.
    const output = route.output_token_limit == null ? undefined :
      Math.min(16_384, route.output_token_limit, window ? Math.max(1, Math.floor(window / 4)) : Infinity);
    model = { id: crypto.randomUUID(), name: route.id, service_id: service.id, model_id: route.id,
      mode: 'native', api_protocol: magpiePreset.protocol, context_window_tokens: window,
      output_token_limit: output, capabilities: {}, generation: {} };
    settings.models.push(model);
  }
  model.mode = 'native';
  model.capabilities.native_tools = true;
  if (images != null) model.capabilities.images = images;
  if (settings.bindings.default_model) settings.bindings.agent = model.id;
  else settings.bindings.default_model = model.id;
  return modelSettingsInput(settings);
}
