// 面板前端 · 卡片2 LLM 供应商：总开关（卡片右上角）+ provider 列表（v2 内嵌双行
// .row-2：拖拽把手/启停勾/主行名称+多模态 tag/副行模型 ID·端点/测试/编辑/删除）+ 底部新增按钮。
// 顺序 = 调用优先级，拖拽排序落库热生效；新增与编辑统一走 sheet 表单（v2 .field 观感，
// 协议/结构化输出走自绘下拉 dropdownHtml）。视觉 = UI 重设计 v2 平移，行为与旧版 1:1。
import { api, toast, ACTIONS, CHANGES, esc, gripHtml, checkDotHtml, iconBtn, field, checkRowHtml, makeSortable, openSheet, closeSheet, dropdownHtml, onTableRefresh } from './core.js';

let llmCache = [];

let editingLlmId = null;

function llmRowHtml(p) {
  return `<div class="row row-2" data-sid="${esc(p.id)}">` +
    gripHtml() +
    checkDotHtml('data-change="toggle-llm-provider"', p.enabled) +
    '<span class="row-main"><span class="row-line">' +
    `<span class="row-title">${esc(p.name)}</span>` +
    (p.vision ? '<span class="tag tag-purple">多模态</span>' : '') +
    '</span>' +
    `<span class="row-sub">${esc(p.model || p.baseURL || '')}</span></span>` +
    '<span class="row-end">' +
    iconBtn('test-llm', 'bolt', '能力检测') +
    iconBtn('edit-llm', 'pencil', '编辑') +
    iconBtn('del-llm', 'trash', '删除', true) +
    '</span></div>';
}

function loadLlm() {
  return api('/api/llm').then(function (j) {
    llmCache = j.providers || [];
    const en = document.getElementById('llm-enabled');
    if (en) en.checked = j.enabled;
    document.getElementById('llm-list').innerHTML = llmCache.map(llmRowHtml).join('');
  }).catch(function (e) { toast(e.message, true); });
}

CHANGES['toggle-llm'] = function (el) {
  const on = el.checked;
  api('/api/llm/enabled', 'PUT', { enabled: on })
    .then(function () { toast(on ? 'LLM 分析已启用' : 'LLM 分析已停用'); })
    .catch(function (e) { toast(e.message, true); loadLlm(); });
};

CHANGES['toggle-llm-provider'] = function (el) {
  const id = el.closest('.row').getAttribute('data-sid');
  const on = el.checked;
  api('/api/llm/providers/' + encodeURIComponent(id), 'PUT', { enabled: on })
    .then(function () { toast(on ? '已启用' : '已停用'); })
    .catch(function (e) { toast(e.message, true); loadLlm(); });
};

function llmById(id) {
  for (let i = 0; i < llmCache.length; i++) if (llmCache[i].id === id) return llmCache[i];
  return null;
}

function llmModeLabel(mode) {
  return { schema: 'schema（严格字段）', object: 'object（仅 JSON）', none: 'none（提示词约束）' }[mode] || mode;
}

function openLlmCapabilitySheet(id, report) {
  const p = llmById(id);
  const current = p ? (p.structuredOutput || 'schema') : 'schema';
  const recommended = report.recommendedMode;
  const summary = recommended
    ? (recommended === current ? '当前配置可用' : '推荐使用 ' + llmModeLabel(recommended))
    : '三种模式均未通过字段校验';
  const rows = (report.attempts || []).map(function (attempt) {
    const failedStage = attempt.stage === 'classification' ? '分类' : attempt.stage === 'translation' ? '翻译' : '';
    return '<div class="audit-row"><p><strong>' + esc(llmModeLabel(attempt.mode)) + '</strong> · ' +
      '<span class="tag ' + (attempt.ok ? 'tag-mint' : 'tag-gray') + '">' +
      (attempt.ok ? '通过' : failedStage + '未通过') + '</span> · ' +
      esc(attempt.ms) + 'ms</p>' +
      (attempt.error ? '<p class="audit-warning">' + esc(attempt.error) + '</p>' : '') + '</div>';
  }).join('');
  openSheet('供应商能力检测',
    '<div class="audit-section"><h3>' + esc(p ? p.name : id) + '</h3><p><strong>' + esc(summary) + '</strong> · 总耗时 ' +
      esc(report.ms) + 'ms</p>' + rows + '</div>',
    1,
    '<button class="btn btn-line" data-action="close-sheet" data-level="1">关闭</button>' +
    (recommended && recommended !== current
      ? '<button class="btn btn-primary" data-action="apply-llm-capability" data-id="' + esc(id) +
        '" data-mode="' + esc(recommended) + '">采用 ' + esc(llmModeLabel(recommended)) + '</button>'
      : ''));
}

