import { crc32, inflateRawSync } from 'node:zlib';
import { invalid } from './model.ts';

const maxXml = 4 * 1024 * 1024;

// Inspect only the Word body. Never unpack client filenames or follow external relationships.
function wordBody(zip: Buffer) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (end < 0 || end + 22 > zip.length || zip.readUInt32LE(0) !== 0x04034b50) throw Error();
  const count = zip.readUInt16LE(end + 10);
  if (count > 4096) throw Error();
  let offset = zip.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw Error();
    const start = offset + 46;
    const nameEnd = start + zip.readUInt16LE(offset + 28);
    if (zip.toString('utf8', start, nameEnd) === 'word/document.xml') {
      const method = zip.readUInt16LE(offset + 10);
      const size = zip.readUInt32LE(offset + 24);
      const local = zip.readUInt32LE(offset + 42);
      if (size > maxXml || zip.readUInt16LE(offset + 8) & 1 || ![0, 8].includes(method)
        || zip.readUInt32LE(local) !== 0x04034b50) throw Error();
      const data = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const stop = data + zip.readUInt32LE(offset + 20);
      if (stop > zip.length) throw Error();
      const raw = zip.subarray(data, stop);
      const xml = method === 8 ? inflateRawSync(raw, { maxOutputLength: maxXml }) : raw;
      if (xml.length !== size || crc32(xml) !== zip.readUInt32LE(offset + 16)) throw Error();
      return new TextDecoder('utf-8', { fatal: true }).decode(xml);
    }
    offset = nameEnd + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  throw Error();
}

function docxText(encoded: string) {
  try {
    const zip = Buffer.from(encoded, 'base64');
    if (zip.toString('base64') !== encoded) throw Error();
    const xml = wordBody(zip);
    if (!/<w:body[\s>]/.test(xml) || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw Error();
    const parts: string[] = [];
    for (const match of xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<\/w:p>|<w:(?:br|cr|tab)\b[^>]*\/>/g)) {
      parts.push(match[1] ?? (match[0].startsWith('<w:tab') ? ' ' : '\n'));
    }
    return parts.join('').replace(/&#(x[\da-f]+|\d+);/gi, (_, n: string) =>
      String.fromCodePoint(n.toLowerCase().startsWith('x') ? parseInt(n.slice(1), 16) : Number(n)))
      .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&');
  } catch { throw invalid('无法读取 DOCX 正文，请使用未加密的 Word 文档或上传纯文本'); }
}

const sections = {
  工作职责: 'duties', 岗位职责: 'duties', 职位职责: 'duties', 工作内容: 'duties',
  任职要求: 'requirements', 任职资格: 'requirements', 岗位要求: 'requirements', 职位要求: 'requirements',
  寻访说明: 'sourcing', 寻访要求: 'sourcing', 内部备注: 'sourcing', 寻访建议: 'sourcing',
  企业简介: 'introduction', 公司简介: 'introduction', 公司介绍: 'introduction',
  所在部门: 'department', 所属部门: 'department', 部门: 'department',
  职位名称: 'title', 岗位名称: 'title', 客户公司: 'company', 公司名称: 'company',
  工作地点: 'city', 工作城市: 'city', 薪资待遇: 'salary', 薪资: 'salary', 年薪: 'salary',
} as const;
const heading = new RegExp('^(?:[一二三四五六七八九0-9]+[、.．]\\s*)?[【\\[]?(' +
  Object.keys(sections).join('|') + ')(?:[】\\]]|[:：]|$)\\s*[:：]?\\s*(.*)$');

export interface JdInput { text?: string; docx_base64?: string; jd_id?: string }
export interface JdQuery { jd_id: string; version?: number; include_source?: boolean }
export type JdSnapshot = ReturnType<typeof parseJd>;

export function parseJd(input: JdInput) {
  if ((input.text === undefined) === (input.docx_base64 === undefined)) throw invalid('请提供一份 DOCX 或纯文本');
  const text = input.text ?? docxText(input.docx_base64!);
  if (text.length > 100_000 || !text.trim() || text.includes('\0')) throw invalid('JD 正文须为 1 至 100000 个字符');
  const single = new Set(['title', 'company', 'city', 'salary', 'department']);
  const fields = { title: '', company: '', city: '', salary: '', duties: '', requirements: '', department: '',
    sourcing: '', introduction: '', other: '' };
  type Field = keyof typeof fields;
  let section: Field = 'other';
  const lines = text.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
  for (const [index, line] of lines.entries()) {
    const hit = heading.exec(line);
    if (hit) {
      section = sections[hit[1] as keyof typeof sections];
      if (hit[2]) {
        const value = hit[1] === '年薪' ? '年薪' + hit[2] : hit[2];
        fields[section] += (fields[section] ? '\n' : '') + value;
        if (single.has(section)) section = 'other';
      }
      continue;
    }
    if (index === 0 && line.length <= 80 && !/[:：]/.test(line)) { fields.title = line; continue; }
    if (/^base\s*[:：]?/i.test(line)) {
      fields.city = line.replace(/^base\s*[:：]?\s*/i, '').split(/[，,；;]/)[0]!.trim();
      fields.salary = line.match(/\d+(?:\.\d+)?\s*[万wWkK]?\s*[-~至—–]\s*\d+(?:\.\d+)?\s*[万wWkK]元?\s*[/／每]\s*[年月]/)?.[0] ?? '';
      section = 'other';
      if (fields.salary) continue;
    }
    if (['duties', 'requirements'].includes(section) && /^[^:：。；，、\d]{2,12}[:：]/.test(line)) section = 'other';
    fields[section] += (fields[section] ? '\n' : '') + line;
    if (single.has(section)) section = 'other';
  }
  fields.company ||= fields.introduction.match(/^[^，,。\n（(]{2,70}?(?:有限公司|股份公司)/)?.[0] ?? '';
  const description = [fields.duties && '工作职责\n' + fields.duties, fields.requirements && '任职要求\n' + fields.requirements]
    .filter(Boolean).join('\n\n');
  const review = ['title', 'company', 'city', 'salary', 'duties', 'requirements'].filter(key => !fields[key as Field]);
  return { ...fields, public_description: fields.company ? description.replaceAll(fields.company, '公司') : description,
    review: [...review, 'category', 'salaryMonths', 'experience'], status: 'draft' as const };
}
