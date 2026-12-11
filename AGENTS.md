# mdnotate — Agent 参考卡

**Markdown Annotate**：Tauri v2 桌面应用（macOS），作为本地 `.md` 文件的默认打开方式，用于阅读 + 划词高亮/评论，最后按模板导出为 Markdown 引用块。也能通过 `mdnotate://` 链接打开、经 ssh 读取远端文件，并附带一个 `mdnotate` 命令行。本地文件可以切到代码编辑器修改、⌘S 保存（编辑模式）；远端与剪切板文档只读。

本文件只放规则和指路；每条规则背后的完整理由在 `kb/docs/`（见文末索引）和代码注释里。

## 技术栈

Tauri v2 + React 19 + Vite 7 + TypeScript + Tailwind v4 + zustand。pnpm 管理依赖，Node 由 `mise.toml` 固定为 24。Markdown 渲染用 react-markdown + remark-gfm；标注用 `@recogito/text-annotator`；编辑器是 CodeMirror 6（自己封装，不用 React wrapper）。存储是 `tauri-plugin-sql`（SQLite）+ `tauri-plugin-store`。

扁平单包结构（**不是** monorepo）；Rust 侧是一个两成员的 cargo workspace（app + CLI）。

## 目录结构

```
src/lib/          纯逻辑 + hook，按主题：
  打开文档     open-doc（唯一入口）、doc-locator（spec / 链接语法、格式判定）、path-input、
               path-prefix、recent-docs（文档模型与 docId）、latest、window-doc、clipboard
  编辑         edit-session（编辑的唯一入口）、use-code-editor（CodeMirror 封装）、edit-text、
               edit-prompts、doc-file、reanchor（保存后标注按原文重新定位）
  标注         annotate（改标注的唯一入口）、annotations、use-text-annotator（recogito 封装）、
               popup-position、annotation-markers、template（导出模板）、export-annotations（两个导出入口共用的渲染与可用性）、
               import-annotations（默认格式导入）
  阅读器       search + use-doc-search + find-painter（⌘F）、use-select-all（⌘A）、
               keys（按键谓词）、toc、doc-info、panels、window-drag、
               box-table（CLI 框线表格 → GFM 表格，只喂渲染器、不动 store）、
               html-tables（Markdown 中的 HTML 表格与合并单元格）、
               front-matter（文件头 YAML 的拆分与字段展示）、
               list-numbers（有序列表编号写成文字 + 旧标注的挪动）、
               mermaid（图表规则）+ mermaid-render（画成 <img>）+ mermaid-reveal（展开隐藏的源码）
  存储与设置   db（唯一连接）、recents-db / annotations-db / path-prefixes-db、
               settings、theme、typography
  其它         default-app、cli-install、tauri-env、sample-doc
src/components/   Home 与它的卡片（OpenFileCard / ClipboardCard / DefaultAppCard / CliInstallCard，
                  共用 ActionCard 的壳）、PathEntry + PrefixCombobox（首页与 ⌘O 面板共用）、
                  OpenDialog、RecentList、Reader（正文 + 两侧栏）、Toc、AnnotationList、
                  AnnotationPopup、CommentEditor（弹窗与侧栏共用的评论框）、IconButton、
                  CommentMarkers、CodeEditor、FindBar、StatusBar、DocTitle、
                  MermaidBlock（mermaid 代码块的图 / 源码）、
                  ExportView、ExportCopyButton（顶栏一键导出并复制）、SettingsView、FrontMatter（正文顶部的元数据字段列表）
src/store.ts      zustand 全局状态，每个窗口一份
src/App.css       样式与深色调色板；find-highlight.css 单独装 ::highlight() 规则
src-tauri/src/    lib.rs（文档路由、窗口注册表、commands、migrations）、menu.rs、
                  channel.rs（dev identifier）、window_frame.rs（窗口大小位置与避让）、default_app.rs、cli_install.rs
src-tauri/cli/    `mdnotate` 命令，独立 crate `mdnotate-cli`
scripts/          build-cli.sh、build-signed.sh、bump-version.sh、release-status.sh
skills/           /mdnotate 与 /mdnotate-last 两个 Agent Skill（用前要 symlink，见 skills/README.md）
design/app-icon/  App 图标的源头：icons.mjs 用代码画定稿、小尺寸版与两个备选；build-icons.mjs 由它生成
                  src-tauri/icons/ 与 public/favicon.svg，这些生成物不要手改
tests/            vitest，覆盖 src/lib 的纯逻辑
kb/               知识库：docs / notes / sessions / plans
```

