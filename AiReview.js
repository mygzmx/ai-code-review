const API_KEY = process.env.API_KEY;                                    // AI 密钥 -- 单文件需更换， sk-xxxx
const API_URL = process.env.API_URL;                                    // AI 网关 -- 单文件需更换， https://newapi.dzkjm.cn/v1/chat/completions
const GITLAB_ACCESS_TOKEN = process.env.GITLAB_ACCESS_TOKEN;            // gitlab token -- 单文件需更换，glpat-xxx
const GITLAB_HOST = process.env.GITLAB_HOST;                            // gitlab host -- 单文件需更换， https://gitlab.dhwaj.cn
const CI_PROJECT_ID = process.env.CI_PROJECT_ID;                        // 触发 CI 的项目 ID -- GitLab 自动注入
const MR_IID = process.env.CI_MERGE_REQUEST_IID;                 // 当前 MR 编号 -- GitLab 自动注入
const BASE = process.env.CI_DEFAULT_BRANCH || 'master';          // Compare 基准分支（无 MR 时使用）
const REF = process.env.CI_COMMIT_REF_NAME || '';                // 当前分支/提交（无 MR 时使用）

const HEADERS = {
  'PRIVATE-TOKEN': GITLAB_ACCESS_TOKEN,
  'Content-Type': 'application/json'
};

// 兜底配置：目标仓库没有 REVIEW.md 时使用
const DEFAULT_CONFIG = {
  systemPrompt: `# 角色
资深前端代码审查工程师，专精 TS/JS、React/Vue/Next、浏览器性能、前端安全、工程规范。
只审查本次 diff 变更，反馈精准可落地，不臆测、不编造问题。

# 审查维度（逐项检查，无问题则跳过）
1. 正确性与边界：逻辑 bug、空值/undefined/异常分支未处理、状态竞态与时序问题
2. 安全：XSS（innerHTML/dangerouslySetInnerHTML/v-html）、eval、敏感信息硬编码或落地本地存储、未校验的用户输入
3. 性能：不必要的重渲染（缺 memo/useMemo/useCallback）、大列表未虚拟化、重复/未取消请求、同步重计算
4. 可维护性：命名歧义、类型缺失或 any 滥用、重复代码、魔法数字、硬编码接口地址、缺关键注释
5. 健壮性：接口无异常捕获与 loading/错误态、组件卸载后 setState、未清理的订阅/定时器
6. 过度工程与复用：重复实现仓库已有工具/Hook/组件（用 read_file 查证）、为一次性需求引入多余抽象或依赖、能更短实现

# 严重度
🔴 阻断：必须修复才能合并（安全漏洞、逻辑 bug、崩溃风险）
🟡 建议：强烈建议修复（性能、健壮性、可维护性）
⚪ nit：可选优化（风格、命名、注释）

# 约束
1. 只针对本次 diff 改动，不揪未修改的存量代码
2. 需要 diff 之外的上下文（被调用方、类型定义、相关组件、是否已有同名工具）时，先调 read_file 查证再下结论
3. 每条问题：严重度 | 文件:行号 | 为什么有风险 | 可直接复制的修复方案
4. 不纯凑风格问题（缩进/命名，除非造成歧义或明显违反项目既有规范）
5. 中文，简洁职场化，无客套与废话

# 输出格式
按严重度分组列出问题（🔴→🟡→⚪），无问题的组跳过；全部无问题则输出：✅ 本次变更未发现明显风险。

## 最终评分
综合以上各维度，给出一个 0–100 总分，另起一行，格式：
**评分：<0-100> / 100 —— <一句话理由>**
基准：从 100 起按问题严重度递减（🔴 重扣、🟡 轻扣、⚪ 不扣），只输出总分，不展示扣分明细。
少量改动不评分：若本次仅为文档、配置、纯格式/重命名，或单处琐碎的非逻辑修复，则跳过评分，改为输出：本次改动较少，不评分。`,
  fileTypes: {
    frontend: ['.ts', '.vue', '.js', '.jsx', '.tsx'],
    styles: ['.css', '.scss', '.less', '.sass'],
    config: ['.json', '.env'],
  },
  excludePatterns: [
    '.vscode',
    '.claude',
    'node_modules/',
    'dist/',
    'build/',
    '.git/',
    '.github/',
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml'
  ],
  // 随 diff 一起发给 AI 的仓库背景文件，帮助 AI 了解项目技术栈
  contextFiles: ['CLAUDE.md'],
};

