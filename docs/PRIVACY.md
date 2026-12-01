# 隐私说明

这份文档说明 `dsh-connect-tabbit` 读取什么、发到哪里、存了什么。

## 一句话

**插件不收集、不上传、不存储你的任何凭据。** 它只在本机读取你已经登录的 Tabbit 会话，用来向你自己的 Tabbit 账号发请求。

## 它读取什么

| 数据 | 用途 | 是否离开本机 |
| --- | --- | --- |
| Tabbit 登录 cookie（`token`、`user_id`） | 作为请求你 Tabbit 账号的凭据 | 只发往 `web.tabbit.com`（你自己的账号请求） |
| 你输入的对话内容 | 发给 Tabbit 以生成回复 | 只发往 `web.tabbit.com` |
| 积分用量（百分比、档位、周期） | 显示在插件卡片里 | 不离开本机 |

凭据的三档来源按优先级尝试：环境变量 `TABBIT_TOKEN` / `TABBIT_USER_ID` → 浏览器 cookie 库 → 官方 `tabbit-cli`。三档都只**读**，不写。

## 它不做什么

- **不修改**你的 Tabbit 登录态、cookie 或浏览器数据。
- **不把** token 写进配置文件、日志、git 仓库或任何远端。
- **不发送**遥测、统计或崩溃报告。
- **不访问**除 `web.tabbit.com` 之外的任何域名（插件本身；DSH 宿主自己的流量不在此列）。
- **不读取**与 Tabbit 无关的浏览器数据。

## 仓库里有什么

这个仓库**不含**任何真实凭据、账号 ID、房间 ID 或本机路径。发布前有一道强制检查：

```bash
node scripts/check-pii.mjs
```

它扫描 UUID、邮箱、手机号、JWT、Windows/Unix 用户路径、硬编码 token 与私钥，命中即失败。CI 与发布流程都跑这一步。

## 你可以怎么验证

- 读 `lib/auth.js`：凭据解析的全部逻辑都在这个文件里，没有任何网络出口。
- 读 `lib/protocol.js`：所有出站请求都发往 `web.tabbit.com`，域名是常量。
- 用 `GET /plugins/dsh-connect-tabbit/status` 看插件当前状态，它只回环可访问。

## 想彻底断开

1. 在 DSH 里禁用或卸载本插件。
2. 如需撤销已发出的会话，在 Tabbit 里退出登录。
3. 若设过 `TABBIT_TOKEN` 环境变量，删除它。

## 上游自身的隐私

本插件不改变 Tabbit 自身的隐私行为。你的对话内容由 Tabbit 按其自身条款处理，与插件无关。
