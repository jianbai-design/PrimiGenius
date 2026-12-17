# Commercial Licensing & Usage Scope / 商业授权与使用范围说明

**English** | [简体中文](#简体中文说明)

## Overview

The **PrimiGenius** main application source code (`main.js`, `src/`, `backend-rs/`, `build/`, `marketplace/`, `runtime/bridge/`, and `runtime/engine/` integration source) is **source-available** and licensed under the **[PolyForm Noncommercial License 1.0.0](LICENSE)** (`PolyForm-Noncommercial-1.0.0`).

> **Note on prior releases**: Versions released prior to the adoption of `PolyForm-Noncommercial-1.0.0` remain governed by the license included with those specific releases. Current and future commits and releases are governed by `PolyForm-Noncommercial-1.0.0` unless a separate written commercial agreement is executed.

## 1. Permitted Noncommercial Uses (No Extra License Required)

Under `PolyForm-Noncommercial-1.0.0`, you may freely use, copy, modify, compile, and redistribute the software for **noncommercial purposes**, including:

- **Personal study, research, and experimentation** without any anticipated commercial application.
- **Educational institutions, public research organizations, non-profit hospitals, charitable organizations, and government institutions** performing noncommercial research, teaching, or academic publications.
- **Noncommercial bug fixes and modifications**, provided you retain the `LICENSE` terms, `Required Notice:` lines, and third-party notices.

## 2. Commercial Uses Requiring Prior Written Authorization

Without a separate written commercial license from the copyright holder (**jianbai-design / 生信美学**), **any commercial use of the main application or derivative works is prohibited**, including but not limited to:

1. **Commercial software distribution or bundling**: Selling, licensing, or bundling PrimiGenius (or modified builds) as a commercial product, paid desktop client, or pre-installed workstation/appliance software.
2. **Paid SaaS, cloud hosting, or managed bioinformatics services**: Hosting or wrapping PrimiGenius (or its backend/workflow engine) to provide paid cloud analysis, commercial sequencing/data-analysis delivery, or fee-based third-party execution services.
3. **For-profit internal commercial production**: Using PrimiGenius within a for-profit company or commercial organization for commercial R&D, commercial testing, or commercial product workflows.
4. **Commercial packaging & brand misappropriation**: Selling paid training deliverables centered on distributing PrimiGenius, or stripping/altering copyright notices, official branding, or marketplace signature verification boundaries for commercial redistribution.

## 3. Third-Party Components & Separate Repositories

- **Third-party assets and dependencies**: Bundled frontend libraries under `src/vendor/` (such as CodeMirror, Paper.js, IGV.js, GeoTIFF.js, OpenSeadragon, 3Dmol.js, Tabulator, and Font Awesome Free), Rust crates in `backend-rs/Cargo.toml`, and upstream runtime components (such as Libpod / Podman) retain their respective open-source licenses (`MIT`, `BSD-3-Clause`, `Apache-2.0`, `CC BY 4.0`, `SIL OFL 1.1`, etc.). Nothing in `LICENSE` restricts your rights under those third-party licenses to the third-party components themselves.
- **Plugins & external runtime bundles**: Plugins in [PrimiGenius-plugins](https://github.com/jianbai-design/PrimiGenius-plugins), prebuilt container images, and offline R runtime bundles are outside this repository's scope and remain governed by their own applicable terms.

## 4. Requesting a Commercial License

To obtain commercial authorization, please contact the copyright holder (**jianbai-design / 生信美学**) via:

- GitHub Repository: <https://github.com/jianbai-design/PrimiGenius> (open an issue or reach out via the official community channel listed in the repository).

---

<a id="简体中文说明"></a>
## 简体中文说明

**PrimiGenius** 主程序核心源码（`main.js`、`src/`、`backend-rs/`、`build/`、`marketplace/`、`runtime/bridge/` 及 `runtime/engine/` 集成源码）采用 **`PolyForm Noncommercial License 1.0.0`**（源码公开 / 非商业许可协议，见 [LICENSE](LICENSE)）。

> **版本适用说明**：在更换为 `PolyForm Noncommercial 1.0.0` 之前已发布的旧版本，仍按当时随版本附带的协议执行；自本协议生效起的当前及后续提交与发行版本，均适用 `PolyForm Noncommercial 1.0.0`（除非另有书面商业授权）。

### 一、免费允许的非商业用途（无需额外授权）

依据 `PolyForm Noncommercial 1.0.0`，以下非商业场景可免费使用、编译、修改和分发本软件：

- **个人学习、科研实验与非商业测试**（不以商业变现为预期目的）；
- **高等院校、公立科研院所、非营利医院、公益组织及政府机构**开展非商业性科研分析、教学及学术论文发表；
- **非商业性的缺陷修复与二次修改**（须完整保留 `LICENSE` 文本、`Required Notice:` 版权声明及第三方许可声明）。

### 二、必须提前取得书面商业授权的行为

未经著作权人（**jianbai-design / 生信美学**）书面商业授权，**禁止将主程序或其衍生作品用于任何商业用途**，包括但不限于：

1. **商业分发与捆绑销售**：将主程序或修改版作为商业软件、收费客户端、或生物信息一体机/工作站预装软件进行出售或商业分发；
2. **收费 SaaS / 云托管 / 商业生信服务**：基于主程序或其后端/工作流引擎对外提供收费的云端分析平台、Web 封装服务、或面向第三方客户的商业数据分析交付；
3. **营利性企业商业生产使用**：商业公司/营利性机构将本软件用于商业研发、商业检测或商业产品生产流程；
4. **商业培训交付与品牌/校验篡改**：将本软件作为付费课程商业交付物，或移除/篡改版权声明、官方标识、自由市场签名校验边界用于商业分发。

### 三、第三方组件与独立仓库权属边界

- **第三方开源组件**：`src/vendor/` 下的前端库（CodeMirror、Paper.js、IGV.js、GeoTIFF.js、OpenSeadragon、3Dmol.js、Tabulator、Font Awesome Free 等）、`backend-rs/Cargo.toml` 引用的 Rust 依赖库，以及上游运行引擎（如 Apache-2.0 的 Libpod / Podman）均保留其各自原有开源协议，本协议不限制您依据原协议使用这些第三方组件本身的权利。
- **插件与外部运行时**：[PrimiGenius-plugins](https://github.com/jianbai-design/PrimiGenius-plugins) 中的插件、预构建容器镜像及离线 R 运行环境各自遵循其独立条款，不在主程序许可范围内。

### 四、申请商业授权

如需企业内部商用、商业产品集成、SaaS 托管或其他商业合作授权，请通过以下方式联系著作权人（**jianbai-design / 生信美学**）：

- GitHub 主页与仓库：<https://github.com/jianbai-design/PrimiGenius>（可通过 Issues 或仓库内公开的官方交流渠道联系）。