## 开发命令

```bash
pnpm tauri dev     # 运行应用（dev 构建用独立的 identifier 与数据目录）
pnpm dev           # 只跑前端，浏览器降级模式，用来迭代 UI
pnpm test          # vitest
cargo test --manifest-path src-tauri/Cargo.toml                  # app 的 Rust 单测（要先有 dist/ 和构建好的 CLI）
cargo test --manifest-path src-tauri/Cargo.toml -p mdnotate-cli  # CLI 的全部测试，几秒跑完
./scripts/build-cli.sh   # 单独构建 CLI；dev 与 build 都会自动调它
pnpm tauri build   # 产出 .app 与 .dmg，无签名凭据时是 ad-hoc 产物，只能原地运行
pnpm build:signed  # 构建 + 签名 + 公证，产物可安装进 /Applications
pnpm icons         # 从 design/app-icon/icons.mjs 重新生成 App 图标与 favicon（要 Homebrew 的 resvg）
```

## 开发约定

- 新功能走 BDD（先写 `tests/` 下的行为测试再实现），bug 修复走 TDD。
- **纯逻辑必须放在 `src/lib/` 并有测试；组件层不写单测。** 两个例外：`ime-keys.dom.test.tsx`（回放浏览器的组字事件序列）和 `open-dialog.test.ts`（store 的一条规则）。
- Rust 侧的纯规则用 `#[cfg(test)]` 单测，写在所在文件里。
- TS / Rust 源码的注释是英文且很详尽，单个文件内的坑都写在原处：改一个文件前先读它的模块注释。

## 必须知道的规则

下面每条都是「不打开任何文档也可能改坏」的东西。多数改坏了**不报错**。

### 打开文档与窗口

- **入口各只有一个。** 外部进来的文档（Finder / argv / single-instance / 拖拽）全部经 `lib.rs` 的 `open_spec()`；前端一律经 `open-doc.ts`，字符串走 `openSpec()`。不要另开一条路，否则「打开」与「记入 Recent」会脱节。
- **传递的是 spec，不是路径**：绝对路径、`host:path`、或整条 `mdnotate://open?path=…` 链接。语法只在 `doc-locator.ts` 实现，Rust 不解析链接。链接的路径必须走 query 参数。
- **往窗口发事件用 `emit_to`，不用 `emit`。** 广播会让每个窗口都换文档 / 都弹面板。
- **前端先注册 listener，再 drain pending。**
- **一个文档一个窗口**（`choose_target()`）：外部打开会重读已有文档、填入空窗口或新建 `doc-N`。正文相对链接第一次新建窗口，再次点击只聚焦目标窗口，保留阅读和编辑状态。Recent、⌘O、路径框和剪切板仍在当前窗口打开。
- **main 是 `create: false`、由 setup 自己建，所有窗口都经 `build_window()`**。删除 `create: false` 会重复建 main、令 setup 报错；绕过 `build_window()` 则不会应用记住的 frame。
- **⌘N 开出的空窗口不能标 `taken`**，否则下一篇文档会另开窗口而不是填进去。
- **打开失败也要 `announceDoc()`**：窗口在路由那一刻就被标成装着该文档了。
- **「打开成功关掉 ⌘O 面板」只写在 `store.ts` 的 `openDoc` 里**；落区的 drop 事件里 JS 不自己打开文件，Rust 已经开过了。
- **菜单是在 `Menu::default()` 上打补丁**，不要整个重建。唯一替换掉的预定义项是 App 菜单的 Quit（见「编辑」）。
- **跨语言的重复要同步改**：可打开的扩展名（`doc-locator.ts` ↔ `lib.rs`）、本地文件的 docId（`recent-docs.ts` ↔ `lib.rs`）、shell 转义（`lib.rs` ↔ `cli/src/quote.rs`）。

