# AI 代码审查 · 使用说明

这是一套接入 GitLab CI 的 **AI 自动代码审查**工具。接入后，它会在你提 MR 或手动触发时，读取本次改动 + 项目结构，交给 AI 逐项审查，给出可落地的问题清单和评分。

审查脚本已统一部署在共享 runner 上（`/root/builds/AiReview.js`），**你不需要部署脚本，只要加一段 CI 配置即可**。

---

## 一、它能帮你做什么

- **MR 自动审查**：提 Merge Request 时自动跑，审查结论直接写回 MR 评论区。
- **个人分支手动审查**：合并前想先自查，在 Pipelines 页手动点一下，结论打印在 job 日志里。
- 审查覆盖：正确性/边界、安全（XSS/eval/密钥硬编码）、性能、可维护性、健壮性、过度工程与复用，并给 0–100 评分。

---

## 二、快速接入（3 步）

### ① 加 CI 配置

在你项目根目录的 `.gitlab-ci.yml` 里加入下面的 `ai_review` job（若已有 `stages`，把 `ai` 并入即可）：

```yaml
stages:
  - ai

.macos_saas_runners:
  tags:
    - dz1-54                    # 共享 runner 的 tag，按团队实际 runner 调整
  before_script:
    - echo "started by ${GITLAB_USER_NAME} / @${GITLAB_USER_LOGIN}"

ai_review:
  extends:
    - .macos_saas_runners
  stage: ai
  variables:
    GIT_DEPTH: 0                # 拉全量历史，保证 diff 完整
  script:
    - echo "AI CODE REVIEW"
    - node /root/builds/AiReview.js
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
      when: on_success          # 提 MR 时自动执行
    - if: '$CI_COMMIT_BRANCH'
      when: manual              # 个人分支手动执行
      allow_failure: true       # 手动任务不点不阻塞流水线
```

### ② （可选）定制审查规则