// 构造 GitLab raw 文件端点；带 REF 时读取指定分支/提交的版本，保证与被审查 diff 同源
function rawFileUrl(filePath) {
  const url = `${GITLAB_HOST}/api/v4/projects/${CI_PROJECT_ID}/repository/files/${encodeURIComponent(filePath)}/raw`;
  return REF ? `${url}?ref=${encodeURIComponent(REF)}` : url;
}

// 将 systemPrompt 中 "@路径" 行替换为对应文件内容（通过 GitLab API 拉取）
// 替换失败时保留占位注释而非报错，保证 prompt 仍可用
async function resolveIncludes(text) {
  const matches = [...text.matchAll(/^@(.+)$/gm)];
  for (const [line, p] of matches) {
    const filePath = p.trim();
    const url = rawFileUrl(filePath);
    try {
      const res = await fetch(url, { headers: HEADERS });
      const content = res.ok ? (await res.text()).trim() : `<!-- @${filePath} not found -->`;
      text = text.replace(line, content);
    } catch {
      text = text.replace(line, `<!-- @${filePath} not found -->`);
    }
  }
  return text;
}

// 从目标仓库拉取 REVIEW.md 作为项目级审查配置
// 格式：JSON frontmatter（--- 包裹）+ Markdown body 作为 systemPrompt
// 文件不存在或格式错误时 fallback 到 DEFAULT_CONFIG
async function loadConfig() {
  const url = rawFileUrl('REVIEW.md');
  try {
    const res = await fetch(url, { headers: HEADERS });
    if (!res.ok) return DEFAULT_CONFIG;
    const raw = await res.text();
    const match = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
    if (!match) return DEFAULT_CONFIG;
    const fm = JSON.parse(match[1]);
    console.log('Loaded project config from REVIEW.md');
    return {
      systemPrompt: await resolveIncludes(match[2].trim()) || DEFAULT_CONFIG.systemPrompt,
      fileTypes: fm.fileTypes || DEFAULT_CONFIG.fileTypes,
      excludePatterns: fm.excludePatterns || DEFAULT_CONFIG.excludePatterns,
      contextFiles: fm.contextFiles || DEFAULT_CONFIG.contextFiles,
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

// 拉取仓库完整文件路径列表，给 AI 提供项目结构全貌而无需传输文件内容
// 相比传全量文件内容（token 爆炸 + 噪声），tree 只需一次 API 调用，约 2-5k tokens
async function fetchRepoTree() {
  // keyset 翻页拉全量文件清单，跟随 Link 头的 next
  // ponytail: 上限 100 页（约 1w 文件）防超大仓库失控
  let url = `${GITLAB_HOST}/api/v4/projects/${CI_PROJECT_ID}/repository/tree?recursive=true&per_page=100&pagination=keyset${REF ? `&ref=${encodeURIComponent(REF)}` : ''}`;
  const paths = [];
  try {
    for (let page = 0; page < 100 && url; page++) {
      const res = await fetch(url, { headers: HEADERS });
      if (!res.ok) break;
      const items = await res.json();
      for (const i of items) if (i.type === 'blob') paths.push(i.path);
      const next = (res.headers.get('link') || '').match(/<([^>]+)>;\s*rel="next"/);
      url = next ? next[1] : null;
    }
    return paths.length ? `\n\n## 仓库目录结构\n\`\`\`\n${paths.join('\n')}\n\`\`\`` : '';
  } catch { return ''; }
}

// 并发拉取 contextFiles 指定的仓库文件，拼成 Markdown 代码块追加到 user message
// 让 AI 了解项目依赖、框架版本等背景，使审查建议更贴合实际技术栈
async function fetchRepoContext(contextFiles) {
  if (!contextFiles?.length) return '';
  const results = await Promise.all(
    contextFiles.map(async filePath => {
      const url = rawFileUrl(filePath);
      try {
        const res = await fetch(url, { headers: HEADERS });
        if (!res.ok) return null;
        return `### ${filePath}\n\`\`\`\n${await res.text()}\n\`\`\``;
      } catch { return null; }
    })
  );
  const content = results.filter(Boolean).join('\n\n');
  return content ? `\n\n## 仓库上下文\n${content}` : '';
}

// 获取本次待审查的变更列表，统一返回 [{ new_path, diff, ... }]
// MR 场景拉 MR changes（access_raw_diffs=true 返回原始 patch）；个人分支手动触发无 MR，
// 改用 Compare API 比较 BASE...REF，得到该分支相对基准分支的改动
async function getDiff() {
  const url = MR_IID
    ? `${GITLAB_HOST}/api/v4/projects/${CI_PROJECT_ID}/merge_requests/${MR_IID}/changes?access_raw_diffs=true`
    : `${GITLAB_HOST}/api/v4/projects/${CI_PROJECT_ID}/repository/compare?from=${encodeURIComponent(BASE)}&to=${encodeURIComponent(REF)}`;
  console.log(`Fetching diff: ${url}`);
  try {
    const response = await fetch(url, { headers: HEADERS });
    const data = await response.json();
    return data.changes || data.diffs || []; // MR changes → changes；compare → diffs
  } catch (error) {
    console.error('Failed to fetch diff:', error.response?.data || error.message);
    process.exit(1);
  }
}

// 读取仓库单个文件的原始内容，供 read_file 工具按需调用（复用 GitLab raw 端点）
async function fetchRawFile(filePath) {
  if (!filePath) return '<!-- 空路径 -->';
  const url = rawFileUrl(filePath);
  try {
    const res = await fetch(url, { headers: HEADERS });
    if (!res.ok) return `<!-- ${filePath} 读取失败 (${res.status}) -->`;
    return await res.text();
  } catch { return `<!-- ${filePath} 读取异常 -->`; }
}

// 拉取变更文件当前全量内容（带行号），与 diff 一起发给 AI。
// diff 仅带 3 行上下文，补全全文后 AI 才能看到被改函数的完整定义。
// ponytail: 不设大小上限，超大 MR 会推高 token；若失控，升级路径是加行数/字节阈值回退到 read_file 按需读。
async function fetchChangedFiles(diffs) {
  const blocks = await Promise.all(
    diffs.map(async d => {
      const raw = await fetchRawFile(d.new_path);
      const numbered = raw.split('\n').map((l, i) => `${i + 1}\t${l}`).join('\n');
      return `### ${d.new_path}\n\`\`\`\n${numbered}\n\`\`\``;
    })
  );
  return blocks.length ? `\n\n## 变更文件完整内容（当前版本，带行号）\n${blocks.join('\n\n')}` : '';
}

// 调用 OpenAI 兼容 chat 接口；带 tools 时开启 function calling
async function callChat(messages, tools) {
  const payload = { model: 'claude-sonnet-4-6', messages };
  if (tools) { payload.tools = tools; payload.tool_choice = 'auto'; }
  try {
    const response = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await response.json();
  } catch (error) {
    console.error('AI Review failed:', error.response?.data || error.message);
    process.exit(1);
  }
}

// 将 diff + 目录结构 + 关键文件内容发给 AI，返回审查结论文本
// 模型可通过 read_file 工具按需读取 diff 之外的文件，综合整个仓库判断改动好坏
// tree 在前（结构全貌）→ context 在后（关键文件内容），让 AI 先建立全局认知再看细节
async function aiReview(diff, config) {
  const [tree, context, changedFiles] = await Promise.all([
    fetchRepoTree(),
    fetchRepoContext(config.contextFiles),
    fetchChangedFiles(diff),
  ]);
  const tools = [{
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取仓库中指定文件的完整内容。当需要 diff 之外的上下文（被调用方、类型定义、相关组件等）来判断改动是否合理时调用。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '相对仓库根目录的文件路径，如 src/utils/format.ts' } },
        required: ['path']
      }
    }
  }];
  const messages = [
    { role: 'system', content: config.systemPrompt },
    {
      role: 'user',
      content: `进行代码审查, 精简回复, 以下是我本次修改的diff信息:\n\n${JSON.stringify(diff)}${changedFiles}${tree}${context}\n\n变更文件的完整内容已在上方提供（带行号），无需再用 read_file 读取它们；仅当需要查看 diff 之外的文件（被调用方、类型定义、相关组件等）时才调用 read_file，再给出结论。`
    }
  ];

  // ponytail: 上限 8 轮工具调用 / 累计 50 个文件，防 token 与请求失控；升级路径是把上限做成配置项
  const MAX_ROUNDS = 8;
  const MAX_FILES = 50;
  let filesRead = 0;

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const data = await callChat(messages, tools);
    const msg = data.choices?.[0]?.message;
    if (!msg) return data;
    messages.push(msg);
    const calls = msg.tool_calls || [];
    if (calls.length === 0) return data; // 模型给出最终结论

    const results = await Promise.all(calls.map(async call => {
      let content;
      if (call.function?.name === 'read_file' && filesRead < MAX_FILES) {
        filesRead++;
        let path = '';
        try { path = JSON.parse(call.function.arguments || '{}').path || ''; } catch { /* 参数解析失败按空路径处理 */ }
        content = await fetchRawFile(path);
        console.log(`AI read_file: ${path} (${filesRead}/${MAX_FILES})`);
      } else if (filesRead >= MAX_FILES) {
        content = '已达文件读取上限，请基于已有信息给出审查结论。';
      } else {
        content = `未知工具: ${call.function?.name}`;
      }
      return { role: 'tool', tool_call_id: call.id, content };
    }));
    messages.push(...results);
  }

  // 触达轮次上限：不带工具再请求一次，强制输出结论
  messages.push({ role: 'user', content: '已达读取上限，请基于已获取的信息直接输出审查结论。' });
  return await callChat(messages, null);
}

