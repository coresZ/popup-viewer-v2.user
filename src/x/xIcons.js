// X 图标：只读克隆 X 页面实时 DOM 里的 SVG，拿到与 X 像素级一致的图标。
// 只 cloneNode，绝不移动/修改 X 的节点；取不到时返回 null，由调用方降级（不显示图标）。

const SELECTORS = {
  // 旧前端
  reply: ['[data-testid="reply"] svg'],
  repost: ['[data-testid="retweet"] svg'],
  like: ['[data-testid="like"] svg'],
  bookmark: ['[data-testid="bookmark"] svg'],
  share: ['[data-testid="share"] svg'],
  views: ['[data-testid="analytics"] svg', 'a[href$="/analytics"] svg'],
  verified: ['[data-testid="icon-verified"] svg', 'svg[aria-label*="认证"]', 'svg[aria-label*="Verified"]']
};

// 2026-11 新前端：data-testid 消失，互动按钮统一带 data-engagement-action，
// 图标本身是 <use href="#icon-..."> 引用页面精灵。
const ENGAGEMENT_ACTION = {
  reply: 'reply',
  repost: 'retweet',
  like: 'like',
  bookmark: 'bookmark',
  share: 'share'
};
Object.entries(ENGAGEMENT_ACTION).forEach(([name, action]) => {
  SELECTORS[name].unshift(`[data-engagement-action="${action}"] svg`);
});

// 精灵里的 symbol id（按钮图标缺失时的兜底）
const SYMBOL_IDS = {
  reply: 'icon-reply',
  repost: 'icon-repost',
  like: 'icon-heart',
  bookmark: 'icon-bookmark',
  share: 'icon-share-ios',
  views: 'icon-bar-chart',
  verified: 'icon-verified-premium-color'
};

const SVG_NS = 'http://www.w3.org/2000/svg';
const cache = new Map();

/**
 * 把 SVG 里所有 <use href="#symbol"> 换成 symbol 的实际内容。
 * 弹窗在 Shadow DOM 里，<use> 的片段引用按文档树解析，直接克隆会引用不到页面精灵；
 * 内联成 path 后不再依赖外部 symbol，亮/暗主题的 currentColor 也照常生效。
 */
function inlineSymbolUses(svg) {
  for (const use of [...svg.querySelectorAll('use')]) {
    const href = use.getAttribute('href') || use.getAttribute('xlink:href') || '';
    const id = href.startsWith('#') ? href.slice(1) : '';
    const symbol = id ? document.getElementById(id) : null;
    if (!symbol) continue;
    const fragment = document.createDocumentFragment();
    for (const child of [...symbol.childNodes]) fragment.appendChild(child.cloneNode(true));
    use.replaceWith(fragment);
  }
  return svg;
}

/** 新前端按钮未出现在页面上时，用精灵 symbol 现造一枚图标 */
function symbolIcon(name) {
  const symbol = document.getElementById(SYMBOL_IDS[name] || '');
  if (!symbol || String(symbol.tagName).toLowerCase() !== 'symbol') return null;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', symbol.getAttribute('viewBox') || '0 0 24 24');
  svg.setAttribute('fill', 'currentColor');
  for (const child of [...symbol.childNodes]) svg.appendChild(child.cloneNode(true));
  return svg;
}

/** 取一枚 X 图标（每次返回新节点，可直接插入 DOM） */
export function xIcon(name) {
  const cached = cache.get(name);
  if (cached) return cached.cloneNode(true);
  let source = null;
  for (const selector of SELECTORS[name] || []) {
    try {
      source = document.querySelector(selector);
    } catch (err) {
      source = null;
    }
    if (source && String(source.tagName).toLowerCase() === 'svg') break;
    source = null;
  }
  // 未命中**不缓存**：X 的 DOM 随页面变化（「查看」图标基本只在详情页存在），
  // 一旦把「这次没找到」缓存成 null，整个会话里这枚图标都不会再出现
  if (!source) source = symbolIcon(name);
  if (!source) return null;
  const clone = source.cloneNode(true);
  // 尺寸交给我们自己的 CSS，避免 X 的内联宽高/样式带进来
  clone.removeAttribute('width');
  clone.removeAttribute('height');
  clone.removeAttribute('style');
  clone.setAttribute('aria-hidden', 'true');
  clone.setAttribute('focusable', 'false');
  inlineSymbolUses(clone);
  cache.set(name, clone);
  return clone.cloneNode(true);
}

/** 预热：弹窗打开时 X 的帖子 DOM 一定在，一次性抓齐，避免渲染时逐枚查询 */
export function primeXIcons() {
  // 每次打开都重探（克隆一枚图标很便宜，缓存过期的代价却是整会话缺图标）
  cache.clear();
  for (const name of Object.keys(SELECTORS)) xIcon(name);
}
