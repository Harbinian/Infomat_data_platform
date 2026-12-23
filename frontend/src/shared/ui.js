// Use text nodes for every label, including API strings.
/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {string} className
 * @param {string} [text]
 */
export function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
/** @param {string} message */
export function feedback(message, error = false) {
  const node = element('div', error ? 'ui-error' : 'ui-empty', message);
  node.setAttribute('role', error ? 'alert' : 'status');
  return node;
}
/**
 * @typedef {{label:string,id:string,visible_roles:string[]}} MenuItem
 * @param {MenuItem[]} items
 * @param {string} current
 * @param {string[]} [roles]
 * @param {(id:string)=>void} [onSelect]
 */
export function navigate(items, current, roles = [], onSelect) {
  const nav = element('nav', 'ui-nav');
  for (const item of items) {
    if (!item.visible_roles.some((role) => role === 'all' || roles.includes(role))) continue;
    const link = element('a', 'ui-button', item.label);
    link.href = '#' + item.id;
    if (item.id === current) link.setAttribute('aria-current', 'page');
    if (onSelect)
      link.addEventListener('click', (event) => {
        event.preventDefault();
        onSelect(item.id);
      });
    nav.append(link);
  }
  return nav;
}
/** @param {string[]} labels */
export function breadcrumb(labels) {
  const nav = element('nav', 'ui-breadcrumb');
  nav.setAttribute('aria-label', '当前位置');
  labels.forEach((label, i) => {
    if (i) nav.append(' / ');
    nav.append(element('span', '', label));
  });
  return nav;
}
/**
 * @param {HTMLElement} host
 * @param {{items:MenuItem[],current:string,roles:string[],onSelect:(id:string)=>void,labels:string[],content:HTMLElement}} model
 */
export function mountShell(host, { items, current, roles, onSelect, labels, content }) {
  host.classList.add('ui-shell');
  host.replaceChildren(navigate(items, current, roles, onSelect), breadcrumb(labels), content);
}
/** @param {string} title @param {HTMLElement} content */
export function dialog(title, content) {
  const box = element('dialog', 'ui-dialog');
  box.setAttribute('aria-label', title);
  const close = element('button', 'ui-button', '关闭');
  close.type = 'button';
  close.addEventListener('click', () => box.close());
  box.append(element('h2', '', title), content, close);
  box.addEventListener('close', () => box.remove(), { once: true });
  document.body.append(box);
  box.showModal();
  return box;
}
/** @param {{filters?:HTMLElement,columns:{label:string,key:string}[],rows:Record<string,unknown>[],empty?:string}} model */
export function listPage({ filters, columns, rows, empty = '没有符合条件的记录' }) {
  const root = element('section', 'ui-panel');
  if (filters) {
    filters.classList.add('ui-toolbar');
    root.append(filters);
  }
  if (!rows.length) {
    root.append(feedback(empty));
    return root;
  }
  const table = element('table', 'ui-list');
  const head = table.createTHead().insertRow();
  for (const column of columns) head.append(element('th', '', column.label));
  const body = table.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const column of columns) tr.insertCell().textContent = String(row[column.key] ?? '');
  }
  root.append(table);
  return root;
}
