<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import { t as uiText } from '../i18n';
import type { MagpieProbeResult, ModelSettingsClient, ModelSettingsStatus } from '../desktop-provider';
import { isMagpieConnection, magpieSettingsInput, routeCapabilities, savedMagpieRoute } from '../magpie-settings';
import { magpiePreset } from '../model-provider-presets';

const props = defineProps<{
  client: ModelSettingsClient; currentStatus?: ModelSettingsStatus; preferredServiceId?: string;
  preferredModelId?: string; disabled?: boolean; inModelSettings?: boolean;
}>();
const emit = defineEmits<{ saved: [status: ModelSettingsStatus]; configure: []; busy: [value: boolean] }>();
const radioGroup = useId();
const status = ref<ModelSettingsStatus | null>(null);
const connections = computed(() => status.value?.settings?.services.filter(isMagpieConnection) ?? []);
const connectionId = ref<string | null>(null);
const apiKey = ref('');
const result = ref<MagpieProbeResult | null>(null);
const routeId = ref('');
const route = computed(() => result.value?.models.find(item => item.id === routeId.value));
const saved = computed(() => savedMagpieRoute(status.value, connectionId.value ?? '', routeId.value, props.preferredModelId));
const capabilities = computed(() => route.value ? routeCapabilities(route.value, saved.value) : { tools: undefined, images: undefined });
const confirmTools = ref(false);
const confirmImages = ref(false);
const probing = ref(false);
const saving = ref(false);
const savedName = ref('');
const error = ref('');
let request = 0;
const canEnable = computed(() => !!route.value && (capabilities.value.tools ?? confirmTools.value)
  && !props.disabled && !saving.value && !probing.value);
const message = computed(() => {
  switch (result.value?.status) {
    case 'empty': return uiText('网关已启动，尚无可选型号。在 Magpie 中登录订阅或配置路由后重新检测。');
    case 'unreachable': return uiText('未能连通本机网关。启动 Magpie 并检查下方地址后重新检测。');
    case 'denied': return uiText('网关拒绝了访问。检查地址、访问权限或连接密钥。');
    case 'invalid': return uiText('未能读取模型目录。请检查此地址是否为 Magpie 的 API 端点。');
    default: return '';
  }
});

watch(routeId, () => { confirmTools.value = false; confirmImages.value = false; savedName.value = ''; error.value = ''; }, { flush: 'sync' });
onBeforeUnmount(() => { request++; });

async function detect() {
  const probe = props.client.probeMagpie;
  if (!probe) return;
  const ticket = ++request;
  const previous = routeId.value;
  result.value = null;
  routeId.value = '';
  error.value = ''; savedName.value = ''; probing.value = true;
  try {
    if (!status.value) {
      const loaded = props.currentStatus ?? await props.client.load();
      if (request !== ticket) return;
      status.value = loaded;
      chooseConnection();
    }
    if (connectionId.value === null) return;
    const input = { service_id: connectionId.value || undefined, api_key: apiKey.value.trim() || undefined };
    const response = await probe(input);
    if (request !== ticket) return;
    result.value = response;
    if (response.status !== 'ready') return;
    const bindings = status.value?.settings?.bindings;
    const preferredModel = status.value?.settings?.models.find(model => model.id === (props.preferredModelId || bindings?.agent || bindings?.default_model));
    const preferredRoute = preferredModel?.service_id === connectionId.value ? preferredModel.model_id : '';
    routeId.value = response.models.length === 1 ? response.models[0].id :
      [previous, preferredRoute].find(id => response.models.some(model => model.id === id)) ?? '';
  } catch (cause) {
    if (request === ticket) error.value = cause instanceof Error ? cause.message : String(cause);
  } finally { if (request === ticket) probing.value = false; }
}
function chooseConnection() {
  const choices = connections.value;
  connectionId.value = choices.find(item => item.id === props.preferredServiceId)?.id
    ?? (choices.length === 1 ? choices[0].id : choices.length ? null : '');
}
function changeConnection() {
  apiKey.value = '';
  routeId.value = '';
  void detect();
}
watch(() => props.preferredServiceId, id => {
  if (id !== connectionId.value && connections.value.some(item => item.id === id)) {
    connectionId.value = id ?? '';
    changeConnection();
  }
});
watch(() => props.currentStatus, next => {
  if (next && status.value !== next) {
    status.value = next;
    const preferred = connections.value.find(item => item.id === props.preferredServiceId);
    if (preferred && preferred.id !== connectionId.value) {
      connectionId.value = preferred.id;
      changeConnection();
    } else if (connectionId.value && !connections.value.some(item => item.id === connectionId.value)) {
      chooseConnection();
      changeConnection();
    }
  }
});
async function enable() {
  if (!canEnable.value || !status.value || !route.value || connectionId.value === null) return;
  const selected = route.value;
  const input = magpieSettingsInput(status.value, selected, connectionId.value, apiKey.value,
    capabilities.value.images ?? (confirmImages.value || undefined), props.preferredModelId);
  saving.value = true; emit('busy', true); error.value = '';
  try {
    const applied = await props.client.save(input);
    status.value = applied;
    const agent = applied.settings?.models.find(item => item.id === (applied.settings?.bindings.agent || applied.settings?.bindings.default_model));
    connectionId.value = agent?.service_id ?? connectionId.value;
    savedName.value = agent?.name || selected.id;
    apiKey.value = '';
    emit('saved', applied);
  } catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause); }
  finally { saving.value = false; emit('busy', false); }
}
onMounted(detect);
</script>