细节在 `kb/docs/window-routing.md`（路由、注册表、冷启动、菜单、⌘O 面板）和 `kb/docs/opening-documents.md`（spec 与链接的写法、ssh 读取、格式、路径输入、prefix + suffix、剪切板）。改 `lib.rs` 的路由部分、`open-doc.ts`、`doc-locator.ts` 之前先读。

### 权限

`capabilities/default.json` 的 `"windows"` 必须是 `["main", "doc-*"]`，漏了新窗口就是零权限且静默失效。`sql:allow-execute`、`core:window:allow-set-title`、`core:window:allow-set-theme`、`core:window:allow-destroy`（关窗确认放行时调用）都不在各自的 default 集里，要单独声明。

### 数据

- **已发布的 migration 是冻结的**，SQL 字符串连缩进都不能改（sqlx 校验 checksum，变了整个库打不开）。只能追加新 version。
- **`src/lib/db.ts` 是唯一的数据库连接**，不要在别处 `Database.load`。
- **dev 的库在 `~/Library/Application Support/top.ideachat.mdnotate.dev/`**，查库断言要指到这里。
- Recent 上限 50 条，**裁剪会级联删除该文档的标注**；`path_prefixes` 故意不挂外键。两者都是有意的。
- 设置读回来一律过 `mergeSettings` 校验；加设置项要同时加校验。

细节在 `kb/docs/data-storage.md`：三张表的规则、dev identifier、设置存储。加表、加 migration、加设置项之前先读。

### 标注

- **标注的锚点是渲染文本的字符偏移，所以不许改动正文的文本节点。** 往正文里插元素（比如用 `<mark>` 做搜索高亮）会让所有标注错位；包一层容器可以。
- **改标注只走 `annotate.ts`**；打开时标注和文档**一起**进 store（`openDoc(doc, annotations)`）。导入是显式追加：提交前复检文档与渲染文本，活着的标注层按 ID 用 `addAnnotation` 补齐，不全量 `setAnnotations` 或重建实例。
- **标注层的 `documentKey` 是 `docId#contentHash`**，只写 docId 会在文档重开后按旧偏移高亮到错的句子。
- 内容哈希对不上的标注在打开时直接丢弃，这是有意的。
- Markdown 的 `contentHash` 带渲染版本后缀（`annotationContentHash`）。按顺序追加 Front Matter 文档的 `:front-matter-v1`、所有 Markdown 的 `:list-numbers-v1`、正文实际渲染的 `:obsidian-images-v1` 和 `:html-tables-v1`。图片和 HTML 表格的版本须排在列表之后，避免误走仅编号迁移。**任何改变渲染文本的改动都要升级或新增后缀**，否则旧偏移会静默高亮到错的句子。docId 仍只由原文 / 路径决定。
- 有序列表编号是正文里的真实文字（`list-numbers.ts` 的 rehype 插件），参与偏移、搜索和复制；编号成为文字之前的标注在打开时精确挪过去，不丢弃。
- recogito 必须用 `SPANS` renderer；我们放进标注容器的层都要带 `not-annotatable`；换主题用 `setStyle()`，不要重建标注层。
- 纯图标按钮用 `components/IconButton.tsx`，不手写裸 `<button>`。
- 评论输入框只有 `CommentEditor` 一个，弹窗与侧栏共用。侧栏里的输入框**点外部不关**（边看正文边写是它存在的理由），弹窗点外部则丢弃。