想让审查更贴合你的项目，在项目根目录放一个 `REVIEW.md`（格式见[第四节](#四reviewmd-定制可选)）。
**不放也能用**——脚本会走内置默认配置（见[第五节](#五默认审查行为不配-reviewmd-时)）。

### ③ 触发

- 提一个 MR → 流水线自动跑 `ai_review`，稍等后回 MR 页面看评论。
- 或在 **CI/CD → Pipelines** 页面，对你分支的流水线手动点 `ai_review`，去 job 日志看结果。

---

## 三、两种触发方式

| 场景 | 触发方式 | 结论去向 |
|------|---------|---------|
| 提 MR | 自动（`merge_request_event`） | 写回 **MR 评论区** |
| 个人分支 | 手动点按钮（`manual`，失败不阻塞） | 打印在 **job 日志** |

脚本靠 GitLab 自动注入的环境变量判断走哪条路：有 MR 编号（`CI_MERGE_REQUEST_IID`）就拉 MR 的改动并回写评论；没有则用 Compare API 比较当前分支与默认分支（`CI_DEFAULT_BRANCH`）的差异，结论打日志。这些变量 GitLab 会自动提供，**你无需手动配置**。

---

## 四、REVIEW.md 定制（可选）

`REVIEW.md` = **JSON 配置（frontmatter）** + **提示词正文**，用 `---` 分隔。

### 最小模板（可直接复制修改）

```markdown
---
{
  "contextFiles": ["CLAUDE.md"],
  "fileTypes": {
    "frontend": [".ts", ".vue", ".js", ".jsx", ".tsx"],
    "styles": [".css", ".scss", ".less", ".sass"],
    "config": [".json", ".env"]
  },
  "excludePatterns": [
    ".vscode", ".claude", "node_modules/", "dist/", "build/",
    ".git/", ".github/", "package-lock.json", "yarn.lock",
    "pnpm-lock.yaml", "pnpm-workspace.yaml"
  ]
}
---

# 角色
资深前端代码审查工程师，专精 TS/JS、React/Vue/Next。只审查本次 diff 变更，不臆测、不编造。

# 项目上下文
框架：React
运行环境：移动端 H5

# 审查维度（逐项检查，无问题则跳过）
1. 正确性与边界、2. 安全、3. 性能、4. 可维护性、5. 健壮性、6. 过度工程与复用

# 严重度
🔴 阻断 / 🟡 建议 / ⚪ nit

# 输出格式
按严重度分组列出问题，无问题则输出：✅ 本次变更未发现明显风险。
```

### frontmatter 三个字段

| 字段 | 作用 |
|------|------|
| `contextFiles` | 审查时额外注入的项目背景文件（如 `CLAUDE.md` 规范），帮 AI 了解你的技术栈 |
| `fileTypes` | 按扩展名归类的**送审白名单**，只有命中的文件才会被审查 |
| `excludePatterns` | 跳过的路径/文件（依赖、构建产物、锁文件等），命中即不审 |

> ⚠️ frontmatter 必须是**合法 JSON，不能写注释**。格式错误时脚本会静默 fallback 到默认配置。

### 正文（提示词）

`---` 下方的 Markdown 是喂给模型的角色/维度/约束/输出格式。可自由裁剪审查侧重点。

**`@路径` 引用**：正文里单独一行写 `@docs/coding-guide.md`，会被自动替换成该文件的内容——适合把长规范拆到单独文件里引用。

---

## 五、默认审查行为（不配 REVIEW.md 时）

- **审查这些文件**：`.ts .vue .js .jsx .tsx` / `.css .scss .less .sass` / `.json .env`
- **跳过这些**：`node_modules/`、`dist/`、`build/`、`.git/`、各类 lock 文件、`.vscode`、`.claude` 等
- **审查维度**：正确性与边界、安全、性能、可维护性、健壮性、过度工程与复用（6 项）
- **严重度**：🔴 阻断（必须修复才能合并）/ 🟡 建议 / ⚪ nit（可选）
- **评分**：0–100，从 100 起按问题严重度递减；若本次仅为文档/配置/纯格式/重命名等少量改动，则不评分。

---

## 六、怎么看结果

- **MR 场景**：直接看 MR 评论区，AI 按 🔴→🟡→⚪ 分组列出问题，末尾附评分。
- **个人分支场景**：进 job 日志，找 `===== AI Review =====` 段。
- **无可审文件时**（比如只改了锁文件）：输出 `👍 本次修改无风险问题…`，不占用 AI 调用。

---

## 七、常见问题

**Q：为什么我的改动没被审查？**
可能文件扩展名不在白名单，或命中了 `excludePatterns`。检查/调整 `REVIEW.md` 的 `fileTypes` 和 `excludePatterns`。

**Q：审查会看 diff 以外的代码吗？**
会。AI 拿到的是「本次 diff + 仓库目录树 + contextFiles」，并能在需要时按需读取仓库其它文件来判断改动是否合理（比如查有没有重复实现已有工具）。为控制开销有上限：**单次最多 8 轮工具调用、累计读 50 个文件、目录树最多约 1 万文件**。超大仓库可能读不全，属预期。

**Q：手动 job 失败会不会卡住流水线？**
不会。个人分支的手动 job 配了 `allow_failure: true`，失败不阻塞。

**Q：`REVIEW.md` 写错了会怎样？**
frontmatter 不是合法 JSON、或整体格式不对时，脚本静默回退到内置默认配置，不报错也不中断。

**Q：审查结果不准/太啰嗦怎么办？**
改 `REVIEW.md` 正文提示词，收紧「审查维度」和「约束」，或用 `@路径` 引入你的项目规范让审查更贴合。

---

有接入或 runner 相关问题（如脚本路径、runner tag、密钥配置），联系 CI 管理员——这些属 runner 端统一配置，接入方无需接触。
