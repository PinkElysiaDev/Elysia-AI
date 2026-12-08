#!/usr/bin/env node
/**
 * Elysia-AI 文档一致性自动化自检脚本（零第三方依赖，纯 ESM，Node >= 24.9）
 *
 * 检查项：
 *   1. 相对 Markdown 链接完整性（忽略外链与纯锚点）
 *   2. docs/40-modules/<domain>/<module>.md 全部 19 份子模块页深度与核心章节完整性
 *   3. TS 代码块语法红线（erasableSyntaxOnly / 构造函数参数属性 / Zod v4 .default({}) / 纯 ESM / 无通配符事件）
 *   4. 权威服务键（ctx.<key>）与 12 张核心数据库表名一致性校验
 *   5. 半成品占位词扫描（智能排除规则说明与上游源码引注）
 *   6. 结构化汇总输出（有 FAIL 退出码 1，全通过退出码 0）
 *
 * 用法：
 *   node scripts/docs-check.mjs
 *   node scripts/docs-check.mjs --strict-modules   # 强制要求 19 份子模块页全部存在
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DOCS_DIR = path.join(REPO_ROOT, 'docs');
const MODULES_DIR = path.join(DOCS_DIR, '40-modules');

const STRICT_MODULES = process.argv.includes('--strict-modules');

// ═══════════════════════════════════════════════════════════════════════════
// 权威白名单定义（单一真相来源对齐 20-plugin-and-service-api.md & 30-database-schema.md）
// ═══════════════════════════════════════════════════════════════════════════

/** 15 个核心业务服务键 */
const BUSINESS_SERVICES = new Set([
  'config',
  'loader',
  'db',
  'protocol',
  'runtime',
  'commands',
  'permissions',
  'filters',
  'identity',
  'i18n',
  'scheduler',
  'llm',
  'agent',
  'fusion',
  'webui',
]);

/** 4 个 Cordis v4 内置底座服务键 */
const CORDIS_SERVICES = new Set([
  'events',
  'logger',
  'reflect',
  'registry',
]);

/** 合法的 Context 方法与内置属性 */
const CONTEXT_METHODS = new Set([
  'on',
  'once',
  'off',
  'emit',
  'parallel',
  'serial',
  'bail',
  'waterfall',
  'effect',
  'plugin',
  'inject',
  'get',
  'set',
  'provide',
  'extend',
  'isolate',
  'intercept',
  'mixin',
  'accessor',
  'fiber',
  'baseUrl',
  'root',
  'scope',
  'state',
  'signal',
  'decline',
  'uid',
  'name',
  'id',
  'dispose',
]);

/** 官方 L6 扩展插件公开服务键（与 15 核心业务服务严格分账，详见 docs/60-vtuber-plugins/） */
const OFFICIAL_PLUGIN_SERVICES = new Set([
  'bililive',
  'audio',
  'live2d',
  'jukebox',
  'tts',
  'liveStudio',
]);

const ALLOWED_CTX_KEYS = new Set([
  ...BUSINESS_SERVICES,
  ...CORDIS_SERVICES,
  ...CONTEXT_METHODS,
  ...OFFICIAL_PLUGIN_SERVICES,
]);

/** 明确禁止的同义词/拼写错误服务键（非反例说明语境下直接 FAIL） */
const FORBIDDEN_CTX_ALIASES = new Map([
  ['database', 'db'],
  ['cmd', 'commands'],
  ['command', 'commands'],
  ['perm', 'permissions'],
  ['permission', 'permissions'],
  ['filter', 'filters'],
  ['schedule', 'scheduler'],
  ['cron', 'scheduler'],
  ['ui', 'webui'],
  ['web', 'webui'],
  ['bot', 'protocol'],
  ['bots', 'protocol'],
  ['adapter', 'protocol'],
  ['adapters', 'protocol'],
  ['log', 'logger'],
  ['event', 'events'],
  ['model', 'llm'],
  ['models', 'llm'],
  ['provider', 'llm'],
  ['providers', 'llm'],
  ['memory', 'agent'],
  ['memories', 'agent'],
  ['tool', 'agent'],
  ['tools', 'agent'],
  ['session', 'runtime'],
  ['sessions', 'agent'],
]);

