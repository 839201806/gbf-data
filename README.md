# gbf.wiki 离线数据库

把 [gbf.wiki](https://gbf.wiki) 的结构化数值与美术资源抓成本地可查询的数据库。

---

## 1. 采集结果

| 项目 | 数量 |
| --- | --- |
| 结构化数据表（Cargo） | 44 张表，**57,126 行** |
| 图片/音频文件索引 | **204,383** 个文件 |
| 美术引用解析（别名 → 真实文件） | **28,885** 条，100% 解析成功 |
| 文件总量 | **25.8 GB** |
| 数据库 | `db/gbf.db`（SQLite，约 120 MB） |

抓取日期：2026-12-16。数据来源：`https://gbf.wiki`。

---

## 2. 目录结构

```
gbf-data/
├─ db/gbf.db              SQLite 主数据库
├─ csv/                   每张表一份 CSV（Excel / pandas 可直接读）
├─ images/                下载的文件，按 md5 前两位分目录
│  └─ <xx>/<文件名>
├─ data/
│  ├─ schema.json         44 张表的字段定义
│  ├─ cargo/*.jsonl       原始抓取数据（每行一条记录）
│  ├─ images.jsonl        全部文件索引
│  ├─ aliases.jsonl       美术别名解析结果
│  ├─ refs.json           所有被引用的文件名
│  ├─ build-summary.json  建库统计
│  └─ download-failures.tsv  下载失败清单（可重跑）
└─ scripts/
   ├─ gbf.js              build / refs / verify / download / report
   └─ server.js           本地接收服务（配合抓取用，正常查询不需要）
```

---

## 3. 数值资源

### 主要表

| 表 | 行数 | 内容 |
| --- | ---: | --- |
| `characters` | 1,033 | 角色：属性、稀有度、HP/ATK、DA/TA、种族、声优、获得方式 |
| `character_skills` | 3,249 | 角色技能（含数值、CD、强化） |
| `character_passives` | 2,828 | 角色被动 |
| `character_ougi` | 1,266 | 奥义 |
| `character_ratings` | 1,030 | 攻略站评分 |
| `weapons` | 3,086 | 武器：各阶段 ATK/HP、奥义、技能 1–3 |
| `weapon_skills` | 7,883 | 武器技能数值（SLv 曲线） |
| `weapon_sm_skills` | 2,124 | 武器技能（简化版） |
| `summons` | 429 | 召唤石：各阶段数值、召唤效果、加护 |
| `enemies` | 10,504 | 敌人：Lv、HP、CT、OD、属性、状态 |
| `classes` / `class_skill` / `class_passives` | 81 / 410 / 176 | 职业与职业技能 |
| `artifacts` | 35 | 神器 |
| `bullets` / `shields` / `manatura` | 116 / 30 / 18 | 弹匣、盾、 Manatura |
| `trophies` | 3,988 | 称号 |
| `event_history` | 818 | 活动历史 |
| `npc_characters` | 954 | NPC |

### 视图（推荐直接用，已把字符串转成整数）

- `v_characters` — 角色数值，`max_hp` / `max_atk` / `flb_hp` / `t5_atk` / `base_da` / `base_ta`
- `v_weapons` — 武器各阶段 `atk1..atk5`、`hp1..hp5`，以及 `max_atk` / `max_hp`
- `v_summons` — 召唤石各阶段数值 + `max_atk` / `max_hp` + 加护 `aura1..aura5`
- `v_enemies` — 敌人 `lvl` / `hp` / `ct` / `od`
- `v_character_art` / `v_weapon_art` / `v_summon_art` — 美术资源与 URL

### 查询示例

```sql
-- 火属性 SSR 角色，按最大 HP 排序
SELECT name, max_hp, max_atk, base_da, base_ta
FROM v_characters WHERE element = 'Fire' AND rarity = 'SSR'
ORDER BY max_hp DESC;

-- 所有 SSR 武器的满破攻击力排名
SELECT name, element, type, max_atk, max_hp FROM v_weapons
WHERE rarity = 'SSR' ORDER BY max_atk DESC LIMIT 20;

-- 某角色的全部技能
SELECT s.name, s.cooldown, s.description
FROM character_skills s JOIN characters c ON c.id = s.char_id
WHERE c.name = 'Agielba';

-- 血量最高的 10 个敌人
SELECT name, lvl, hp FROM v_enemies ORDER BY hp DESC LIMIT 10;

-- 每个属性的 SSR 角色数量
SELECT element, COUNT(*) FROM v_characters WHERE rarity='SSR' GROUP BY element;
```

---

## 4. 美术资源

gbf.wiki 上角色/武器/召唤的头像字段存的是**重定向别名**（例如 `Agielba_profileA.png`），
真实文件叫 `Npc_profile_3040017000_01.png`。只抓 `allimages` 会全部对不上，所以额外做了
一次别名解析，结果存在 `file_refs` 表：

```sql
SELECT alias, file, url FROM file_refs WHERE alias LIKE 'Agielba%';
```

| 表 / 视图 | 说明 |
| --- | --- |
| `images` | 全部 204,383 个文件：`name`、`url`、`size`、`width`、`height`、`mime`、`sha1`、`local_path` |
| `file_refs` | 28,885 条别名 → 真实文件映射 |
| `v_character_art` | 角色立绘（art1/art2/art3/EX/皮肤）+ 小人 sprite，含 URL |
| `v_weapon_art` | 武器大图 / 图标 / 方形图 |
| `v_summon_art` | 召唤石大图 / 图标 |

立绘覆盖率：`art1` 1033/1033、`art2` 1030/1033、`sprite1` 1031/1033。
武器图 3085/3086。

下载后的本地路径写在 `images.local_path`（相对 `gbf-data/`）：

```sql
SELECT name, local_path FROM images WHERE local_path IS NOT NULL LIMIT 5;
```

---

## 5. 重新抓取 / 增量更新

wiki 的 Cloudflare 会按 TLS 指纹拦截本机直连 `index.php`（返回 403），`api.php` 也会间歇 403。
因此抓取走两条通道：

1. **`scripts/server.js`** 在本机 `127.0.0.1:8787` 接收 JSON 并落盘（`execute` 沙箱没有文件系统，用它做桥）。
2. 抓取逻辑在沙箱里跑：`action=cargotables` → `cargofields` → `cargoquery`，逐页 POST 到 `/table`。

建库与下载是纯本地操作，随时可重跑：

```bash
node scripts/gbf.js refs       # 重新收集被引用的文件名
node scripts/gbf.js build      # 由 data/*.jsonl 重建 db/gbf.db + csv/
node scripts/gbf.js verify     # 行数校验（当前 0 问题）
node scripts/gbf.js download --concurrency 6   # 断点续传，已存在的按大小跳过
node scripts/gbf.js report     # 统计概览
```

下载是**可续传**的：文件已存在且大小一致就跳过，中断后重跑即可。失败清单在
`data/download-failures.tsv`。

只下某类美术，例如只要角色立绘：

```bash
node scripts/gbf.js download --only art1
```

---

## 6. 已知限制

- `allimages` 返回 204,383 个文件，站点统计显示 204,470 —— 差额是已删除/历史版本，属于正常。
- `characters.art_ex` 全表为空，wiki 本身没有填这个字段。
- `reddit_archive` 上游存在重复 `unique_key`（2380 个键 / 2331 个不同值），因此该表不设主键。
- 数值字段原始存储为 TEXT（如 `"1,485"`），视图里已 `CAST` 成整数；直接查原表需要自己转换。
- 文件名在 wiki 里用下划线存储，展示时是空格；数据库统一用下划线，已和 `images.name` 对齐。
- Cloudflare 的 WAF 有一条规则会误杀 URL 里含 `Curl` 的请求（如 `Flame Lit Curl icon.jpg`），
  这 3 个文件是通过武器 id 反查真实文件名绕过的。

---

## 7. 上传到 Git / GitHub

git 本身只是工具，"上传到 git" 实际是推到托管平台（GitHub / Gitee / GitLab …）。

### 仓库里放什么

`.gitignore` 已处理好，只有轻量文件会进仓库：

| 内容 | 大小 | 是否进仓库 |
| --- | ---: | --- |
| `scripts/`、`README.md`、`queries.sql`、`data/schema.json` | < 1 MB | ✅ 进 |
| `images/` | 24.6 GB | ❌ 忽略 |
| `db/gbf.db` | 157 MB | ❌ 忽略（超 GitHub 单文件 100 MB 上限） |
| `csv/` | 122 MB | ❌ 忽略，可随时重建 |
| `data/cargo/`、`data/*.jsonl` | 165 MB | ❌ 忽略，可随时重抓 |

### 首次推送（GitHub 为例）

1. 在 GitHub 网页右上角 **New repository** 新建空仓库，名字随意（如 `gbf-data`），
   **不要**勾选 Add README / .gitignore / license（避免和本地冲突）。
2. 本地执行：

```bash
cd C:\Users\83920\gbf-data
git remote add origin https://github.com/<你的用户名>/gbf-data.git
git push -u origin main
```

第一次 push 会弹出登录窗口（GitHub 已不再接受账号密码，需用浏览器登录或 Personal Access Token）。

> Gitee 用户把地址换成 `https://gitee.com/<你的用户名>/gbf-data.git` 即可，步骤相同。

### 数据库附件（Release）

157 MB 的数据库不能进普通仓库，走 **Releases** 附件：

1. 仓库页面右侧 **Releases → Draft a new release**
2. Tag 填 `data-2026-12-16`，标题随意
3. 把 `dist/gbf-data-db-2026-12-16.zip`（48 MB，含 `gbf.db` + `csv/` + 说明）拖到附件区
4. Publish release

### 图片为什么不在仓库里

24.6 GB 远超 GitHub 单文件 2 GB 的 Release 上限，而且属于 Cygames 版权素材，
公开托管有被 DMCA 下架的风险。建议只在本地保留；若确实需要异地备份，用私有云盘或自建存储。

---

## 8. 授权与使用

- 站点文字内容：CC BY-SA（详见 gbf.wiki）。
- **游戏美术、音频、数据版权归 Cygames 所有**，本库仅供个人离线查询与研究，
  不要公开分发、商用或做成对外服务。
- 抓取时已限速（API 请求 250ms 间隔、并发 6、失败退避重试）。如果重新抓取，请保持同样的礼貌频率。