细节在 `kb/docs/annotations-and-export.md`：失效判定、弹窗与落点、评论图标层、侧栏、两层导出模板、默认格式导入。改标注封装、模板、导入或标注组件之前先读。

### 编辑

- **编辑状态只经 `edit-session.ts` 改**；编辑器文本不进 store，store 只有 `editing` / `dirty`。
- **任何会替换或关掉编辑器的入口都先过 `confirmLeaveEdits()`**：View 按钮、关窗（只在编辑时注册 `onCloseRequested`）、自定义 Quit、`open-doc` 的各入口（`mayReplace`）。新入口走 `open-doc` 就自动带上。
- **编辑时渲染正文只 `hidden` 不卸载**，保存后的重新定位从它取文本。标注层启用条件含 `annotationsHash === contentHash`，两者不等就是「刚保存、标注还没挪」。
- `write_local_file` 原地写；冲突（mtime 变了）是返回值不是错误。
- ⌘Q 是自己的菜单项：tao 不实现 `applicationShouldTerminate:`，系统 Quit 拦不住。Dock 退出 / 注销仍会丢未保存改动。

细节在 `kb/docs/editing.md`：保存与冲突、BOM / CRLF、重新定位规则、离开确认的全部入口。改 `edit-session.ts`、`use-code-editor.ts`、Quit 菜单之前先读。

### 阅读器界面

- **键盘：keydown 里不许裸判 `e.key`，一律走 `src/lib/keys.ts`**（`isImeComposing` / `isSubmitEnter` / `isCancelEscape`）。输入法组字期间的 Enter / Esc 和普通按键长得一样。document 级的单键快捷键同样要判；带修饰键的组合不用。
- **`main.tsx` 里的 `watchComposition()` 不能删。** 删了真机上中文输入就坏，而测试依然全绿。
- **Reader 从不卸载**，其它视图是盖在上面的不透明层。所以 document 级快捷键要自己判断 `enabled`（`view === 'reader' && !openDialog`）。
- Reader 根节点的 `relative z-0` 和 `min-w-0` 都是必需的；正文不许横向滚动，超宽内容自己内部滚。
- **Mermaid 图画在源码旁边，不替换源码**：`pre` 的文本节点原样留在 DOM；图块新增的元素全部 `not-annotatable` 且**不含任何文本节点**（跨过它的高亮会把文字涂黄）。文档不可信：图只用 `<img>` 显示，`securityLevel: 'strict'`。要定位到正文某处的新功能，先经 `mermaid-reveal.ts` 展开隐藏源码。`components` 里的 `pre` 必须是模块级组件，否则代码块会重挂载、高亮失效。
- **图片状态始终放在 `not-annotatable` 子树内**，加载/失败不能改变标注偏移。Obsidian 语法在 `obsidian-images.ts`，本地批量定位与二进制读取在 `src-tauri/src/images.rs`，文档级 Blob 生命周期在 `doc-image.ts`；查找优先级与范围见 `kb/docs/reader-ui.md`。
- **⌘F 用 CSS Custom Highlight API**，且只经 `find-painter.ts`：高亮对象只 `set()` 一次，之后只 `clear()` / `add()`，绝不 `delete()` 或重新 `set()`（WebKit 不重绘）。`::highlight()` 规则只能放在 `find-highlight.css`。
- **⌘A 是自己实现的**，在 capture 阶段拦（库也绑了 ⌘A，会把整篇建成标注）。
- **源码视图切换时三样东西要跟着重置**：搜索索引、目录构建、滚动 spy。

细节在 `kb/docs/reader-ui.md`：视图覆盖、三栏布局、源码视图、搜索的规范化文本、⌘A、输入法。改 `Reader.tsx`、搜索、或任何键盘处理之前先读。

### 样式

