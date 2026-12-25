<p align="center">
  <img src="./plugin/assets/icon.png" alt="Claude · Cage Icon" width="128" height="128" />
</p>

<h1 align="center">Claude · Cage (<code>claude-cage-acp</code>)</h1>

<p align="center">
  将 Windows 本机 <strong>Claude Cage</strong> Debian 虚拟机中的 <strong>Claude Code</strong> 接入为 <strong>Cindy</strong> 原生 ACP 执行引擎。
</p>

<p align="center">
  <a href="./README.md"><strong>中文</strong></a> ·
  <a href="./README.en.md">English</a>
</p>

<p align="center">
  <img alt="Cindy >= 0.1.204" src="https://img.shields.io/badge/Cindy-%3E%3D%200.1.204-2563eb?style=flat-square" />
  <img alt="Platform Windows" src="https://img.shields.io/badge/Platform-Windows-0078d4?style=flat-square" />
  <img alt="Node >= 20" src="https://img.shields.io/badge/Node-%3E%3D%2020-339933?style=flat-square" />
  <img alt="Zero Runtime Deps" src="https://img.shields.io/badge/Dependencies-0%20runtime-0f766e?style=flat-square" />
  <img alt="License MIT" src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square" />
</p>

---

## 简介

**Claude · Cage** 是一个面向 [Cindy](https://github.com/makecindy/cindy) 的原生 ACP 执行引擎插件（`schemaVersion: 3`，`id: "claude-cage-acp"`）。它直接通过本机 Windows 上的 `cage.exe` 在 **Claude Cage Debian 虚拟机**内部拉起客机原生 Claude Code，**零外部运行时依赖、客机零额外安装**，并贯彻 **Fail-Closed（默认拒绝）安全门禁**与**严格共享目录隔离**——任何门禁漂移或未共享目录都会被立即拦截，绝不静默回退到宿主机 Windows Claude。

## 核心特性

- **虚拟机内原生隔离执行**：通过 `cage.exe run` 与极简 Node 引导脚本直接驱动客机原生 `claude`（`stream-json`），客机无需额外装包，插件本身零 `node_modules`。
- **默认拒绝安全门禁（`cage-safety/3`）**：
  - 启动前与运行期持续校验 VM 就绪状态、全部 11 项 `cage-safety/3` 安全检查、代理路由锁（UDP / IPv6 阻断）、绑定账号 SHA-256 主体指纹。
  - 运行期持续续租（<= 15s 租约窗口），任一门禁失效、路由漂移或账号变化立即终止客机进程组并中止当前轮次。
- **严格共享目录边界与双向路径映射**：
  - 仅允许已在 Claude Cage 中显式共享的项目目录启动任务；未共享目录、符号链接/联接点越界或异常路径在启动前直接返回结构化 `action-required`（中英双语提示 + 跳转插件设置），绝不回退到客机临时目录。
  - 工具入参、定位信息、工具输出与流式分片文本（含跨分片路径滑窗缓冲、反引号/中文标点/句末句号识别）均支持 Windows ↔ Linux 双向路径回写，同时拒绝路径穿越（`..`）与 NTFS ADS（`:`）。
- **多账号绑定与防刷频配额上报**：
  - 支持多受管账号查看与指定绑定（`setBoundAccount`）。
  - 接入 Cindy 原生订阅配额（`reportsUsage: true`），采用持久化节流策略（活跃 5 分钟 / 空闲 60 分钟 TTL + 失败短冷却 + 并发探测合并），避免高频探测触发风控。
- **完整 Cindy ACP 能力与原生设置页**：
  - 支持客机实时模型列表、推理强度（`thought_level`）、权限模式（`default` / `acceptEdits` / `auto` / `plan`）、逐项工具审批（`session/request_permission`）、`contextSnapshot` v1、`systemPrompt`、`session/resume`、`session/cancel`、`session/close`。
  - 提供零内联脚本（CSP 安全）、自适应浅色/深色主题与中英双语的内置设置页，实时展示 `cage.exe` 路径、11 项安全门禁状态、脱敏出口 IP、共享目录、账号绑定与 5h / 7d 订阅额度。

## 架构概览

```mermaid
flowchart LR
    Cindy["Cindy 宿主 (>= 0.1.204)"]
    Main["main.js (常驻逻辑页)"]
    Settings["settings.html / settings.js (设置页)"]
    Worker["worker.js (JSON-RPC stdio)"]
    ACP["cage-acp.js (ACP 桥接引擎)"]
    Guard["cage-guard.js & path-map.js\n(安全门禁 / 租约 / 路径映射)"]
    Cage["cage.exe (Windows 宿主 CLI)"]
    Guest["Debian VM 客机引导\n~/.local/bin/claude (stream-json)"]

    Cindy <--> Main
    Cindy <--> Settings
    Main <--> Worker
    Settings <--> Main
    Cindy <--> ACP
    Worker --> Guard
    ACP --> Guard
    Guard --> Cage
    ACP <--> Cage
    Cage <--> Guest
```

## 运行前提

- **操作系统**：Windows（x64）
- **Cindy**：`>= 0.1.204`
- **Claude Cage**：已安装并启动 Debian VM，`cage-safety/3` 安全门禁为 `open`，且已在 Cage 中登录受管 Claude 账号并共享目标项目目录
- **Node.js**（仅本地运行测试需要）：`>= 20.0.0`

## 安装与使用

### 1. 打包与安装到 Cindy

在 Cindy 中直接通过插件制作 / Forge 工具打包并安装本仓库的 `plugin/` 目录：

- 校验并打包：`plugin/` → 生成 `claude-cage-acp-1.0.0.cindy`
- 或直接在 Cindy 插件管理界面导入打包好的 `.cindy` 文件并启用

### 2. 配置与启动

1. 在 Cindy 侧边栏打开 **插件 → Claude · Cage → 设置**，确认：
   - 自动探测到 `cage.exe`（如需自定义路径可手动指定，支持严格 Windows 路径校验）
   - `cage-safety/3` 全部 11 项安全检查通过、出口 IP 与代理路由锁正常
   - 目标项目目录已出现在「已共享目录」列表中
   - 已选中要绑定的 Claude 账号（或跟随 Cage 默认账号）
2. 在 **设置 → 模型供应商 → Claude · Cage** 查看实时发现的客机模型与 5h / 7d 订阅配额。
3. 在已共享的项目目录中新建 Cindy 任务，选择 **Claude · Cage** 引擎即可开始使用。

## 目录结构

```text
cindy-claude-cage/
├── package.json
├── plugin/
│   ├── ghost.json                  # Cindy schema v3 插件清单（harnesses + node + settingsHtml）
│   ├── main.js                     # 浏览器沙箱常驻逻辑页（模型/配额同步与设置页通信）
│   ├── worker.js                   # Node JSON-RPC stdio 入口（探测、账号、用量、诊断）
│   ├── cage-acp.js                 # Cindy ACP 执行引擎入口
│   ├── settings.html               # 内置设置页（CSP 安全，浅/深色自适应）
│   ├── settings.js                 # 设置页交互与双语渲染
│   ├── assets/icon.png             # 插件图标
│   ├── intro/{en,zh-CN}.md         # 插件简介（中/英）
│   ├── locales/{en,zh-CN}.json     # 国际化文案（中/英）
│   └── lib/
│       ├── cage-guard.js           # cage.exe 探测、cage-safety/3 门禁与账号校验
│       ├── claude-stream.js        # ACP ↔ Claude stream-json 桥接与流式跨分片路径回写
│       ├── constants.js            # 协议常量、错误类型与默认配置
│       ├── guest-bootstrap.js      # 客机 Linux 隔离引导、租约心跳与进程组清理
│       ├── path-map.js             # 严格共享目录判定与 Windows ↔ Linux 双向路径映射
│       ├── quota.js                # 订阅配额探测、持久化 TTL 节流与并发合并
│       ├── state-store.js          # 本地持久化状态（自定义路径、绑定账号、配额缓存）
│       └── worker-core.js          # Worker JSON-RPC 核心处理器
└── test/
    ├── acp-bridge.test.js          # ACP 生命周期、权限、租约漂移与流式路径回写测试
    ├── guard.test.js               # 安全门禁、出口 IP 脱敏、账号绑定与路径校验测试
    ├── path-map.test.js            # 共享目录边界、符号链接拦截、双向映射与跨分片等价测试
    ├── quota.test.js               # 配额解析、TTL 节流、失败冷却与子进程清理测试
    └── worker.test.js              # Worker RPC、清单/CSP 静态契约与 require 引导测试
```

## 本地开发与测试

本项目无任何第三方运行时或测试依赖，直接使用 Node.js 内置测试运行器：

```bash
npm test
```

当前测试套件包含 **28 项单元与回归测试**，覆盖安全门禁、路径隔离、流式跨分片路径回写、ACP 桥接、配额节流以及插件清单与 CSP 静态契约。

## 安全模型摘要

| 边界 | 策略 |
| :--- | :--- |
| 安全门禁 / 代理路由 | Fail-closed：校验 `cage-safety/3` 全部 11 项检查、代理运行状态、UDP/IPv6 阻断与路由版本，漂移即断桥 |
| 账号身份 | 校验受管账号状态与客机 `claude auth status --json` 的 SHA-256 主体指纹 |
| 文件系统 | 严格拦截未共享目录、符号链接/联接点逃逸、路径穿越（`..`）与 NTFS ADS（`:`），零临时目录回退 |
| 进程清理 | 租约超时或关闭时向客机进程组发送 `SIGTERM` 并兜底 `SIGKILL`，防止孤儿进程残留 |
| 隐私保护 | 出口 IP 仅展示脱敏前缀（如 `203.0.*.*`），设置页零内联脚本且不外发凭证 |

## 许可证

基于 [MIT License](./LICENSE) 开源。