ACTIONS['test-llm'] = function (el) {
  const id = el.closest('.row').getAttribute('data-sid');
  el.disabled = true;
  api('/api/llm/providers/' + encodeURIComponent(id) + '/test', 'POST')
    .then(function (report) { openLlmCapabilitySheet(id, report); })
    .catch(function (e) { toast('检测失败: ' + e.message, true); })
    .finally(function () { el.disabled = false; });
};

ACTIONS['apply-llm-capability'] = function (el) {
  const id = el.getAttribute('data-id');
  const mode = el.getAttribute('data-mode');
  el.disabled = true;
  api('/api/llm/providers/' + encodeURIComponent(id), 'PUT', { structuredOutput: mode })
    .then(function () {
      closeSheet(1);
      toast('已采用 ' + llmModeLabel(mode));
      loadLlm();
    })
    .catch(function (e) { toast(e.message, true); })
    .finally(function () { el.disabled = false; });
};

ACTIONS['del-llm'] = function (el) {
  const id = el.closest('.row').getAttribute('data-sid');
  const p = llmById(id);
  if (!confirm('删除供应商「' + (p ? p.name : id) + '」？它的 key 设置会保留。')) return;
  api('/api/llm/providers/' + encodeURIComponent(id), 'DELETE')
    .then(function () { toast('已删除'); loadLlm(); })
    .catch(function (e) { toast(e.message, true); });
};

ACTIONS['add-llm'] = function () { openLlmSheet(null); };
ACTIONS['edit-llm'] = function (el) { openLlmSheet(el.closest('.row').getAttribute('data-sid')); };

function openLlmSheet(id) {
  const p = id === null ? null : llmById(id);
  if (id !== null && !p) { toast('供应商数据未加载', true); return; }
  editingLlmId = id;
  openSheet(p ? '编辑供应商' : '新增供应商',
    field('名称', `<input id="lp-name" class="inp" placeholder="如 deepseek" value="` +
      (p ? esc(p.name) : '') + '">') +
    '<div class="two">' +
    field('Base URL', `<input id="lp-base" class="inp" placeholder="如 https://api.deepseek.com" value="` +
      (p ? esc(p.baseURL) : '') + '">') +
    field('协议', dropdownHtml('lp-api', [
      { value: 'chat-completions', label: 'chat/completions（默认）' },
      { value: 'responses', label: 'responses（GPT 5.6 等）' },
    ], p ? (p.api || 'chat-completions') : 'chat-completions')) +
    '</div>' +
    field('API key', `<input id="lp-key" class="inp" placeholder="如 sk-xxx；本地无鉴权可留空" value="` +
      (p && p.key.value ? esc(p.key.value) : '') + '">') +
    '<div class="two">' +
    field('模型 ID', `<input id="lp-model" class="inp" placeholder="如 deepseek-chat" value="` +
      (p ? esc(p.model) : '') + '">') +
    // 多模态勾：v2 表单布尔 = 多选行形态（左文字右勾点，.field 内 check-row 恒 ctl-h 高）
    '<div class="field"><label class="field-label">多模态</label>' +
    checkRowHtml('id="lp-vision"', !!(p && p.vision), '图片输入') +
    '</div>' +
    '</div>' +
    field('结构化输出', dropdownHtml('lp-so', [
      { value: 'schema', label: 'schema（严格字段）' },
      { value: 'object', label: 'object（仅 JSON）' },
      { value: 'none', label: 'none（提示词约束）' },
    ], p ? (p.structuredOutput || 'schema') : 'schema')) +
    '<div class="sheet-foot"><button class="btn btn-line" data-action="close-sheet" data-level="1">取消</button>' +
    '<button class="btn btn-primary" data-action="save-llm">保存</button></div>');
}