- **深色模式靠反转 neutral 色阶，不写 `dark:`。** 新组件沿用 neutral 阶梯（50 侧栏 / 100 hover / 200–300 边框 / 400–500 弱文字 / 700–800 强文字）就自动有深色。
- 页面底用 `bg-page`，浮层用 `bg-raised`，不用 `bg-white`。
- 两种主题下都要成立的淡色前景写带透明度的（`amber-500/30`），不借会被翻转的档位（`amber-200`）。
- **排版数值只有一份默认值**（`DEFAULT_TYPOGRAPHY`），CSS 里的 `var(--prose-*)` 没有 fallback：新增渲染正文的地方必须挂在提供这三个变量的节点下。
- 主题的副作用只经 `lib/theme.ts`；store 里主题的初始值必须来自缓存而不是默认值。

细节在 `kb/docs/theme-and-typography.md`。新写组件、调颜色之前先读。

### Rust command 与 macOS

- **会等人或等网络的 command 必须是 `#[tauri::command(async)]`**（`read_remote_file`、CLI 的安装 / 卸载）。同步 command 跑在主线程，会冻住窗口。
- **`start_window_drag` 反过来必须是同步的**，改成异步窗口就拖不动。顶栏拖拽不用 Tauri 自带的 drag region。
- 菜单事件里建窗口要包 `run_on_main_thread`。
- `.md` 绑定的 UTI 是机器相关的，不能硬编码；「设为默认 App」的系统调用立刻返回成功但并未生效，要轮询。
- **不要把 `pnpm tauri build` 的未签名产物拷进 /Applications**：macOS 会静默取消它的文档 handler 资格，还会顶掉 brew 装的签名版。

细节在 `kb/docs/macos-integration.md`：文件关联的两条 document type、默认 App、窗口拖拽。改 `Info.plist`、`default_app.rs`、`window-drag.ts` 之前先读。

### mdnotate CLI

- 独立 crate，包名 `mdnotate-cli`；**刻意不依赖 app 的 lib**，workspace 的 `default-members` 只有 app。
- 测试用 `-p mdnotate-cli`，**不能用 `--workspace`**。行为规格表就是 `dispatch.rs` 的测试。
- **`-h` 是 host 不是 help**；选项只在第一个位置参数之前识别。
- 交给 ssh 的远端命令必须是**一整个字符串、一次 `.arg()`**。
- 读 transcript 用 `serde_json::Value` 取字段，不反序列化成 struct。
- 产物 `src-tauri/resources/bin/mdnotate` 是构建产物（已 gitignore）。`build-cli.sh` 挂在 `beforeBuildCommand` / `beforeDevCommand`，**不能**挂 `beforeBundleCommand`。
- 走 `bundle.resources` 而不是 `externalBin`，所以 CLI 要在打包前自己签好。

细节在 `kb/docs/mdnotate-cli.md`：四种用法、远端推送、`last` 的 transcript 定位、打包与钥匙串、安装卡片的状态。改 `src-tauri/cli/`、`build-cli.sh`、`cli_install.rs` 之前先读。

## 验收

- **Tauri 窗口没法用 agent-browser 驱动**；原生测试按桌面验收文档使用 `agent-desktop`，先检查权限并 `wake-screen`。正式版与 dev 同名，操作前按 PID 确认可执行文件。
- 浏览器模式里划词必须用真实鼠标序列（`mouse move → down → move → move → up`），合成事件无效。
- Rust + SQLite：起 `pnpm tauri dev`，用 debug 二进制 `<target-dir>/debug/mdnotate '<spec>'` 转发文档，再 `sqlite3` 查库。本机 `~/.cargo/config.toml` 把 target-dir 设成了 `~/Library/Caches/cargo-target`，不在 `src-tauri/target/`。
- 冷启动、文件关联、链接只能用打包产物验；测完 `lsregister -u <built app>`。
- 杀 dev 实例要两条：`pkill -f "tauri dev"; pkill -f "target/debug/mdnotate"`。
- 同时改了 Rust 和前端、现象解释不通时，先整个重启再下结论。