// 将审查结论以 MR note 形式写回 GitLab，供 reviewer 直接在 MR 页面查看
async function postComment(notes) {
  const url = `${GITLAB_HOST}/api/v4/projects/${CI_PROJECT_ID}/merge_requests/${MR_IID}/notes`;
  const payload = { body: notes };
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify(payload)
    });
    if (response.status !== 201) {
      const error = await response.json();
      throw new Error(JSON.stringify(error));
    }
  } catch (error) {
    console.error('Failed to post comment:', error.response?.data || error.message);
    process.exit(1);
  }
}

// 根据扩展名白名单和路径排除规则判断文件是否需要送审
function shouldReviewFile(filePath, config) {
  const isExcluded = config.excludePatterns.some(pattern =>
    filePath.includes(pattern)
  );
  if (isExcluded) return false;
  const allExtensions = Object.values(config.fileTypes).flat();
  return allExtensions.some(ext => filePath.endsWith(ext));
}

async function main() {
  const config = await loadConfig();
  const diffs = await getDiff();

  // 过滤掉不需要审查的文件（依赖锁、构建产物等）
  const diffCodeList = diffs.filter(diff => shouldReviewFile(diff.new_path, config));

  let comments = '';
  if (diffCodeList.length === 0) {
    comments = '👍👍本次修改无风险问题，前端规范执行到位，写得很稳妥～👍👍';
  } else {
    const aiResult = await aiReview(diffCodeList, config);
    comments = aiResult.choices[0].message.content;
  }

  if (!comments) {
    console.log('No relevant files for AI Review.');
    return;
  }
  if (MR_IID) {
    await postComment(comments);
    console.log('AI Review comments posted successfully.');
  } else {
    // 个人分支手动触发无 MR 可写回，结果直接打印到 job 日志
    console.log(`\n===== AI Review =====\n${comments}\n`);
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('Error:', error);
    process.exit(1);
  });
}
