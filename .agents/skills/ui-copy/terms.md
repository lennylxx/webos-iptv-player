# Settled UI terms

## Settled terms

Terms the user decided after back-and-forth review. Use them for their
concept and never reintroduce a rejected wording. When the user settles
a new term after review, add a row here.

| Concept | en | zh-CN |
|---|---|---|
| Configured M3U/Xtream input | Source | 播放源 |
| Xtream data after a server or username edit | Keep saved data / Use as new account | 保留原有数据 / 作为新账号 |
| One M3U list | Playlist | 播放列表 |
| EPG view | Guide / Program Guide | 节目指南 |
| Catch-up | Catch-up | 回看 |
| Timeshift | Timeshift | 时移 |
| Watchlist | Watchlist | 稍后观看 |
| Current / next program | NOW / Up next | 当前 / 即将播放 |
| Shared series and Watchlist setting | Autoplay countdown | 自动连播倒计时 |
| Countdown trigger (not time remaining) | {duration} before playback ends / After playback ends (countdown: {duration}) | 播放结束前 {duration} / 播放结束后（倒计时 {duration}） |
| Autoplay action by queue | Next episode / Next movie | 下一集 / 下一部 |
| Resume playback | Resume | 继续播放 |
| EPG time offset | EPG time correction | EPG 时间校正 |
| Audio track | Audio track | 音轨 |
| Settings section for track languages and subtitle providers (was Online Subtitles) | Audio & Subtitles | 音频和字幕 |
| App-wide audio language setting. Rejected: "Default audio language" (clashes with the Default track option) | Preferred audio language | 首选音频语言 |
| Audio options: the stream's own default / the title's original language. Rejected: "File default" (a live stream has no file) | Default track / Original language | 默认音轨 / 原声 |
| When subtitles show. Rejected: an ON/OFF toggle named "Turn off when audio is in the same language" (reads as a double negative) | Show subtitles: Foreign audio only / Always | 显示字幕：仅限外语音频 / 始终 |
| Subtitle language option with no subtitles (was Any) | Off | 关闭 |
| OSD seek controls (no fixed duration; holding accelerates) | Rewind / Fast forward | 快退 / 快进 |
| The phone page used to drive the TV | Phone remote; Settings section: Remote and setup from your phone or computer | 手机遥控器；设置分区：用手机或电脑遥控和设置 |
| Revoke every paired phone and computer | Reset pairing (rejected: Forget paired devices, which implies a device list) | 重置配对（不用：取消所有设备的配对） |
| Animation modes | Full / Reduced / Essential | 完整 / 均衡 / 基础 |
| Parental feature toggle | Use parental controls | 开启家长控制 |
| PIN re-ask timing | Ask for PIN again | 再次要求 PIN |
| Item that differs from its group | Set separately | 单独设置 |
| Group with some items locked | Partly locked | 部分锁定 |
| Xtream live category filter | Live categories | 直播分类 |
| Catalog sort field | Sort by | 排序方式 |
| Server catalog order | Default | 默认 |
| Catalog sort fields | Date added / Rating / Year | 加入日期 / 评分 / 年份 |
| Name sort direction | A–Z / Z–A | A–Z / Z–A |
| Date added / Year sort direction | Newest / Oldest | 最新 / 最早 |
| Rating sort direction | Highest / Lowest | 最高 / 最低 |
| Header-channel playback setting | HTTP headers | HTTP 请求头 |
| Header playback modes | Off / Media service / Local proxy | 关闭 / 媒体服务 / 本地代理 |
| Catalog genre filter | Genre / All genres | 类型 / 全部类型 |
| Catalog title filter | Show: All titles / Not watched / Watched / Hidden | 显示：全部 / 未观看 / 已观看 / 已隐藏 |
| Watched state and actions | Watched / Mark as watched / Mark as not watched | 已观看 / 标记为已观看 / 标记为未观看 |
| Season watched actions | Mark season as watched / Mark season as not watched | 将本季标记为已观看 / 将本季标记为未观看 |
| Hiding a title | Hide / Unhide | 隐藏 / 取消隐藏 |
| Player aspect ratio setting | Aspect Ratio | 画面比例 |
| Aspect ratio modes | Auto / 16:9 / 4:3 / Zoom | 自动 / 16:9 / 4:3 / 缩放 |
| Video quality setting | Video quality (menu: Video Quality) | 画质 |
| Video quality options | Auto / Highest / Up to 4K / Up to 1440p / Up to 1080p / Up to 720p / Lowest | 自动 / 最高画质 / 最高 4K / 最高 1440p / 最高 1080p / 最高 720p / 最低画质 |
| Following the setting (menu row) | Default · {value} | 默认 · {value} |
| A variant (menu row) | {resolution} · {bitrate} Mbps | {resolution} · {bitrate} Mbps |
| Guide layout setting | Program guide layout | 节目指南布局 |
| Guide layouts | Channel schedule / Timeline | 频道节目单 / 时间轴 |
| Empty guide slot | No information | 暂无节目信息 |
| Jump the guide to the current time | Back to now | 回到现在 |
| Tune a channel live from an aired program without catch-up or a row without program info | Watch live | 观看直播 |
| Optional LLM-powered features (section) | AI features | AI 功能 |
| AI master toggle | Use AI features | 开启 AI 功能 |
| LLM endpoint address | Server URL | 服务器网址 |
| A hosted AI server, as an example in the Server URL hint | online AI service | 在线 AI 服务 |
| A model the user runs on a LAN computer, as an example in the Server URL hint | local model on your home network | 家庭网络中的本地模型 |
| Address of a playlist or Xtream server, everywhere incl. the phone page | Playlist URL / Server URL | 播放列表网址 / 服务器网址 |
| LLM model id | Model | 模型 |
| LLM prompt budget | Context size | 上下文长度 |
| Gateway-only request headers | Extra HTTP headers | 额外 HTTP 请求头 |
| Endpoint check | Test connection | 测试连接 |
| LLM daily caps | Daily request limit / Daily token limit / No limit | 每日请求上限 / 每日 Token 上限 / 无限制 |
| LLM token | token | Token |
| Stored AI output (cache category) | AI results | AI 结果 |
| Translate subtitles (menu row; endonym after a colon outside en) | Translate to {language} | 翻译为：{language} |
| AI-translated subtitle in the player menu (uppercase target tag including region or script; Chinese 简中 / 繁中 in every UI language; the name truncates, the suffix never) | {name} · ✦ AI · PT-BR, {name} · ✦ AI · 简中 | {name} · ✦ AI · PT-BR, {name} · ✦ AI · 简中 |
| AI-translated subtitle in the toast and OSD (target's native name) | {name} · AI translation ({language}) | {name} · AI 翻译（{language}） |
| Open the translation language list (subtitles menu row) | Translate to another language… | 翻译为其他语言… |
| Translation language list (sub-menu title; rows are native names) | Translation language | 翻译语言 |
| Subtitle preferences (native names except Santali and Syriac, which lack TV glyphs; More languages sorts by English name and searches both names) | More languages… / Search languages | 更多语言… / 搜索语言 |
| Subtitle translation progress / failure | Translating subtitles… {percent}% / Subtitle translation failed | 正在翻译字幕… {percent}% / 字幕翻译失败 |
| Embedded subtitles stopped loading (toast) | Subtitle loading failed | 字幕加载失败 |
| Forced subtitle track (picker label) | {name} (Forced) | {name}（强制） |
| Daily cap hit during a task | Daily AI limit reached. Translation paused. | 已达到每日 AI 上限，翻译已暂停。 |
| AI auth or invalid setup stops a task | AI setup problem. Translation paused. | AI 设置有问题，翻译已暂停。 |
| AI-picked EPG mapping row (badge) | AI suggestion | AI 推荐 |
| Rule-based similar guide channels (caption) | Similar names | 相似名称 |
| AI-suggested search terms on top of built-in multilingual matching (setting) | AI-enhanced multilingual search | AI 增强多语言搜索 |
| Results an expanded query added (Search) | Including results for {terms} | 还包括以下内容的结果：{terms} |
| AI-assisted Search (feature, summary prefix) | AI search | AI 搜索 |
| AI search button (action) | Search with AI: “{query}” | 用 AI 搜索：“{query}” |
| Leave AI search for the normal results | Show all results | 查看全部结果 |
| AI search time labels | Live now / Today / Tonight / Tomorrow / Yesterday / This weekend / This week / weekday | 正在直播 / 今天 / 今晚 / 明天 / 昨天 / 本周末 / 本周 / 星期 |
| Suggestion review dialog (title) | Review suggestions | 审阅建议 |
| Row that opens the suggestion review (Parental controls) | Review groups to lock ({count}) | 审阅建议锁定的分组（{count}） |
| AI lock-suggestion action / progress | Find with AI / Checking with AI… {done}/{total} | 用 AI 查找 / 正在用 AI 检查… {done}/{total} |
| AI disclaimer | AI can make mistakes. | AI 可能会出错。 |
| Review row actions and states | Lock / Dismiss / Undo; Locked / Dismissed | 锁定 / 忽略 / 撤销；已锁定 / 已忽略 |
| AI confidence tags and bulk action | Likely / Possible; Lock all likely ({count}) | 很可能 / 可能；锁定全部“很可能”项（{count}） |
| Content verdict tags (an AI guess, not a rating) | Adult / Mature | 成人 / 少儿不宜 |
| Where a suggestion came from | Built-in / AI | 内置 / AI |
| Suggestion review section captions | Built-in suggestions / AI suggestions | 内置建议 / AI 推荐 |
| Stop a running AI check, keeping finished results (after the OK key) | Stop | 停止 |
| Daily cap with nothing to fall back on | Daily AI limit reached. | 已达到每日 AI 上限。 |
| Held-back review joined after a reason | {reason} Review groups to lock ({count}) (no space after a full-width stop) | {reason}审阅建议锁定的分组（{count}） |
| Movie and series info translation (detail-page AI button) | Translate with AI / Show original | 用 AI 翻译 / 显示原文 |
| Program info translation (Guide legend, schedule and timeline; player info green key). Rejected: "Translate title and description with AI" (too long); "Translate program with AI" (reads as translating the program itself); a "Translate" row in the player action menu (reads as translating the whole program) | Translate program info with AI / Show original | 用 AI 翻译节目信息 / 显示原文 |
| AI-translated program info (label) | AI translation | AI 翻译 |
| Translation progress / failure | Translating… / Translation failed | 正在翻译… / 翻译失败 |
| Movie and series plot text (Settings AI intro) | movie and series descriptions | 电影和剧集的简介 |
| AI program genres (setting; prompt title) | AI program genres | AI 节目类型 |
| Program genre labels (Search rows, AI search; ✦ marks an AI one) | Movie / Series / News / Sports / Kids / Documentary / Entertainment / Music / Lifestyle / Cooking / Arts / Religion / Shopping / Business | 电影 / 电视剧 / 新闻 / 体育 / 少儿 / 纪录片 / 综艺 / 音乐 / 生活 / 美食 / 文化 / 宗教 / 购物 / 财经 |
| Genre run estimate / progress / result (label: count, no plurals) | Programs without a genre in the next 24 hours: {count} / Adding genres… {done}/{total} / Programs with an AI genre: {count} | 未来 24 小时内没有类型的节目：{count} / 正在补充类型… {done}/{total} / 已由 AI 补充类型的节目：{count} |
| AI help in EPG mapping and parental controls (Settings AI intro) | AI suggestions for EPG mapping and parental controls | EPG 映射和家长控制的 AI 推荐 |
| Account credentials never sent to AI (AI privacy hint) | login details | 登录信息 |
| Channel stream addresses never sent to AI (AI privacy hint) | stream URLs | 播放网址 |
| Open a title's YouTube trailer (detail action) | Watch trailer | 观看预告片 |
| First-trailer notice (prompt title) | Watch on YouTube? | 在 YouTube 中观看？ |
| First-trailer notice confirm button | Open YouTube | 打开 YouTube |
| Trailer launch failure (toast) | Couldn't open YouTube. | 无法打开 YouTube。 |
| Live reconnect unlimited option | Unlimited | 无限制 |
| Channel tidy-up (edit-mode action and its prompt title, verb + object like its neighbors; Settings AI intro: "channel tidy-up") | Tidy up channels | 整理频道 |
| Tidy-up suggestion detail line | Rename to “{name}” / Duplicate of “{name}” / Move to “{group}” | 重命名为“{name}” / “{name}”的重复项 / 移动到“{group}” |
| Tidy-up review actions, state, and bulk action | Apply / Applied; Apply all likely ({count}) | 应用 / 已应用；应用全部“很可能”项（{count}） |
| Tidy-up AI check (an action in the review; reuses parental controls' Find with AI, its request count, and Checking with AI… / Stop) | Find with AI | 用 AI 查找 |
| Tidy-up AI disclaimer | AI can make mistakes. Nothing changes until you choose Apply. | AI 可能会出错。选择“应用”前不会做任何更改。 |
| Tidy-up failure (toast) | Couldn’t tidy up channels. Try again. | 无法整理频道，请重试。 |
| Groups tidy-up creates by genre (only when no existing group is named for the genre, in any language) | the program genre labels (Movie, News, …) | 节目类型标签（电影、新闻…） |
| Edit toolbar's folded EPG actions (menu button when the toolbar overflows; protocol name, untranslated) | EPG | EPG |

## Rejected wordings

Never reintroduce these for the concept named.

| Concept | Rejected | Use instead |
|---|---|---|
| Watchlist | 片单 | 稍后观看 |
| Watched state | 已看 / 未看, played / 已播放, unwatched | Watched / Not watched, 已观看 / 未观看 |
| HTTP headers | HTTP 标头 | HTTP 请求头 |
| Header playback mode | Luna / System player | Media service / Local proxy |
| Current program | 正在播放 | 当前 |
| EPG view | 节目单 (频道节目单 names one channel's schedule) | 节目指南 |
| All channels | 全局频道 / "Global" | — |
| Spelling | "programme" | program |
| AI multilingual search setting | Multilingual search (implies off = no multilingual matching), Multilingual search with AI / AI multilingual search / AI 多语言搜索, AI search suggestions / AI 搜索建议 (autocomplete), Search in other languages, Smart search, AI query expansion | AI-enhanced multilingual search / AI 增强多语言搜索 |
| Expanded-query results line | Also searched: …, Showing results for … | Including results for … |
| Sort direction | Ascending / Descending / 升序 / 降序 / Asc / Desc, 最旧 | A–Z / Newest / Highest, 最早 |
| Set separately | "Exception" / 例外 | Set separately / 单独设置 |
| Partly locked | "Mixed" / 混合 | Partly locked / 部分锁定 |
| Aspect ratio | 宽高比 | 画面比例 |
| Aspect modes | 原始 / 满屏 / 填充 | 自动 / 16:9 / 4:3 / 缩放 |
| Video quality | 清晰度 | 画质 |
| Quality options | Data saver / 省流量, Prefer highest / Prefer lowest | Highest / Lowest |
| Guide layouts | List / Grid / 列表 / 网格, Single channel / Channel grid, Full guide, three-pane | Channel schedule / Timeline |
| Watch live | Go live / Tune in / 返回直播 / 收看直播 | Watch live / 观看直播 |
| LLM endpoint | an "AI provider" picker / Provider / 服务商 | Server URL / 服务器网址 (any OpenAI-compatible server) |
| AI server examples (hints, placeholders, docs, phone page) | Naming a specific AI provider, service, or model, or prefilling its address or model | online AI service / local model on your home network, 在线 AI 服务 / 家庭网络中的本地模型 |
| AI features | Smart features / 智能功能 | AI features / AI 功能 |
| LLM tokens | 令牌, 词元 | Token |
| Endpoint address | Endpoint / 终端 / Base URL | Server URL |
| zh address labels | 服务器 URL, 播放列表 URL | 服务器网址, 播放列表网址 |
| AI translation label | Auto-translated / Machine translation / 自动翻译 / 机器翻译 | AI translation / AI 翻译 |
| Daily cap toast | quota / 配额 (that is the provider rate limit) | Daily AI limit / 每日 AI 上限 |
| AI setup stop toast | Translation failed / 翻译失败 (one program, retryable), Invalid API key / API 密钥无效, Check your AI settings / 请检查 AI 设置, AI error / AI 错误, 配置 | AI setup problem / AI 设置有问题 |
| AI-picked row | Suggested by AI / AI pick / Recommended / AI 建议 | AI suggestion / AI 推荐 |
| Similar guide channels | Closest matches / 相近的频道 / 类似频道 | Similar names / 相似名称 |
| AI search | Ask, Smart search, Natural-language search, 智能搜索 | AI search / AI 搜索 |
| Leave AI search | Clear filter, Exit, 显示 | Show all results / 查看全部结果 |
| Content verdict tags | 18+ / 16+ (reads as an official rating), 不宜儿童 | Adult / Mature, 成人 / 少儿不宜 |
| Suggestion review title | 查看建议 | 审阅建议 |
| Suggestion review row | Review suggestions ({count}) (doesn't say what they suggest), Lock suggested groups (reads as locking at once) | Review groups to lock ({count}) / 审阅建议锁定的分组（{count}） |
| Confidence tags | High / Low, high-confidence, 高 / 低, 高可信度 | Likely / Possible, 很可能 / 可能 |
| Dismiss a suggestion | Reject / 拒绝, Not now / 暂不 | Dismiss / 忽略 |
| Suggestion source | Rules / 规则 | Built-in / 内置 |
| AI disclaimer | AI can be wrong | AI can make mistakes |
| Stop an AI check | Cancel / 取消 (implies results are discarded) | Stop / 停止 |
| Show the untranslated text | See original / 查看原文, Turn off translation / 关闭翻译 | Show original / 显示原文 |
| AI-translated label | Translated / 已翻译 | AI translation / AI 翻译 |
| Translation language row / list title | More languages… (reads as more subtitle tracks), Change language (reads as the UI language), Other language…, Auto-translate (clashes with AI translation); title Translate to (a dangling preposition) | Translate to another language… / Translation language |
| AI-translated subtitle target | AI translation to {language} (case agreement with a native name), {language} AI translation, AI translation: {language}, a bare · {language} (source or target?), {name} >> {language}; full language names in the menu suffix; ZH-CN / ZH-TW / ZH-HANS / ZH-HANT in the menu suffix | Menu: · AI · EN, · AI · 简中 / 繁中; toast/OSD: AI translation ({language}) |
| AI program genres setting | Smart genres / 智能类型, Genre detection / 类型识别, Auto genres / 自动类型, Classify programs / 节目分类 (zh 分类 is Xtream categories), 节目体裁 | AI program genres / AI 节目类型 |
| Program genre labels | 综合, Culture | 综艺 / Arts |
| Genre run result | Genres added to {count} programs (needs plurals and counters) | Programs with an AI genre: {count} |
| AI program genres hint | "so Search and AI search can find them by genre" (plain Search doesn't match AI genres) | "shown in Search results and usable as an AI search filter" / “显示在搜索结果中，并可用于 AI 搜索筛选” |
| AI genre mark | an "AI" pill, "· AI" text | the ✦ AI icon before the genre |
| Movie and series plot text | plot / synopsis / summary, 剧情简介 / 描述 / 情节 | description / 简介 |
| Info translation action | Translate (doesn't say AI), AI translate (noun used as a verb), AI 翻译 (reads as the AI translation mark) | Translate with AI / 用 AI 翻译 |
| Channel tidy-up | Clean up / 清理 / Bereinigen / Limpiar / Nettoyer (read as deleting), 一键整理, Auto-organize, Ordenar (es sort), Riordina (it reorder), Düzenle (tr Edit), a bare Tidy up / 整理 (doesn't say what), 频道整理 (a noun among verb buttons) | Tidy up channels / 整理频道 |
| Tidy-up review actions | Accept / Accepted / 接受 (reads as accepting an offer) | Apply / Applied / 应用 |
| Duplicate tag | a bare "Duplicate" (translated as the verb "copy"), Hide duplicate | Duplicate of “{name}” |
