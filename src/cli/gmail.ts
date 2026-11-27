import { runAuth } from '../../plugins/gmail/auth.ts';
import { ANTEVORO_HOME, loadConfig } from '../shared/config.ts';

// antevoro gmail auth：邮件插件的一次性授权，生成插件读的 token 文件

export async function gmailCmd(sub: string | undefined, rest: string[]): Promise<void> {
  let clientFile: string | undefined, tokenFile: string | undefined, force = false;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--force') force = true;
    else if (rest[i] === '--token-file') tokenFile = rest[++i];
    else if (!clientFile) clientFile = rest[i];
  }
  if (sub !== 'auth' || !clientFile) {
    console.log('用法：antevoro gmail auth <client_secret.json> [--token-file 路径] [--force]');
    console.log('client_secret.json：Google Cloud 控制台里「桌面应用」类型的 OAuth 客户端，下载下来的那个文件；项目里要先启用 Gmail API');
    process.exit(1);
  }
  const configured = loadConfig(ANTEVORO_HOME).plugins.gmail?.options.token_file;
  const r = await runAuth({ clientFile, tokenFile: tokenFile ?? (typeof configured === 'string' ? configured : undefined), force, log: console.log });
  if (!r.ok) { console.log(`没成功：${r.why}`); process.exit(1); }
  console.log(`已存到 ${r.tokenFile}，只有你能读`);
  console.log(r.email ? `这份授权属于 ${r.email}` : `授权拿到了，但读邮箱资料没成功：${r.profileWhy}`);
  if (r.missing.length) console.log(`没授到：${r.missing.map((s) => s.split('/').pop()).join('、')}；对应的功能（读信、存草稿、发信）用不了，要的话加 --force 重来一次并勾上`);
  console.log('下一步：设置 → 插件 里打开邮件，再 antevoro service restart');
}