<template>
  <section v-if="client.probeMagpie" class="magpie" data-testid="magpie-setup">
    <header><strong>{{ uiText('本机 Magpie') }}</strong><code>{{ magpiePreset.address }}</code></header>
    <label v-if="connections.length" class="field">{{ uiText('网关连接') }}
      <select v-model="connectionId" :disabled="saving" @change="changeConnection">
        <option v-if="connectionId === null" :value="null" disabled>{{ uiText('选择连接') }}</option>
        <option v-for="item in connections" :key="item.id" :value="item.id">{{ item.name }}{{ connections.filter(other => other.name === item.name).length > 1 ? ' · ' + item.id : '' }}</option>
        <option value="">{{ uiText('新建 Magpie 连接') }}</option>
      </select>
    </label>
    <p v-if="probing" role="status">{{ uiText('正在检测本机网关…') }}</p>
    <p v-if="message" role="status">{{ message }} <span v-if="result?.http_status">HTTP {{ result.http_status }}</span></p>
    <a v-if="result?.status === 'unreachable' || result?.status === 'empty'" href="https://github.com/yetone/magpie#subscriptions" target="_blank" rel="noopener noreferrer">{{ uiText('安装 Magpie 与接入订阅') }}</a>
    <form v-if="result?.status === 'denied'" @submit.prevent="detect"><label class="field">{{ uiText('连接密钥') }}<input v-model="apiKey" type="password" autocomplete="new-password" /></label></form>
    <fieldset v-if="result?.status === 'ready' && result.models.length > 1" :disabled="saving">
      <legend>{{ uiText('选择型号或路由组') }}</legend>
      <div class="routes">
        <label v-for="item in result.models" :key="item.id"><input v-model="routeId" type="radio" :name="radioGroup" :value="item.id" /><span>{{ item.id }}</span></label>
      </div>
    </fieldset>
    <template v-if="route">
      <p v-if="capabilities.tools === false">{{ uiText('此路线不支持书内问答需要的原生工具调用。请选择其他路线。') }}</p>
      <label v-if="capabilities.tools == null"><input v-model="confirmTools" type="checkbox" :disabled="saving" />{{ uiText('我确认此路线支持原生工具调用') }}</label>
      <label v-if="capabilities.images == null && capabilities.tools !== false"><input v-model="confirmImages" type="checkbox" :disabled="saving" />{{ uiText('此路线支持图像输入，可制作演示页') }}</label>
      <p v-if="capabilities.tools === true && capabilities.images === false">{{ uiText('此路线可用于书内问答。演示页制作需要支持图像输入的路线。') }}</p>
    </template>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="savedName" role="status">{{ uiText('书内问答已使用 {0}', [savedName]) }}</p>
    <div class="actions">
      <button v-if="route" type="button" class="primary" data-testid="magpie-enable" :disabled="!canEnable" @click="enable">
        {{ saving ? uiText('正在保存…') : status?.configured ? uiText('用于书内问答 · {0}', [route.id]) : uiText('启用 {0}', [route.id]) }}
      </button>
      <button type="button" :disabled="probing || saving" @click="detect">{{ uiText('重新检测') }}</button>
      <button v-if="!inModelSettings" type="button" :disabled="saving" @click="emit('configure')">{{ uiText('打开模型设置') }}</button>
    </div>
  </section>
</template>

<style scoped>
.magpie { display: grid; gap: .6rem; min-width: 0; padding: .85rem; margin-bottom: .8rem; border: 1px solid var(--line,#d9e0dc); border-radius: 6px; color: var(--ink,#202928); font-size: .8rem; }
.magpie header, .actions { display: flex; gap: .5rem; flex-wrap: wrap; align-items: center; }
.magpie code, .magpie p { margin: 0; font-size: .75rem; overflow-wrap: anywhere; color: var(--steel,#64736f); }
.magpie p[role=alert] { color: var(--danger,#9a3d30); }
.magpie fieldset { margin: 0; padding: 0; min-width: 0; border: 0; }
.magpie legend { padding: 0; margin-bottom: .3rem; }
.routes { max-height: 10rem; overflow-y: auto; border-block: 1px solid var(--line,#d9e0dc); }
.magpie label { display: flex; gap: .5rem; align-items: center; overflow-wrap: anywhere; min-width: 0; }
.routes label { padding: .35rem; cursor: pointer; }
.magpie input[type=radio], .magpie input[type=checkbox] { flex: 0 0 1rem; width: 1rem; height: 1rem; min-height: 0; padding: 0; }
.routes label:has(:checked) { background: var(--canvas,#f2f5f1); }
.magpie label.field { align-items: stretch; flex-direction: column; }
.magpie select, .magpie input[type=password] { max-width: 100%; padding: .4rem; font: inherit; color: inherit; background: var(--model-control-bg,white); border: 1px solid var(--line,#d9e0dc); border-radius: 4px; }
.magpie button { font: inherit; color: inherit; padding: .4rem .65rem; background: var(--model-control-bg,white); border: 1px solid var(--line,#d9e0dc); border-radius: 5px; cursor: pointer; overflow-wrap: anywhere; }
.magpie button.primary { color: var(--model-on-primary,white); background: var(--ink,#263b34); }
.magpie button:disabled { opacity: .55; cursor: default; }
</style>
