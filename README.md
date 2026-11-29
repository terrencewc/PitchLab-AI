# PitchLab AI · 声画同步表达显微镜

基于华为云 ModelArts Studio（MaaS）多模态大模型开发的演讲与答辩排练工具。

## 华为云服务使用说明
- 华为云 MaaS 大模型服务：直读 PPT 截图、分析声画落差、重构开场白与极简排版、生成评委追问、批改 20 秒即兴应答及验收二录进步。
- 华为云码道（CodeArts）：代码托管与版本管理。

## 本地运行步骤
1. 安装依赖（如有）：`npm install`
2. 复制 `.env.example` 并重命名为 `.env`，填入华为云 `MAAS_API_KEY`。
3. 启动后端：`node server.js`
4. 浏览器打开：`http://localhost:3000`