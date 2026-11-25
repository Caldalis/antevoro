import type { ToolDef } from './types.ts';
import { obj, str, num } from './types.ts';

// 读工作区里的文档（read_doc）：表格、文档、幻灯片、PDF 转成带结构的文字。这是现成的一条路，不是唯一的一条

export const readDoc: ToolDef = {
  spec: {
    type: 'function', name: 'read_doc',
    description: '读工作区里一个文件的文字：xlsx（每个工作表的范围、前几十行、公式与错误值单列、隐藏表有标记）、docx（标题层级、表格、批注、修订）、pptx（每页标题、正文、备注）、PDF、doc 与 rtf，以及各种文本。只读工作区内的文件，凭据类不读，读到的字先洗掉像密钥的东西。路径可以是绝对路径，也可以相对工作区根目录。长的结果带 next_offset，再调时给 offset 翻页。这是现成的一条路，不是唯一的：大表格要计算、要对比两份文件、或这里读不了的格式，派一只手用 shell 处理更合适，怎么读你自己定。',
    inputSchema: obj({
      path: str('文件路径：绝对路径，或相对工作区根目录'),
      max_chars: num('最多返回多少字，默认 12000，500 到 60000 之间'),
      offset: num('从第几个字开始，翻页用，默认 0'),
    }, ['path']),
  },
  handle(a, ctx) {
    if (!ctx.docs) return { ok: false, rejected: '读文档没有接上' };
    return ctx.docs.read({ path: a.path, max_chars: a.max_chars ?? null, offset: a.offset ?? null });
  },
};
