import type { ToolDef } from './types.ts';
import { obj, str, num, bool } from './types.ts';

// 心智的联网（D76）：线程本身仍关网，这两个工具由 daemon 执行、逐条记账。手用同一对（hands.ts）

export const SEARCH_SPEC = {
  type: 'function' as const, name: 'web_search',
  description: '上网搜。你的知识有截止日期，用户用的东西可能比你知道的新：版本、API、工具、报错、价格、现在的做法，判断之前先查。返回最相关的几条结果（标题、链接、日期、原文摘录）与来源列表；结论由你下，要看原文用 web_fetch。查询词会离开这台机器、全部记账，别把代码、密钥、用户的私事写进去。',
  inputSchema: obj({
    query: str('搜索词，短而具体，像在搜索框里敲的那样'),
    want: str('想从结果里知道什么（如"最新稳定版的版本号与发布日期"），帮取数的一方挑重点；可省'),
  }, ['query']),
};

export const FETCH_SPEC = {
  type: 'function' as const, name: 'web_fetch',
  description: '读一个网页的正文（http、https；PDF 也行）。只 GET、不带登录状态，所以要登录才能看的页面读不到；本机、内网地址不连。长页面分段读：结果里有 next_offset 就带上 offset 再调。全文另存成一个文件（结果里的 saved_to），大页面、JSON 接口直接用你自己的 shell 处理它（jq、rg、python），比翻页快。links: true 会附上页面里的链接，顺着往下读。',
  inputSchema: obj({
    url: str('网址'),
    max_chars: num('这次最多返回多少字，默认 12000，500 到 60000 之间'),
    offset: num('从第几个字开始，翻页用，默认 0'),
    links: bool('附上页面里的链接（最多 80 条），默认不附'),
  }, ['url']),
};

export const webSearch: ToolDef = {
  spec: SEARCH_SPEC,
  handle(a, ctx) {
    if (!ctx.web) return { ok: false, rejected: '联网没有接上' };
    return ctx.web.search({ query: a.query, want: a.want ?? null }, { kind: 'chief', ref: ctx.wakeId });
  },
};

export const webFetch: ToolDef = {
  spec: FETCH_SPEC,
  handle(a, ctx) {
    if (!ctx.web) return { ok: false, rejected: '联网没有接上' };
    return ctx.web.fetch({ url: a.url, max_chars: a.max_chars ?? null, offset: a.offset ?? null, links: a.links ?? null }, { kind: 'chief', ref: ctx.wakeId });
  },
};