/** 12 张权威核心数据库表 */
const CORE_TABLES = new Set([
  'schema_migrations',
  'users',
  'identities',
  'channels',
  'channel_rules',
  'permission_policies',
  'scheduled_jobs',
  'agent_sessions',
  'agent_events',
  'agent_approvals',
  'agent_memories',
  'config_revisions',
]);

const EXPECTED_MODULE_COUNT = 19;
const MIN_MODULE_LINES = 80;
const MIN_MODULE_H2 = 3;

/** 子模块页核心结构维度（至少覆盖 3 个维度） */
const MODULE_DIMENSION_PATTERNS = [
  {
    name: '定位与职责',
    pattern: /职责|定位|概述|背景|简介|目标|为什么|设计理念|核心概念|一句话/,
  },
  {
    name: '架构与边界',
    pattern: /架构|边界|依赖|分层|拓扑|结构|流程|状态机|生命周期|目录/,
  },
  {
    name: 'API与契约',
    pattern: /API|接口|契约|类型|Schema|配置|事件|方法|表结构|数据模型|协议/i,
  },
  {
    name: '测试与容错',
    pattern: /测试|验收|错误|异常|容错|恢复|安全|性能|风险|门禁|降级|约束/,
  },
];

// ═══════════════════════════════════════════════════════════════════════════
// 工具函数
// ═══════════════════════════════════════════════════════════════════════════

function toPosixRel(absPath) {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join('/');
}

function collectMarkdownFiles() {
  const results = [];
  const readmePath = path.join(REPO_ROOT, 'README.md');
  if (fs.existsSync(readmePath)) {
    results.push(readmePath);
  }

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        results.push(fullPath);
      }
    }
  }

  walk(DOCS_DIR);
  results.sort((a, b) => toPosixRel(a).localeCompare(toPosixRel(b)));
  return results;
}

/**
 * 解析 Markdown 中的围栏代码块，同时返回“块外正文行”（保留原始行号）
 */
function parseMarkdownStructure(content) {
  const lines = content.split(/\r?\n/);
  const codeBlocks = [];
  const proseLines = [];

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let blockLang = '';
  let blockStartLine = 0;
  let blockLines = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    const line = lines[idx];

    if (!inFence) {
      const openMatch = line.match(/^\s*(`{3,}|~{3,})\s*([^\s`~]*)/);
      if (openMatch) {
        inFence = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        blockLang = (openMatch[2] || '').toLowerCase();
        blockStartLine = lineNo + 1;
        blockLines = [];
      } else {
        proseLines.push({ lineNo, text: line });
      }
    } else {
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        codeBlocks.push({
          lang: blockLang,
          startLine: blockStartLine,
          lines: blockLines,
        });
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        blockLang = '';
        blockLines = [];
      } else {
        blockLines.push({ lineNo, text: line });
      }
    }
  }

  // 处理未闭合代码块
  if (inFence && blockLines.length > 0) {
    codeBlocks.push({
      lang: blockLang,
      startLine: blockStartLine,
      lines: blockLines,
    });
  }

  return { lines, codeBlocks, proseLines };
}

/**
 * 去除一行 Markdown 中的行内反引号片段，避免把示例语法误识别为链接
 */