完整步骤在 `kb/docs/verification.md`：各类改动的验证路线、窗口行为的自动断言、数据库连接的排查、测完要收拾什么。动手验收之前先读。

## 发布

push `v*` tag 触发 `.github/workflows/release.yml`：构建 universal dmg，签名 + 公证，发 GitHub Release，更新 Homebrew cask（`reorx/homebrew-tap`）。tag 必须与 `tauri.conf.json` 的 version 一致。

tap 写权限使用本仓库的 `TAP_DEPLOY_KEY` secret（仅对 tap 可写的 SSH deploy key）；缺失时跳过 cask 更新。配置与轮换命令见 `.claude/skills/release/SKILL.md`。

**发版一律走 `.claude/skills/release/`**，push tag 不可逆。版本号用 `scripts/bump-version.sh <版本号>` 改（四处一次改齐），状态用 `scripts/release-status.sh` 核对；不要手工 sed。

完整预检、产物与 Homebrew 验证见 `kb/docs/release.md`；发布或排查发布失败之前先读。非交互 shell 用 `mise exec -- pnpm ...` 确保采用项目固定的 Node 24。

**每做完一个完整的新功能，就自动发一个 minor 版本，再把本机装的 app 升级到这个版本。** 这是用户给的长期授权，不必再问要不要发。

- 触发：一个新功能整体完成（通常是一份 `kb/plans/` 的计划全部做完）、测试通过、已 commit。做到一半、bug 修复、纯文档或重构都不自动发。
- 版本号：最高 tag 的 minor 加一、patch 归零（`0.13.x` → `0.14.0`）。release skill 里列出的歧义（死 tag、版本文件落后于 tag）仍然先问。
- 流程照 release skill 走完。版本 bump 可以单独做一个 `chore: 发布 X.Y.0` commit，只要 tag 指向它。
- 发布完成后按 `kb/docs/release.md`「升级本机安装」升级本机的 app。

## 文档

`kb/docs/` —— 各子系统的现状与理由：

- `kb/docs/window-routing.md` —— 改多窗口路由、窗口注册表、冷启动、File 菜单、⌘O 面板时读
- `kb/docs/opening-documents.md` —— 改文档的读取、spec / 链接语法、ssh 远端、路径输入、prefix 补全、剪切板入口时读
- `kb/docs/editing.md` —— 改编辑模式、保存、离开确认、保存后标注重新定位、Quit 菜单时读
- `kb/docs/annotations-and-export.md` —— 改标注、弹窗、评论图标、标注侧栏、导出模板时读
- `kb/docs/reader-ui.md` —— 改阅读页布局、⌘F、⌘A、源码视图、键盘与输入法处理时读
- `kb/docs/theme-and-typography.md` —— 新写组件、改颜色、主题或排版时读
- `kb/docs/data-storage.md` —— 加表、加 migration、加设置项，或要去库里查数据时读
- `kb/docs/macos-integration.md` —— 改文件关联、默认 App、窗口拖拽，或要安装构建产物时读
- `kb/docs/mdnotate-cli.md` —— 改 `mdnotate` 命令、它的打包签名、安装卡片、Agent Skill 时读
- `kb/docs/verification.md` —— 验收任何改动之前读
- `kb/docs/release.md` —— 发布前的版本与测试预检、签名产物和 Homebrew 验证、发布失败排查
- `kb/docs/app-icon.md` —— 改 App 图标、重新生成 `src-tauri/icons/`、或想换图标方向（有两个备选）时读

其它：

- `kb/notes/` —— 单个技术问题的专题笔记：`2026-08-16-ime-enter-escape.md`（输入法与按键判定）、`2026-09-17-css-highlight-repaint.md`（WebKit 高亮不重绘）
- `kb/sessions/` —— 历史 session 总结，了解某次改动的来龙去脉时查阅
- `kb/plans/` —— 开发计划
