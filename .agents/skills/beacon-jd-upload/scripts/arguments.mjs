import { readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';

const file = process.argv[2];
if (!file || process.argv.length !== 3) throw new Error('指定一份 DOCX 或 UTF-8 TXT 文件');
const extension = extname(file).toLowerCase();
if (!['.docx', '.txt'].includes(extension)) throw new Error('仅支持 DOCX 和 TXT');
const stat = statSync(file);
if (!stat.isFile() || stat.size > 3 * 1024 * 1024 || !stat.size) throw new Error('需要不超过 3 MiB 的非空文件');
const bytes = readFileSync(file);
if (extension === '.docx') {
  process.stdout.write(JSON.stringify({ docx_base64: bytes.toString('base64') }));
} else {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (!text.trim() || text.length > 100000) throw new Error('文本为空或超过限制');
  process.stdout.write(JSON.stringify({ text }));
}