function stripInlineCode(line) {
  return line.replace(/`+[^`]*`+/g, '');
}

/**
 * 剥离 TS/JS 代码块中的注释（保留行号对齐），防止注释中的文字触发误报
 */
function stripTsCommentsPreservingLines(blockLines) {
  let inBlockComment = false;
  return blockLines.map(({ lineNo, text }) => {
    let out = '';
    let i = 0;
    let inString = null;

    while (i < text.length) {
      const ch = text[i];
      const next = text[i + 1];

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          out += '  ';
          i += 2;
        } else {
          out += ' ';
          i += 1;
        }
        continue;
      }

      if (inString) {
        out += ch;
        if (ch === '\\' && i + 1 < text.length) {
          out += next;
          i += 2;
          continue;
        }
        if (ch === inString) {
          inString = null;
        }
        i += 1;
        continue;
      }

      if (ch === "'" || ch === '"' || ch === '`') {
        inString = ch;
        out += ch;
        i += 1;
        continue;
      }

      if (ch === '/' && next === '/') {
        break;
      }

      if (ch === '/' && next === '*') {
        inBlockComment = true;
        out += '  ';
        i += 2;
        continue;
      }

      out += ch;
      i += 1;
    }

    return { lineNo, text: out, raw: text };
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// 五项检查实现
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 检查 1：相对 Markdown 链接完整性
 */
function checkRelativeLinks(docs) {
  const failures = [];
  let checkedCount = 0;

  const linkRegex = /!?\[[^\]]*\]\(([^)]+)\)/g;

  for (const doc of docs) {
    for (const { lineNo, text } of doc.proseLines) {
      const cleaned = stripInlineCode(text);
      linkRegex.lastIndex = 0;
      let match;
      while ((match = linkRegex.exec(cleaned)) !== null) {
        let rawTarget = match[1].trim();
        // 去掉可选标题部分，如 (./foo.md "title") 或 <./foo bar.md>
        if (rawTarget.startsWith('<') && rawTarget.includes('>')) {
          rawTarget = rawTarget.slice(1, rawTarget.indexOf('>')).trim();
        } else {
          rawTarget = rawTarget.split(/\s+/)[0];
        }

        if (
          !rawTarget ||
          rawTarget.startsWith('#') ||
          /^(?:https?:|mailto:|tel:|data:|file:|javascript:|conversation:)/i.test(rawTarget)
        ) {
          continue;
        }

        const pathWithoutHash = rawTarget.split('#')[0].split('?')[0];
        if (!pathWithoutHash) continue;

        checkedCount += 1;

        let decoded;
        try {
          decoded = decodeURIComponent(pathWithoutHash);
        } catch {
          decoded = pathWithoutHash;
        }

        const resolved = path.resolve(path.dirname(doc.absPath), decoded);
        if (!fs.existsSync(resolved)) {
          failures.push(`${doc.relPath}:${lineNo} -> 断链 "${rawTarget}"`);
        }
      }
    }
  }

  return {
    name: '1. 相对链接完整性',
    status: failures.length > 0 ? 'FAIL' : 'PASS',
    summary: `共校验 ${checkedCount} 条相对链接，发现 ${failures.length} 处断链`,
    failures,
    warnings: [],
  };
}

/**
 * 检查 2：docs/40-modules/<domain>/<module>.md 全部 19 份子模块页结构完整性
 */
