import { element, feedback, listPage } from './shared/ui.js';
import { createReader, filterCatalog, queryPath, queryTable } from './catalog.js';

const byId = id => document.getElementById(id);
const reader = createReader();
const result = byId('result');
const search = byId('search');
const query = byId('query');
const views = byId('views').querySelectorAll('button');
let items = [];
let selected;
let version;

function action(label, onClick, className = 'ui-button') {
  const button = element('button', className, label);
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

function fail(message, status) {
  if ([401, 403, 409, 503].includes(status)) clearCatalog();
  result.replaceChildren(feedback(message, true));
}

function load(path, render) {
  result.replaceChildren(feedback('正在读取…'));
  reader.read(path, render, fail);
}

function table(model) {
  const panel = listPage(model);
  if (model.rows.length) {
    panel.tabIndex = 0;
    panel.setAttribute('aria-label', '数据表格');
  }
  result.replaceChildren(panel);
}

function showDirectory() {
  const matches = filterCatalog(items, search.value);
  byId('count').textContent = '共 ' + matches.length + ' 个数据集';
  const buttons = matches.map(item => {
    const button = action(item.label, () => select(item), 'dataset');
    button.append(element('small', '', item.id));
    if (item === selected) button.setAttribute('aria-current', 'true');
    return button;
  });
  byId('items').replaceChildren(...buttons);
  if (!matches.length) byId('items').append(feedback(items.length ? '请尝试其他关键词' : '暂无数据集'));
}

function select(item) {
  const fromDirectory = byId('items').contains(document.activeElement);
  selected = item;
  showDirectory();
  byId('overview').hidden = false;
  byId('dataset-id').textContent = item.id;
  byId('title').textContent = item.label;
  byId('description').textContent = item.description;
  query.reset();
  byId('columns').replaceChildren(...item.fields.map(({ name, label }) => {
    const input = element('input', '');
    input.type = 'checkbox';
    input.name = 'column';
    input.value = name;
    input.defaultChecked = true;
    const wrapper = element('label', '');
    wrapper.append(input, label || name);
    return wrapper;
  }));
  showView('fields');
  if (fromDirectory) byId('items').querySelector('[aria-current]')?.focus();
}

function showLineage({ edges }) {
  const label = id => items.find(item => item.id === id)?.label || id;
  const rows = edges.map(({ from, to }) => ({ from: label(from), to: label(to) }));
  table({
    columns: [{ key: 'from', label: '上游数据集' }, { key: 'to', label: '下游数据集' }],
    rows, empty: '未发现可见的上下游关系',
  });
}

function showQuality({ checks }) {
  const labels = new Map(selected.fields.map(field => [field.name, field.label]));
  table({
    columns: [
      { key: 'name', label: '检查项目' },
      { key: 'total', label: '检查数' },
      { key: 'failed', label: '异常数' },
      { key: 'status', label: '检查结果' },
    ],
    rows: checks.map(check => ({
      ...check,
      name: labels.get(check.name) ?? check.name,
      status: !check.total ? '暂无记录' : check.failed === 0 ? '通过' : '有异常',
    })),
    empty: '暂无质量检查结果',
  });
  result.querySelectorAll('tbody tr').forEach((row, i) => {
    if (checks[i].failed > 0) row.classList.add('failed');
  });
}

function showView(view) {
  reader.cancel();
  for (const button of views) {
    button.setAttribute('aria-pressed', String(button.dataset.view === view));
  }
  const params = new URLSearchParams({ id: selected.id });
  query.hidden = view !== 'query';
  if (view === 'lineage') return load('/api/lineage?' + params, showLineage);
  if (view === 'quality') return load('/api/quality?' + params, showQuality);
  if (view === 'query') return result.replaceChildren(feedback('选好字段后点击“查询”。'));
  table({
    columns: [{ key: 'label', label: '字段名称' }, { key: 'name', label: '字段标识' }],
    rows: selected.fields, empty: '暂无可见字段',
  });
}

function fetchPage(request) {
  let path;
  try {
    path = queryPath(request);
  } catch (error) {
    reader.cancel();
    fail(error.message);
    return;
  }
  load(path, data => {
    table(queryTable(data, request, selected.fields));
    const { page, size, total } = data;
    const pager = element('div', 'ui-toolbar pager');
    pager.append(element('span', 'meta', '共 ' + total + ' 条'));
    if (total > size) {
      const turn = next => fetchPage({ ...request, page: next });
      const prev = action('上一页', () => turn(page - 1));
      const next = action('下一页', () => turn(page + 1));
      prev.disabled = page <= 1;
      next.disabled = page * size >= total;
      pager.append(prev, page + ' / ' + Math.ceil(total / size), next);
    }
    result.append(pager);
  });
}

function clearCatalog() {
  search.disabled = true;
  search.value = '';
  items = [];
  selected = undefined;
  version = undefined;
  byId('overview').hidden = true;
  query.reset();
  query.hidden = true;
  byId('columns').replaceChildren();
  byId('version').removeAttribute('title');
  for (const id of ['items', 'count', 'version', 'dataset-id', 'title', 'description']) byId(id).replaceChildren();
}

function refresh() {
  clearCatalog();
  load('/api/catalog', catalog => {
    items = catalog.items;
    version = catalog.version;
    byId('version').textContent = '目录版本 ' + version;
    byId('version').title = version;
    search.disabled = false;
    if (items.length) return select(items[0]);
    showDirectory();
    result.replaceChildren(feedback('暂无可查看的数据集'));
  });
}

byId('refresh').addEventListener('click', refresh);
search.addEventListener('input', showDirectory);
for (const button of views) button.addEventListener('click', () => showView(button.dataset.view));
query.addEventListener('input', () => {
  reader.cancel();
  result.replaceChildren(feedback('筛选条件已变化，请重新查询。'));
});
query.addEventListener('submit', event => {
  event.preventDefault();
  const form = new FormData(query);
  fetchPage({ id: selected.id, columns: form.getAll('column'), page: 1, q: form.get('q').trim(), version });
});
refresh();
