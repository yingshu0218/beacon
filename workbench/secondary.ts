export type Breadcrumb = { label: string; href?: string };

const escapeText = (value: string) => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

export const chevron = '<svg class="secondary-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3.5 4.5 4.5L6 12.5"/></svg>';

export function breadcrumbs(ancestors: Breadcrumb[], current: string) {
  const links = ancestors.map(({ label, href }) => `<li>${href ? `<a href="${escapeText(href)}">${escapeText(label)}</a>` : escapeText(label)}${chevron}</li>`);
  return `<nav class="breadcrumbs" aria-label="页面路径"><ol>${links.join('')}<li aria-current="page">${escapeText(current)}</li></ol></nav>`;
}