function checkModuleDocs(docs) {
  const failures = [];
  const warnings = [];

  const moduleDocs = docs.filter((doc) => {
    const rel = doc.relPath;
    if (!rel.startsWith('docs/40-modules/')) return false;
    const parts = rel.split('/');
    // 精确匹配两级子目录 docs/40-modules/<domain>/<module>.md
    return parts.length === 4 && parts[3].endsWith('.md');
  });

  if (moduleDocs.length < EXPECTED_MODULE_COUNT) {
    const msg = `当前检测到 ${moduleDocs.length}/${EXPECTED_MODULE_COUNT} 份子模块页（docs/40-modules/*/*.md）`;
    if (STRICT_MODULES) {
      failures.push(`${msg}（--strict-modules 模式下要求 ${EXPECTED_MODULE_COUNT} 份全部就绪）`);
    } else {
      warnings.push(`${msg}；所有子模块页落盘后请以 --strict-modules 复核`);
    }
  } else if (moduleDocs.length > EXPECTED_MODULE_COUNT) {
    warnings.push(
      `检测到 ${moduleDocs.length} 份子模块页，多于预期基线 ${EXPECTED_MODULE_COUNT} 份，请确认索引是否同步`,
    );
  }

  for (const doc of moduleDocs) {
    const lineCount = doc.lines.length;
    const h2Headings = doc.proseLines
      .filter((l) => /^##\s+/.test(l.text))
      .map((l) => l.text);

    if (lineCount < MIN_MODULE_LINES) {
      failures.push(
        `${doc.relPath} 深度不足：仅 ${lineCount} 行（要求 >= ${MIN_MODULE_LINES} 行）`,
      );
    }

    if (h2Headings.length < MIN_MODULE_H2) {
      failures.push(
        `${doc.relPath} 章节不足：仅 ${h2Headings.length} 个二级标题（要求 >= ${MIN_MODULE_H2} 个）`,
      );
    }

    const headingsText = doc.proseLines
      .filter((l) => /^#{1,4}\s+/.test(l.text))
      .map((l) => l.text)
      .join('\n');

    const matchedDimensions = MODULE_DIMENSION_PATTERNS.filter(
      (dim) => dim.pattern.test(headingsText) || dim.pattern.test(doc.content),
    );
    if (matchedDimensions.length < 3) {
      const missing = MODULE_DIMENSION_PATTERNS.filter(
        (dim) => !matchedDimensions.includes(dim),
      ).map((d) => d.name);
      failures.push(
        `${doc.relPath} 缺少核心结构维度（仅覆盖 ${matchedDimensions.length}/4，缺失：${missing.join('、')}）`,
      );
    }
  }

  const status = failures.length > 0 ? 'FAIL' : warnings.length > 0 ? 'WARN' : 'PASS';
  return {
    name: '2. 子模块页结构完整性',
    status,
    summary: `已扫描 ${moduleDocs.length}/${EXPECTED_MODULE_COUNT} 份子模块页，${failures.length} 处不达标，${warnings.length} 条提示`,
    failures,
    warnings,
  };
}

/**
 * 扫描剥离注释后的 TS 行，识别 constructor(...) 参数列表中的参数属性
 * （如 private / public / protected / readonly xxx: T），违反 erasableSyntaxOnly: true。
 */
function findConstructorParamProperties(strippedLines) {
  const hits = [];
  const seenLines = new Set();
  let inCtor = false;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  let inTypeAnnotation = false;
  let inDefaultValue = false;
  let atParamStart = false;
  let paramBuffer = '';
  let paramStartEntry = null;

  const paramPropRe =
    /^\s*(?:override\s+)?(?:public|private|protected|readonly)\s+(?:readonly\s+)?[A-Za-z_$][\w$]*(?:\s*[?:=]|\s*$)/;

  const flushParam = () => {
    if (paramStartEntry && paramPropRe.test(paramBuffer) && !seenLines.has(paramStartEntry.lineNo)) {
      seenLines.add(paramStartEntry.lineNo);
      hits.push(paramStartEntry);
    }
    paramBuffer = '';
    paramStartEntry = null;
    inTypeAnnotation = false;
    inDefaultValue = false;
    atParamStart = true;
  };

  for (const entry of strippedLines) {
    const text = entry.text;
    let i = 0;
    let inString = null;

    while (i < text.length) {
      const ch = text[i];

      if (inString) {
        if (ch === '\\' && i + 1 < text.length) {
          i += 2;
          continue;
        }
        if (ch === inString) inString = null;
        i += 1;
        continue;
      }

      if (ch === "'" || ch === '"' || ch === '`') {
        inString = ch;
        i += 1;
        continue;
      }

      if (!inCtor) {
        if (ch === 'c' && /^constructor\s*\(/.test(text.slice(i))) {
          const prev = i > 0 ? text[i - 1] : '';
          if (!/[A-Za-z0-9_$.]/.test(prev)) {
            const match = text.slice(i).match(/^constructor\s*\(/);
            i += match[0].length;
            inCtor = true;
            parenDepth = 1;
            braceDepth = 0;
            bracketDepth = 0;
            angleDepth = 0;
            inTypeAnnotation = false;
            inDefaultValue = false;
            atParamStart = true;
            paramBuffer = '';
            paramStartEntry = null;
            continue;
          }
        }
        i += 1;
        continue;
      }

      if (ch === '(') {
        parenDepth += 1;
        i += 1;
        continue;
      }
      if (ch === ')') {
        parenDepth -= 1;
        if (parenDepth === 0) {
          flushParam();
          inCtor = false;
        }
        i += 1;
        continue;
      }

      if (parenDepth === 1) {
        if ((inTypeAnnotation || inDefaultValue) && ch === '=' && text[i + 1] === '>') {
          i += 2;
          continue;
        }

        if (ch === '{') {
          braceDepth += 1;
        } else if (ch === '}' && braceDepth > 0) {
          braceDepth -= 1;
        } else if (ch === '[') {
          bracketDepth += 1;
        } else if (ch === ']' && bracketDepth > 0) {
          bracketDepth -= 1;
        } else if (ch === '<') {
          angleDepth += 1;
        } else if (ch === '>' && angleDepth > 0) {
          angleDepth -= 1;
        } else if (
          ch === ',' &&
          braceDepth === 0 &&
          bracketDepth === 0 &&
          angleDepth === 0
        ) {
          flushParam();
          i += 1;
          continue;
        }

        if (braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
          if (!inTypeAnnotation && !inDefaultValue) {
            if (ch === ':') {
              paramBuffer += ch;
              inTypeAnnotation = true;
            } else if (ch === '=') {
              paramBuffer += ch;
              inDefaultValue = true;
            } else {
              if (atParamStart && /\S/.test(ch)) {
                paramStartEntry = entry;
                atParamStart = false;
              }
              paramBuffer += ch;
            }
          }
        }
      }

      i += 1;
    }

    if (inCtor && !inTypeAnnotation && !inDefaultValue) {
      paramBuffer += ' ';
    }
  }

  return hits;
}

/**
 * 检查 3：TypeScript 语法红线扫描（erasableSyntaxOnly + Zod v4 陷阱 + 纯 ESM + 无通配符事件）
 */
function checkTypeScriptGuardrails(docs) {
  const failures = [];
  let blockCount = 0;

  const rules = [
    {
      id: 'NO_ENUM',
      label: '禁止 TypeScript enum / const enum（违反 erasableSyntaxOnly）',
      regex: /^\s*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+[A-Za-z_$][\w$]*/,
    },
    {
      id: 'NO_DECORATOR_INJECT',
      label: '禁止装饰器 @Inject(...)（违反 erasableSyntaxOnly）',
      regex: /@Inject(?:able)?\s*\(/,
    },
    {
      id: 'NO_REQUIRE_CACHE',
      label: '禁止 CJS require.cache（违反纯 ESM 铁律）',
      regex: /\brequire\.cache\b/,
    },
    {
      id: 'NO_EVENT_WILDCARD',
      label: '禁止事件通配符订阅 ctx.on/once("...*")（Cordis v4 仅支持精确事件名）',
      regex: /(?<![A-Za-z0-9_$])ctx\.(?:on|once)\s*\(\s*(['"`])[^'"`]*\*[^'"`]*\1/,
    },
  ];

  for (const doc of docs) {
    for (const block of doc.codeBlocks) {
      if (!['ts', 'typescript', 'tsx'].includes(block.lang)) continue;
      blockCount += 1;

      const strippedLines = stripTsCommentsPreservingLines(block.lines);
      for (const { lineNo, text, raw } of strippedLines) {
        if (!text.trim()) continue;
        for (const rule of rules) {
          if (rule.regex.test(text)) {
            failures.push(
              `${doc.relPath}:${lineNo} [${rule.id}] ${rule.label} -> ${raw.trim()}`,
            );
          }
        }
      }

      // 3.1 硬检测：TypeScript 构造函数参数属性（违反 erasableSyntaxOnly: true）
      for (const hit of findConstructorParamProperties(strippedLines)) {
        failures.push(
          `${doc.relPath}:${hit.lineNo} [NO_CTOR_PARAM_PROPERTY] 禁止 TypeScript 构造函数参数属性（违反 erasableSyntaxOnly: true，应改为显式类字段赋值） -> ${hit.raw.trim()}`,
        );
      }

      // 3.2 硬检测：Zod v4 陷阱 .default({})（在含 z.object 上下文的 TS 代码块中应改为 .prefault({})，豁免 z.record(...).default({})）
      const hasZodObject = strippedLines.some(({ text }) => /\bz\.object\b/.test(text));
      if (hasZodObject) {
        const joinedText = strippedLines.map((l) => l.text).join('\n');
        const zodDefaultEmptyObjRe = /\.default\s*\(\s*\{\s*\}\s*\)/g;
        let match;
        while ((match = zodDefaultEmptyObjRe.exec(joinedText)) !== null) {
          // 豁免紧接在 z.record(...) 之后的 .default({})（空 Map/Record 默认值无内层字段陷阱）
          const prefix = joinedText.slice(0, match.index).trimEnd();
          let isRecordDefault = false;
          if (prefix.endsWith(')')) {
            let depth = 0;
            let openIdx = -1;
            for (let k = prefix.length - 1; k >= 0; k -= 1) {
              if (prefix[k] === ')') depth += 1;
              else if (prefix[k] === '(') {
                depth -= 1;
                if (depth === 0) {
                  openIdx = k;
                  break;
                }
              }
            }
            if (openIdx > 0 && /\bz\.record\s*$/.test(prefix.slice(0, openIdx))) {
              isRecordDefault = true;
            }
          }
          if (isRecordDefault) continue;

          const lineIdx = joinedText.slice(0, match.index).split('\n').length - 1;
          const hit = strippedLines[lineIdx];
          failures.push(
            `${doc.relPath}:${hit.lineNo} [NO_ZOD_DEFAULT_EMPTY_OBJECT] 禁止在 Zod v4 z.object 上下文中使用 .default({})（不会触发内层默认值，必须改为 .prefault({})） -> ${hit.raw.trim()}`,
          );
        }
      }
    }
  }

  return {
    name: '3. TypeScript 语法红线扫描',
    status: failures.length > 0 ? 'FAIL' : 'PASS',
    summary: `共扫描 ${blockCount} 个 TS 代码块，发现 ${failures.length} 处红线违规`,
    failures,
    warnings: [],
  };
}

/**
 * 检查 4：权威服务键（ctx.<key>）与 12 张核心数据库表一致性校验
 */
function checkServicesAndTables(docs) {
  const failures = [];
  const warnings = [];

  const serviceHits = new Map();
  const unknownCtxHits = new Map();
  const tableHits = new Map();

  for (const key of BUSINESS_SERVICES) serviceHits.set(key, 0);
  for (const table of CORE_TABLES) tableHits.set(table, 0);

  const ctxRegex = /(?<![A-Za-z0-9_$])ctx\.([A-Za-z_][A-Za-z0-9_]*)\b/g;
  const antiExampleHint = /禁止|严禁|不要|勿写|错误写法|同义词别名|写成|替代|反例/;

  const sqlTableRegex =
    /\b(?:CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|INSERT\s+INTO|UPDATE|DELETE\s+FROM|FROM|JOIN)\s+[`"]?([a-z][a-z0-9_]*)[`"]?/gi;

  for (const doc of docs) {
    // 4.1 全文扫描 ctx.<key>
    for (let idx = 0; idx < doc.lines.length; idx += 1) {
      const lineNo = idx + 1;
      const line = doc.lines[idx];
      ctxRegex.lastIndex = 0;
      let match;
      while ((match = ctxRegex.exec(line)) !== null) {
        const key = match[1];
        if (BUSINESS_SERVICES.has(key)) {
          serviceHits.set(key, (serviceHits.get(key) || 0) + 1);
          continue;
        }
        if (ALLOWED_CTX_KEYS.has(key)) {
          continue;
        }

        // 若属于明确禁止的同义词别名
        if (FORBIDDEN_CTX_ALIASES.has(key)) {
          if (antiExampleHint.test(line)) {
            continue;
          }
          const canonical = FORBIDDEN_CTX_ALIASES.get(key);
          failures.push(
            `${doc.relPath}:${lineNo} 发现非法服务键别名 "ctx.${key}"（权威键应为 "ctx.${canonical}"）`,
          );
          continue;
        }

        // 其他未在权威表登记的 ctx.<key>（可能是教学示例扩展服务或拼写错误）
        const loc = `${doc.relPath}:${lineNo}`;
        if (!unknownCtxHits.has(key)) unknownCtxHits.set(key, []);
        unknownCtxHits.get(key).push(loc);
      }
    }

    // 4.2 统计 12 张核心数据库表在全文中的引用覆盖
    for (const table of CORE_TABLES) {
      const re = new RegExp(`\\b${table}\\b`, 'g');
      const matches = doc.content.match(re);
      if (matches) {
        tableHits.set(table, (tableHits.get(table) || 0) + matches.length);
      }
    }

    // 4.3 检查 SQL 代码块内引用的表名是否权威（核心 12 表或 plugin__table）
    for (const block of doc.codeBlocks) {
      if (block.lang !== 'sql') continue;
      for (const { lineNo, text } of block.lines) {
        const codeOnly = text.replace(/--.*$/, '');
        sqlTableRegex.lastIndex = 0;
        let match;
        while ((match = sqlTableRegex.exec(codeOnly)) !== null) {
          const tbl = match[1].toLowerCase();
          // 跳过 SQL 关键字/伪表或标准双下划线插件表
          if (
            CORE_TABLES.has(tbl) ||
            /^[a-z][a-z0-9_]{1,31}__[a-z][a-z0-9_]*$/.test(tbl) ||
            ['sqlite_master', 'sqlite_schema', 'pg_tables', 'dual'].includes(tbl)
          ) {
            continue;
          }
          warnings.push(
            `${doc.relPath}:${lineNo} SQL 代码块引用了非核心 12 表名 "${tbl}"（若为插件示例表建议使用 <plugin>__<table>）`,
          );
        }
      }
    }
  }

  for (const [key, locs] of unknownCtxHits.entries()) {
    const sample = locs.slice(0, 3).join(', ') + (locs.length > 3 ? ` 等 ${locs.length} 处` : '');
    warnings.push(
      `未知服务键 "ctx.${key}"（未在 15 业务服务 + 4 底座服务中登记，如为自定义扩展示例可忽略）：${sample}`,
    );
  }

  const unreferencedServices = [...serviceHits.entries()]
    .filter(([, count]) => count === 0)
    .map(([k]) => `ctx.${k}`);
  const unreferencedTables = [...tableHits.entries()]
    .filter(([, count]) => count === 0)
    .map(([t]) => t);

  if (unreferencedServices.length > 0) {
    warnings.push(`以下权威业务服务尚未在文档中出现引用：${unreferencedServices.join(', ')}`);
  }
  if (unreferencedTables.length > 0) {
    warnings.push(`以下权威数据库表尚未在文档中出现引用：${unreferencedTables.join(', ')}`);
  }

  const status = failures.length > 0 ? 'FAIL' : warnings.length > 0 ? 'WARN' : 'PASS';
  return {
    name: '4. 权威服务键与核心表名一致性',
    status,
    summary: `15 业务服务覆盖 ${15 - unreferencedServices.length}/15，12 核心表覆盖 ${12 - unreferencedTables.length}/12，${failures.length} 处错误，${warnings.length} 条告警`,
    failures,
    warnings,
  };
}

/**
 * 检查 5：半成品占位词扫描
 */
function checkPlaceholders(docs) {
  const failures = [];

  const placeholderRegex = /\b(?:TODO|TBD|FIXME)\b|待定|待补充|待完善/g;
  // 豁免：明确讨论“禁止占位词 / 扫描占位词”或引用上游 Cordis 注释（如 internal/fiber-info）
  const exemptionRegex =
    /占位词|禁止遗留|无遗留|零遗留|internal\/fiber-info|上游(?:代码|源码)注释|检查.*TODO|扫描.*TODO/;

  for (const doc of docs) {
    for (let idx = 0; idx < doc.lines.length; idx += 1) {
      const lineNo = idx + 1;
      const line = doc.lines[idx];
      if (!placeholderRegex.test(line)) continue;
      placeholderRegex.lastIndex = 0;

      if (exemptionRegex.test(line)) continue;

      const hits = [...line.matchAll(placeholderRegex)].map((m) => m[0]);
      failures.push(
        `${doc.relPath}:${lineNo} 发现遗留占位词 [${[...new Set(hits)].join(', ')}] -> ${line.trim().slice(0, 100)}`,
      );
    }
  }

  return {
    name: '5. 半成品占位词扫描',
    status: failures.length > 0 ? 'FAIL' : 'PASS',
    summary: `发现 ${failures.length} 处遗留占位词`,
    failures,
    warnings: [],
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 主流程
// ═══════════════════════════════════════════════════════════════════════════

function main() {
  const mdFiles = collectMarkdownFiles();
  const docs = mdFiles.map((absPath) => {
    const content = fs.readFileSync(absPath, 'utf8');
    const parsed = parseMarkdownStructure(content);
    return {
      absPath,
      relPath: toPosixRel(absPath),
      content,
      ...parsed,
    };
  });

  const totalDocs = docs.length;
  const totalLines = docs.reduce((acc, d) => acc + d.lines.length, 0);

  const checks = [
    checkRelativeLinks(docs),
    checkModuleDocs(docs),
    checkTypeScriptGuardrails(docs),
    checkServicesAndTables(docs),
    checkPlaceholders(docs),
  ];

  console.log('═══════════════════════════════════════════════════════════════');
  console.log(' Elysia-AI 文档一致性自检报告 (scripts/docs-check.mjs)');
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(`扫描范围：${totalDocs} 份 Markdown 文档，共 ${totalLines.toLocaleString('en-US')} 行`);
  console.log('');

  let failCount = 0;
  let warnCount = 0;

  for (const result of checks) {
    const badge =
      result.status === 'PASS'
        ? '[PASS]'
        : result.status === 'WARN'
          ? '[WARN]'
          : '[FAIL]';
    console.log(`${badge} ${result.name} — ${result.summary}`);

    for (const err of result.failures) {
      failCount += 1;
      console.log(`   ✖ ${err}`);
    }
    for (const warn of result.warnings) {
      warnCount += 1;
      console.log(`   ⚠ ${warn}`);
    }
  }

  console.log('');
  console.log('───────────────────────────────────────────────────────────────');
  if (failCount > 0) {
    console.log(`最终结论：FAIL（${failCount} 项阻断错误，${warnCount} 项告警）`);
    process.exit(1);
  } else if (warnCount > 0) {
    console.log(`最终结论：PASS WITH WARNINGS（0 项阻断错误，${warnCount} 项告警）`);
    process.exit(0);
  } else {
    console.log('最终结论：ALL PASS（0 错误，0 告警）');
    process.exit(0);
  }
}

main();