ACTIONS['save-llm'] = function () {
  const isNew = editingLlmId === null;
  const body = {
    name: document.getElementById('lp-name').value.trim(),
    baseURL: document.getElementById('lp-base').value.trim(),
    model: document.getElementById('lp-model').value.trim(),
    vision: document.getElementById('lp-vision').checked,
    structuredOutput: document.getElementById('lp-so').value,
    api: document.getElementById('lp-api').value,
    key: document.getElementById('lp-key').value.trim(),
  };
  const req = isNew
    ? api('/api/llm/providers', 'POST', body)
    : api('/api/llm/providers/' + encodeURIComponent(editingLlmId), 'PUT', body);
  req.then(function () {
    closeSheet(1);
    toast(isNew ? '已新增' : '已保存');
    loadLlm();
  }).catch(function (e) { toast(e.message, true); });
};

// ---- LLM 高级（LLM 卡底部按钮）：超时 / 熔断阈值 / 熔断冷却 3 项 ----
function llmAdvNum(id) {
  const v = parseInt(document.getElementById(id).value, 10);
  return isNaN(v) ? null : v;
}

ACTIONS['open-llm-advanced'] = function () {
  api('/api/advanced').then(function (j) {
    openSheet('LLM 高级',
      field('请求超时（秒，1~600）', `<input id="la-timeout" class="inp" value="${Math.round(j.llmRequestTimeoutMs / 1000)}">`) +
      '<div class="two">' +
      field('熔断阈值（连续失败次数，1~20）', `<input id="la-threshold" class="inp" value="${j.llmCircuitThreshold}">`) +
      field('熔断冷却（秒，10~3600）', `<input id="la-cooldown" class="inp" value="${Math.round(j.llmCircuitCooldownMs / 1000)}">`) +
      '</div>' +
      '<div class="sheet-foot"><span id="la-err" class="form-err"></span>' +
      '<button class="btn btn-line" data-action="close-sheet" data-level="1">取消</button>' +
      '<button class="btn btn-primary" data-action="save-llm-advanced">保存</button></div>');
  }).catch(function (e) { toast(e.message, true); });
};

ACTIONS['save-llm-advanced'] = function () {
  const errEl = document.getElementById('la-err');
  const ids = ['la-timeout', 'la-threshold', 'la-cooldown'];
  const vals = {};
  for (let i = 0; i < ids.length; i++) {
    const v = llmAdvNum(ids[i]);
    if (v === null) { errEl.textContent = '数值项请输入整数'; return; }
    vals[ids[i]] = v;
  }
  api('/api/advanced', 'PUT', {
    llmRequestTimeoutMs: vals['la-timeout'] * 1000,
    llmCircuitThreshold: vals['la-threshold'],
    llmCircuitCooldownMs: vals['la-cooldown'] * 1000,
  }).then(function () {
    closeSheet(1);
    toast('已保存并生效');
  }).catch(function (e) { errEl.textContent = e.message; });
};

// 拖拽排序：顺序 = 调用优先级，落库后热生效
makeSortable(document.getElementById('llm-list'), {
  items: function () { return llmCache; },
  getId: function (p) { return p.id; },
  onOrder: function (ids) {
    api('/api/llm/providers/order', 'PUT', { ids: ids })
      .then(loadLlm)
      .catch(function (err) { toast(err.message, true); loadLlm(); });
  },
});

loadLlm();
// 供应商清单与总开关都在 settings 表（llm_providers / llm_enabled）——撤销后重拉本卡
onTableRefresh(['settings'], loadLlm);
